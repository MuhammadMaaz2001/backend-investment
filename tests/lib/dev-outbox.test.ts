import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../../src/config/env";
import { assertOutboxAllowed, readLatestEmailTo, writeOutboxEmail } from "../../src/lib/devOutbox";

// The development email outbox: every outgoing email is also written to a local, git-ignored folder (never a
// database table) so the codes in them can be read with `npm run dev:last-email -- <address>`. It never
// exists in production.

const ROOT = path.resolve(__dirname, "../..");
const tsNode = path.resolve(ROOT, "node_modules/ts-node/dist/bin.js");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bx-outbox-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("the outbox files", () => {
  it("writes one file per email and reads back the latest to an address, ignoring case and other recipients", () => {
    writeOutboxEmail({ to: "Amara@Example.com", subject: "First", text: "code 111111" }, dir);
    writeOutboxEmail({ to: "someone.else@example.com", subject: "Other", text: "not for Amara" }, dir);
    writeOutboxEmail({ to: "amara@example.com", subject: "Second", text: "code 222222", html: "<p>code 222222</p>" }, dir);

    expect(fs.readdirSync(dir)).toHaveLength(3);
    const latest = readLatestEmailTo("AMARA@example.com", dir);
    expect(latest).toMatchObject({ to: "amara@example.com", subject: "Second", text: "code 222222", html: "<p>code 222222</p>" });
    expect(readLatestEmailTo("someone.else@example.com", dir)?.subject).toBe("Other");
    expect(readLatestEmailTo("nobody@example.com", dir)).toBeNull();
  });

  it("orders by when each was written, even within one millisecond", () => {
    for (let i = 1; i <= 25; i += 1) writeOutboxEmail({ to: "a@example.com", subject: `Mail ${i}`, text: String(i) }, dir);
    expect(readLatestEmailTo("a@example.com", dir)?.subject).toBe("Mail 25");
  });

  it("an address never becomes part of a file name, so it cannot point outside the folder", () => {
    const file = writeOutboxEmail({ to: "../../../evil@example.com", subject: "x", text: "y" }, dir);
    expect(path.dirname(file)).toBe(dir);
    expect(path.basename(file)).toMatch(/^\d{15}-\d{6}-[0-9a-f]{6}\.json$/);
  });

  it("finds nothing in a folder that does not exist yet, and skips a file that is not an outbox email", () => {
    expect(readLatestEmailTo("a@example.com", path.join(dir, "nope"))).toBeNull();
    fs.writeFileSync(path.join(dir, "999999999999999-000001-aaaaaa.json"), "not json");
    writeOutboxEmail({ to: "a@example.com", subject: "Real", text: "r" }, dir);
    expect(readLatestEmailTo("a@example.com", dir)?.subject).toBe("Real");
  });
});

describe("the outbox never runs in production", () => {
  it("refuses to write or read in production, whatever the case of NODE_ENV", () => {
    for (const value of ["production", "Production"]) {
      vi.stubEnv("NODE_ENV", value);
      expect(() => writeOutboxEmail({ to: "a@example.com", subject: "s", text: "t" }, dir)).toThrow(/cannot be used in production/);
      expect(() => readLatestEmailTo("a@example.com", dir)).toThrow(/cannot be used in production/);
      expect(() => assertOutboxAllowed()).toThrow(/production/);
    }
    expect(fs.readdirSync(dir)).toHaveLength(0);
    vi.stubEnv("NODE_ENV", "development");
    expect(() => assertOutboxAllowed()).not.toThrow();
  });

  const prodEnv = {
    NODE_ENV: "production",
    PORTAL_URL: "https://portal.example.test",
    ADMIN_PORTAL_URL: "https://admin.example.test",
    AGENT_PORTAL_URL: "https://agent.example.test",
    OTP_HMAC_SECRET: "x".repeat(48),
    EMAIL_UNSUBSCRIBE_SECRET: "u".repeat(48),
    API_PUBLIC_URL: "https://api.portal.example",
    JWT_ACCESS_SECRET: "j".repeat(48),
    // Production requires TLS to Redis; a .test host never resolves, and nothing here connects.
    REDIS_URL: "rediss://redis.example.test:6379",
    // Pinned (empty = off) unless a case sets it: config/env.ts re-reads the developer's own .env on every load, and dotenv fills only
    // what is unset, so a local opt-in to real email would otherwise leak into these cases.
    DEV_EMAIL_SEND_REAL: "",
  };
  const loadEnv = async (overrides: Record<string, string>) => {
    vi.resetModules();
    const merged = { ...prodEnv, ...overrides };
    // The Airwallex host must agree with the environment (config/airwallexEnvironment.ts): live in production, a sandbox otherwise.
    const airwallex = merged.NODE_ENV.toLowerCase() === "production" ? "https://api.airwallex.com" : "https://api.sandbox.airwallex.com";
    for (const [k, v] of Object.entries({ AIRWALLEX_BASE_URL: airwallex, ...merged })) vi.stubEnv(k, v);
    return (await import("../../src/config/env")).env;
  };

  it("the server refuses to start in production with it switched on", async () => {
    for (const on of ["true", "1", "yes", "ON"]) {
      await expect(loadEnv({ DEV_EMAIL_OUTBOX: on })).rejects.toThrow(/DEV_EMAIL_OUTBOX must not be enabled in production/);
    }
    // A differently-spelled NODE_ENV is no longer a way round the check: the app refuses to start at all.
    await expect(loadEnv({ NODE_ENV: "Production", DEV_EMAIL_OUTBOX: "true" })).rejects.toThrow(/NODE_ENV must be exactly/);
  });

  it("starts in production with it off or unset, and the outbox stays off", async () => {
    expect((await loadEnv({ DEV_EMAIL_OUTBOX: "false" })).DEV_EMAIL_OUTBOX).toBe(false);
    expect((await loadEnv({ DEV_EMAIL_OUTBOX: "" })).DEV_EMAIL_OUTBOX).toBe(false);
  });

  it("is on by default only in development, and off under test; any other NODE_ENV stops the app", async () => {
    expect((await loadEnv({ NODE_ENV: "development", DEV_EMAIL_OUTBOX: "" })).DEV_EMAIL_OUTBOX).toBe(true);
    expect((await loadEnv({ NODE_ENV: "test", DEV_EMAIL_OUTBOX: "" })).DEV_EMAIL_OUTBOX).toBe(false);
    await expect(loadEnv({ NODE_ENV: "staging", DEV_EMAIL_OUTBOX: "" })).rejects.toThrow(/NODE_ENV must be exactly/);
  });

  it("in development it stays on while real sending is off, whatever DEV_EMAIL_OUTBOX says: the outbox is then the only place an email goes", async () => {
    expect((await loadEnv({ NODE_ENV: "development", DEV_EMAIL_OUTBOX: "false" })).DEV_EMAIL_OUTBOX).toBe(true);
    // Only with real sending opted in on purpose can the outbox be switched off.
    expect((await loadEnv({ NODE_ENV: "development", DEV_EMAIL_OUTBOX: "false", DEV_EMAIL_SEND_REAL: "true" })).DEV_EMAIL_OUTBOX).toBe(false);
  });

  it("real email is sent from development only on an explicit opt-in, and always elsewhere", async () => {
    for (const unset of ["", "false", "0", "no", "off", "maybe"]) expect((await loadEnv({ NODE_ENV: "development", DEV_EMAIL_SEND_REAL: unset })).EMAIL_SEND_REAL, unset).toBe(false);
    for (const on of ["true", "1", "yes", "ON"]) expect((await loadEnv({ NODE_ENV: "development", DEV_EMAIL_SEND_REAL: on })).EMAIL_SEND_REAL, on).toBe(true);
    // Production and test are not development: the opt-in neither applies nor can switch sending off.
    expect((await loadEnv({ NODE_ENV: "production", DEV_EMAIL_SEND_REAL: "false" })).EMAIL_SEND_REAL).toBe(true);
    expect((await loadEnv({ NODE_ENV: "test", DEV_EMAIL_SEND_REAL: "false" })).EMAIL_SEND_REAL).toBe(true);
  });
});

describe("the mailer", () => {
  const sendMock = vi.fn();
  const loadRealMailer = async () => {
    vi.resetModules();
    vi.doMock("resend", () => ({ Resend: class { emails = { send: sendMock }; } }));
    vi.doUnmock("../../src/lib/mailer");
    return vi.importActual<typeof import("../../src/lib/mailer")>("../../src/lib/mailer");
  };

  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({ data: { id: "m1" }, error: null });
    vi.stubEnv("DEV_EMAIL_OUTBOX_DIR", dir);
  });
  afterEach(() => {
    vi.doUnmock("resend");
  });

  it("in development (real sending off), writes every email to the outbox and sends NOTHING to Resend", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = true;
    config.env.EMAIL_SEND_REAL = false;
    await mailer.sendEmail("amara@example.com", "Your code", "Your confirmation code is 123456.", "<p>123456</p>");

    expect(sendMock).not.toHaveBeenCalled();
    expect(readLatestEmailTo("amara@example.com", dir)).toMatchObject({ subject: "Your code", text: "Your confirmation code is 123456.", html: "<p>123456</p>" });
  });

  it("with real sending opted in, a reserved test domain still gets its outbox copy but nothing goes to Resend", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = true;
    config.env.EMAIL_SEND_REAL = true;
    await mailer.sendEmail("admin@example.local", "Your code", "Your confirmation code is 123456.");
    expect(sendMock).not.toHaveBeenCalled();
    expect(readLatestEmailTo("admin@example.local", dir)?.subject).toBe("Your code");
  });

  it("with real sending opted in, development writes the outbox copy AND sends through Resend", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = true;
    config.env.EMAIL_SEND_REAL = true;
    await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "Your confirmation code is 123456.", "<p>123456</p>");

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toMatchObject({ to: "amara@tests.investment-portal-demo.com", subject: "Your code", text: "Your confirmation code is 123456.", html: "<p>123456</p>" });
    expect(readLatestEmailTo("amara@tests.investment-portal-demo.com", dir)).toMatchObject({ subject: "Your code" });
  });

  it("a dev script's ban beats the opt-in: nothing is sent even when the environment allows real email", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    const policy = await import("../../src/lib/mailPolicy");
    config.env.DEV_EMAIL_OUTBOX = true;
    config.env.EMAIL_SEND_REAL = true;
    policy.forbidRealEmail();
    await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "Your confirmation code is 123456.");
    expect(sendMock).not.toHaveBeenCalled();
    expect(readLatestEmailTo("amara@tests.investment-portal-demo.com", dir)?.subject).toBe("Your code");
  });

  it("with the outbox off (production, test), nothing is written and the email is sent as before", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = false;
    await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "123456");
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir)).toHaveLength(0);
  });

  it("an outbox that cannot be written never stops the email, and nothing of it is logged", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = true;
    const notAFolder = path.join(dir, "file");
    fs.writeFileSync(notAFolder, "x");
    vi.stubEnv("DEV_EMAIL_OUTBOX_DIR", notAFolder);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "Your confirmation code is 654321.");
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("654321");
    expect(errors.mock.calls.flat().join(" ")).not.toContain("amara@tests.investment-portal-demo.com");
  });

  it("the outbox is written even when the real send fails", async () => {
    const mailer = await loadRealMailer();
    const config = await import("../../src/config/env");
    config.env.DEV_EMAIL_OUTBOX = true;
    sendMock.mockResolvedValue({ data: null, error: { name: "rate_limit", message: "no" } });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(mailer.sendEmail("amara@tests.investment-portal-demo.com", "Your code", "999000")).rejects.toThrow(/Failed to send email/);
    expect(readLatestEmailTo("amara@tests.investment-portal-demo.com", dir)?.text).toBe("999000");
  });
});

describe("npm run dev:last-email", () => {
  const script = path.join(ROOT, "scripts", "dev-last-email.ts");
  const run = (args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [tsNode, "--transpile-only", script, ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", DEV_EMAIL_OUTBOX_DIR: dir, ...extraEnv },
      encoding: "utf8",
      timeout: 90_000,
    });

  it("prints the subject and text of the latest email to the address", () => {
    writeOutboxEmail({ to: "amara@example.com", subject: "Old", text: "old text 000000" }, dir);
    writeOutboxEmail({ to: "other@example.com", subject: "Not mine", text: "other" }, dir);
    writeOutboxEmail({ to: "amara@example.com", subject: "Your Investment Portal bank details confirmation code", text: "Your confirmation code is 482913." }, dir);
    const result = run(["Amara@example.com"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Subject: Your Investment Portal bank details confirmation code");
    expect(result.stdout).toContain("Your confirmation code is 482913.");
    expect(result.stdout).not.toContain("old text");
    expect(result.stdout).not.toContain("Not mine");
  }, 120_000);

  it("says so and exits 1 when nothing was sent to the address, and 2 with no address", () => {
    writeOutboxEmail({ to: "amara@example.com", subject: "s", text: "t" }, dir);
    const none = run(["nobody@example.com"]);
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/No email to nobody@example.com/);
    expect(run([]).status).toBe(2);
  }, 120_000);

  it("refuses to run in production", () => {
    writeOutboxEmail({ to: "amara@example.com", subject: "s", text: "t" }, dir);
    const result = run(["amara@example.com"], { NODE_ENV: "production" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/cannot be used in production/);
    expect(result.stdout).toBe("");
  }, 120_000);
});
