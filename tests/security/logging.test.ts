import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { app } from "../../src/app";
import { errorHandler } from "../../src/errors/errorHandler";
import { Prisma } from "../../src/generated/prisma/client";
import { logger, pathOf, redactHeaders, requestLogLevel, safeErrorSerializer, setLogSink } from "../../src/lib/logger";
import { authHeaderFor } from "../helpers/auth";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { failNextSends } from "../helpers/mailer";

// H2 — what the application writes to its log: no credentials, no email addresses, no database arguments.

let lines: string[] = [];
const output = () => lines.join("");

beforeEach(() => {
  lines = [];
  setLogSink((line) => void lines.push(line));
});
afterEach(() => setLogSink(null));

// pino-http writes a request's line when the response finishes, which can be a moment after the client has the response.
async function logged(containing: string) {
  await vi.waitFor(() => expect(output()).toContain(containing), { timeout: 3000 });
}

describe("request logging", () => {
  it("never writes the Authorization header, the cookie, the Set-Cookie or a webhook signature", async () => {
    const { user } = await createUser();
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(login.status).toBe(200);
    const refreshToken = String(login.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
    const accessToken = login.body.accessToken as string;

    await request(app).get("/auth/me").set("Authorization", `Bearer ${accessToken}`);
    const refreshed = await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${refreshToken}`);
    const newRefreshToken = String(refreshed.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
    await request(app).post("/aw-webhook").set("x-signature", "SIGNATURE-VALUE-123").set("x-timestamp", "1700000000000").set("Content-Type", "application/json").send('{"name":"x"}');
    await logged("request completed");
    await vi.waitFor(() => expect(lines.filter((l) => l.includes("request completed")).length).toBeGreaterThanOrEqual(4), { timeout: 3000 });

    const text = output();
    for (const secret of [accessToken, refreshToken, newRefreshToken, "SIGNATURE-VALUE-123", `Bearer ${accessToken}`]) {
      expect(text, `log contains ${secret.slice(0, 12)}…`).not.toContain(secret);
    }
    // No header is on a request line at all; what is there is still useful: method, path, status, timing.
    expect(text).not.toContain('"headers"');
    expect(text).toContain('"method":"GET","path":"/auth/me"');
    expect(text).toMatch(/"status":200,"durationMs":\d+/);
  });

  it("a password, an IBAN, a code in the query string and the caller's address never reach a request line", async () => {
    const { user } = await createUser();
    const iban = "GB29NWBK60161331926819";
    const password = "Sup3r-Secret-Passw0rd!";
    await request(app).post("/auth/login?code=482913&token=QUERY-TOKEN-XYZ").send({ email: user.email, password, iban });
    await request(app)
      .post("/investors/me/bank-account/changes")
      .set(authHeaderFor(user.id))
      .send({ password, bankDetails: { iban, accountHolderName: "Amara Okafor", bankName: "NatWest", swiftBic: "NWBKGB2L", country: "GB" } });
    await vi.waitFor(() => expect(lines.filter((l) => l.includes("request completed")).length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    const text = output();
    for (const secret of [password, iban, "482913", "QUERY-TOKEN-XYZ", user.email, "Amara Okafor", "NWBKGB2L", "127.0.0.1", "remoteAddress"]) {
      expect(text, `log contains ${secret}`).not.toContain(secret);
    }
    expect(text).toContain('"path":"/auth/login"');
    expect(text).toContain('"path":"/investors/me/bank-account/changes"');
  });

  it("a refusal's line carries its code and our message; a body that is not JSON is never quoted", async () => {
    await request(app).post("/auth/login").send({ email: "not-an-email" });
    await request(app).post("/auth/login").set("Content-Type", "application/json").send('{"password":"BROKEN-JSON-SECRET"');
    await vi.waitFor(() => expect(lines.filter((l) => l.includes("request completed")).length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    const [validation, malformed] = lines.filter((l) => l.includes("request completed")).map((l) => JSON.parse(l));
    expect(validation).toMatchObject({ level: 40, status: 422, errorCode: "VALIDATION_ERROR", errorMessage: "Validation failed" });
    expect(malformed).toMatchObject({ level: 40, status: 400, errorCode: "BAD_REQUEST" });
    expect(malformed.errorMessage).toBeUndefined();
    expect(output()).not.toContain("BROKEN-JSON-SECRET");
    expect(output()).not.toContain("not-an-email");
  });

  it("health checks are always debug; the API docs debug; 4xx warn; 5xx error, even on the docs", () => {
    expect(requestLogLevel("/health", 200)).toBe("debug");
    expect(requestLogLevel("/docs/swagger-ui.css", 200)).toBe("debug");
    expect(requestLogLevel("/openapi/admin.json?x=1", 200)).toBe("debug");
    expect(requestLogLevel("/healthy", 200)).toBe("info");
    expect(requestLogLevel("/auth/me", 304)).toBe("info");
    expect(requestLogLevel("/auth/me", 401)).toBe("warn");
    expect(requestLogLevel("/health", 503)).toBe("debug");
    expect(requestLogLevel("/health?probe=1", 500)).toBe("debug");
    expect(requestLogLevel("/docs/", 500)).toBe("error");
    expect(pathOf("/auth/verify-email?token=abc#x")).toBe("/auth/verify-email");
  });

  it("blanks headers by name, so one added later (a different signature header, an api key, a token) is covered too", () => {
    const headers = redactHeaders({
      authorization: "Bearer a",
      cookie: "c=1",
      "set-cookie": "refreshToken=x",
      "x-signature": "s",
      "x-webhook-signature": "s2",
      "stripe-signature": "s3",
      "X-Api-Key": "k",
      "x-auth-token": "t",
      "x-client-secret": "z",
      "content-type": "application/json",
      host: "localhost",
    }) as Record<string, string>;
    for (const name of ["authorization", "cookie", "set-cookie", "x-signature", "x-webhook-signature", "stripe-signature", "X-Api-Key", "x-auth-token", "x-client-secret"]) {
      expect(headers[name], name).toBe("[Redacted]");
    }
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.host).toBe("localhost");
  });
});

describe("email addresses", () => {
  it("a failed verification, reset or lock email is logged by user id, not by address", async () => {
    const { user } = await createUser();
    failNextSends(1, "Failed to send email (validation_error)");
    const res = await request(app).post("/auth/forgot-password").send({ email: user.email });
    expect(res.status).toBe(200);
    await logged("password reset email failed to send");
    expect(output()).toContain(user.id);
    expect(output()).not.toContain(user.email);
  });

  it("the mailer logs the subject and the provider's message id — never the recipient", async () => {
    vi.resetModules();
    vi.stubEnv("DEV_EMAIL_OUTBOX", "false");
    const send = vi.fn();
    vi.doMock("resend", () => ({ Resend: class { emails = { send }; } }));
    vi.doUnmock("../../src/lib/mailer");
    const mailer = await vi.importActual<typeof import("../../src/lib/mailer")>("../../src/lib/mailer");
    const freshLogger = await import("../../src/lib/logger");
    const mailerLines: string[] = [];
    freshLogger.setLogSink((line) => void mailerLines.push(line));
    try {
      send.mockResolvedValueOnce({ data: { id: "msg_123" }, error: null });
      await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "999000");
      send.mockResolvedValueOnce({ data: null, error: { name: "validation_error", message: "The `to` field amara@tests.investment-portal-demo.com is invalid" } });
      await expect(mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "999000")).rejects.toThrow(/validation_error/);

      const text = mailerLines.join("");
      expect(text).toContain("msg_123");
      expect(text).toContain("Your code");
      expect(text).not.toContain("amara@tests.investment-portal-demo.com");
      expect(text).not.toContain("999000");
    } finally {
      freshLogger.setLogSink(null);
      vi.doUnmock("resend");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("the thrown error does not carry the address either", async () => {
    vi.resetModules();
    vi.stubEnv("DEV_EMAIL_OUTBOX", "false");
    const send = vi.fn().mockResolvedValue({ data: null, error: { name: "validation_error", message: "bad address amara@tests.investment-portal-demo.com" } });
    vi.doMock("resend", () => ({ Resend: class { emails = { send }; } }));
    vi.doUnmock("../../src/lib/mailer");
    try {
      const mailer = await vi.importActual<typeof import("../../src/lib/mailer")>("../../src/lib/mailer");
      const error = await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "1").catch((e: Error) => e);
      expect((error as Error).message).not.toContain("amara@tests.investment-portal-demo.com");
    } finally {
      vi.doUnmock("resend");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("unhandled errors", () => {
  const appThatThrows = (error: unknown) => {
    const mini = express();
    mini.get("/boom", () => {
      throw error;
    });
    mini.use(errorHandler);
    return mini;
  };

  it("a Prisma error is logged by kind and code only: no message, arguments, meta or personal data", async () => {
    const error = new Prisma.PrismaClientKnownRequestError(
      "\nInvalid `prisma.user.create()` invocation:\n\n{ data: { email: 'victim@example.com', password: '$argon2id$v=19$m=65536,t=3,p=4$SECRETHASH' } }\n\nUnique constraint failed on the fields: (`email`)",
      { code: "P2002", clientVersion: "7.9.1", meta: { modelName: "User", target: ["email"], leaked: "victim@example.com" } },
    );
    const res = await request(appThatThrows(error)).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });

    const text = output();
    expect(text).toContain("P2002");
    expect(text).toContain("PrismaClientKnownRequestError");
    expect(text).not.toContain("victim@example.com");
    expect(text).not.toContain("SECRETHASH");
    expect(text).not.toContain("argon2id");
    expect(text).not.toContain("modelName");
    expect(text).not.toContain("invocation");
  });

  it("a driver-level database error (with the conflicting value in its detail) is withheld the same way", async () => {
    const error = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
      code: "23505",
      severity: "ERROR",
      detail: "Key (email)=(victim@example.com) already exists.",
      where: "COPY users, line 1",
    });
    await request(appThatThrows(error)).get("/boom");
    expect(output()).not.toContain("victim@example.com");
    expect(output()).toContain("23505");
  });

  it("an ordinary error keeps its message and stack so it can be debugged", async () => {
    await request(appThatThrows(new Error("the report job lost its way"))).get("/boom");
    const text = output();
    expect(text).toContain("the report job lost its way");
    expect(text).toContain("stack");
  });

  it("the serializer itself drops meta and arguments (also for errors logged outside the HTTP path)", () => {
    const serialized = safeErrorSerializer(new Prisma.PrismaClientValidationError("Argument `email`: victim@example.com", { clientVersion: "7.9.1" })) as Record<string, unknown>;
    expect(JSON.stringify(serialized)).not.toContain("victim@example.com");
    logger.error({ err: new Prisma.PrismaClientKnownRequestError("Invalid invocation victim@example.com", { code: "P2025", clientVersion: "7" }) }, "x");
    expect(output()).not.toContain("victim@example.com");
    expect(output()).toContain("P2025");
  });
});
