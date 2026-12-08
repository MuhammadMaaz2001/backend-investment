import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { setLogSink } from "../../src/lib/logger";
import { createUser } from "../factories/users";
import { failNextSends, holdSends, sentEmails } from "../helpers/mailer";
import { clearCooldowns } from "../helpers/authFlow";

// Register, resend-otp and forgot-password answer the same for every address, so none of them may wait for the mail provider:
// an address that has something to send would otherwise take a round trip longer than one that has not. With the mailer held
// (as a slow provider would hold it), every one of these must still respond.

const VERIFY = "Your Investment Portal verification code";
const RESET = "Your Investment Portal password reset code";
const EXISTS = "You already have an account on Investment Portal";

/** Resolves with the response, or rejects if the request is still waiting after `ms` — i.e. it was waiting for the mailer. */
async function respondsWithin<T>(promise: PromiseLike<T>, ms = 4000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response within ${ms} ms: the request is waiting for the mailer`)), ms);
  });
  try {
    return await Promise.race([Promise.resolve(promise), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const register = (email: string) => request(app).post("/auth/register").send({ fullName: "Background Mail", email, phone: "+447700900127", password: "Passw0rd!x" });
const forgot = (email: string) => request(app).post("/auth/forgot-password").send({ email });
const resend = (email: string) => request(app).post("/auth/resend-otp").send({ email });

let release: (() => void) | undefined;
beforeEach(() => {
  release = holdSends();
});
afterEach(() => {
  release?.();
  setLogSink(null);
});

describe("the request does not wait for the mailer", () => {
  it("forgot-password: an address with an account and one without both respond while the mailer is held", async () => {
    const { user } = await createUser();
    const known = await respondsWithin(forgot(user.email));
    await clearCooldowns();
    const unknown = await respondsWithin(forgot("nobody-at-all@example.com"));
    expect([known.status, unknown.status]).toEqual([200, 200]);
    expect(known.body).toEqual(unknown.body);
    expect(sentEmails).toHaveLength(0); // nothing has been delivered yet: the sends are still waiting on the held mailer

    release!();
    await vi.waitFor(() => expect(sentEmails.filter((m) => m.subject === RESET)).toHaveLength(1));
    expect(sentEmails[0].to).toBe(user.email);
  });

  it("register: a new address, an existing verified one and an existing unfinished one all respond while the mailer is held", async () => {
    const { user: verified } = await createUser();
    const { user: unfinished } = await createUser({ emailVerified: false, status: "pending_kyc" });
    const fresh = await respondsWithin(register("fresh-address@example.com"));
    const existing = await respondsWithin(register(verified.email));
    const half = await respondsWithin(register(unfinished.email));
    expect([fresh.status, existing.status, half.status]).toEqual([201, 201, 201]);
    expect(sentEmails).toHaveLength(0);

    release!();
    await vi.waitFor(() => expect(sentEmails).toHaveLength(3));
    expect(sentEmails.map((m) => m.subject).sort()).toEqual([EXISTS, VERIFY, VERIFY].sort());
  });

  it("resend-otp: an address waiting for a code and an unknown one both respond while the mailer is held", async () => {
    const { user } = await createUser({ emailVerified: false, status: "pending_kyc" });
    const known = await respondsWithin(resend(user.email));
    await clearCooldowns();
    const unknown = await respondsWithin(resend("nobody-at-all@example.com"));
    expect([known.status, unknown.status]).toEqual([200, 200]);
    expect(sentEmails).toHaveLength(0);

    release!();
    await vi.waitFor(() => expect(sentEmails.filter((m) => m.subject === VERIFY)).toHaveLength(1));
  });

  it("the lock notice does not hold up the failing sign-in that causes it", async () => {
    const { user } = await createUser();
    const { recordFailure } = await import("../../src/security/lockout");
    for (let i = 0; i < 9; i++) await recordFailure(user.id);
    const res = await respondsWithin(request(app).post("/auth/login").send({ email: user.email, password: "Wrong-password-1" }));
    expect(res.status).toBe(429); // the 10th failure: locked, while the notice is still waiting on the mailer
    expect(sentEmails).toHaveLength(0);
    release!();
    await vi.waitFor(() => expect(sentEmails.filter((m) => m.subject === "Your Investment Portal account was temporarily locked")).toHaveLength(1));
  });
});

describe("a failed send", () => {
  it("does not change the answer, and is logged by user id — never the address or the code", async () => {
    release!();
    const lines: string[] = [];
    setLogSink((line) => void lines.push(line));
    const { user } = await createUser();
    failNextSends(1, "Failed to send email (validation_error)");

    const res = await respondsWithin(forgot(user.email));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(lines.join("")).toContain("password reset email failed to send"));
    expect(lines.join("")).toContain(user.id);
    expect(lines.join("")).not.toContain(user.email);
    expect(sentEmails).toHaveLength(0);
  });

  it("a register whose verification email fails still answers 201 and leaves the account usable (resend works)", async () => {
    release!();
    failNextSends(1, "Failed to send email (validation_error)");
    const res = await respondsWithin(register("mail-down@example.com"));
    expect(res.status).toBe(201);
    await clearCooldowns();
    expect((await resend("mail-down@example.com")).status).toBe(200);
    await vi.waitFor(() => expect(sentEmails.filter((m) => m.subject === VERIFY)).toHaveLength(1));
  });
});
