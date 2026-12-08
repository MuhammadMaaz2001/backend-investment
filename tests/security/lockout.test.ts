import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import argon2 from "argon2";
import { app } from "../../src/app";
import { getRedis } from "../../src/lib/redis";
import { recordFailure } from "../../src/security/lockout";
import { createAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { clearCooldowns, clearRateLimits, codeEmailedTo, emailsTo, login, totpIn, wrongCode } from "../helpers/authFlow";

// C1 — progressive account lockout: 10 failed passwords or MFA codes lock the account for 15 minutes, then an hour; the lock
// survives signing in again; the holder is emailed; the way back is the mailbox (a password reset).

const LOCKED_SUBJECT = "Your Investment Portal account was temporarily locked";
const WRONG = "Wrong-password-1";

/** `count` failed sign-ins, clearing the 5-per-15-minutes rate limit as often as needed so that only the lockout is in play. */
async function failPasswords(email: string, count: number) {
  const statuses: number[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 4 === 0) await clearRateLimits();
    statuses.push((await login(email, WRONG)).status);
  }
  return statuses;
}

const lockKey = (userId: string) => `auth_lock:${userId}`;

describe("password failures", () => {
  it("locks the account on the 10th failure, emails the holder once, and a correct password no longer gets in", async () => {
    const { user } = await createUser();
    const statuses = await failPasswords(user.email, 10);
    expect(statuses.slice(0, 9).every((s) => s === 401)).toBe(true);
    expect(statuses[9]).toBe(429);

    const ttl = await getRedis().ttl(lockKey(user.id));
    expect(ttl).toBeGreaterThan(14 * 60);
    expect(ttl).toBeLessThanOrEqual(15 * 60);

    const mails = emailsTo(user.email, LOCKED_SUBJECT);
    expect(mails).toHaveLength(1);
    expect(mails[0].body).toContain("15 minutes");
    expect(mails[0].body).not.toContain(WRONG);

    await clearRateLimits();
    const right = await login(user.email, DEFAULT_TEST_PASSWORD);
    expect(right.status).toBe(429);
    expect(right.body.accessToken).toBeUndefined();
    expect(right.headers["set-cookie"]).toBeUndefined();
    expect(right.headers["retry-after"]).toBeDefined();
  });

  it("the lock survives signing in again and again, and more failures neither extend it nor send more email", async () => {
    const { user } = await createUser();
    await failPasswords(user.email, 10);
    const before = await getRedis().ttl(lockKey(user.id));
    for (let i = 0; i < 6; i++) {
      await clearRateLimits();
      expect((await login(user.email, i % 2 ? DEFAULT_TEST_PASSWORD : WRONG)).status).toBe(429);
    }
    expect(await getRedis().ttl(lockKey(user.id))).toBeLessThanOrEqual(before);
    expect(emailsTo(user.email, LOCKED_SUBJECT)).toHaveLength(1);
  });

  it("after it unlocks, 10 more failures lock it for an hour — and for an hour every time after", async () => {
    const { user } = await createUser();
    await failPasswords(user.email, 10);
    await getRedis().del(lockKey(user.id)); // "15 minutes later"
    await clearRateLimits();
    await failPasswords(user.email, 10); // failing again straight after it unlocks (no good sign-in in between)
    const second = await getRedis().ttl(lockKey(user.id));
    expect(second).toBeGreaterThan(59 * 60);
    expect(second).toBeLessThanOrEqual(60 * 60);
    expect(emailsTo(user.email, LOCKED_SUBJECT)).toHaveLength(2);
    expect(emailsTo(user.email, LOCKED_SUBJECT)[1].body).toContain("1 hour");

    await getRedis().del(lockKey(user.id));
    await failPasswords(user.email, 10);
    expect(await getRedis().ttl(lockKey(user.id))).toBeGreaterThan(59 * 60);
  });

  it("a complete successful sign-in forgets the failures so far — and the level, so the next lock is a short one again", async () => {
    const { user } = await createUser();
    await failPasswords(user.email, 9);
    await clearRateLimits();
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(200);
    await failPasswords(user.email, 9);
    await clearRateLimits();
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(200); // 18 failures in all, never locked
    expect(emailsTo(user.email, LOCKED_SUBJECT)).toHaveLength(0);
    expect(await getRedis().exists(`auth_fail:${user.id}`, `auth_lock_level:${user.id}`)).toBe(0);
  });

  it("parallel failures cannot slip past the threshold: exactly one of them is the one that locks", async () => {
    const { user } = await createUser();
    const outcomes = await Promise.all(Array.from({ length: 30 }, () => recordFailure(user.id)));
    expect(outcomes.filter((o) => o.newlyLocked)).toHaveLength(1);
    expect(await getRedis().ttl(lockKey(user.id))).toBeGreaterThan(0);
  });

  it("a locked account and an over-limit address answer in the same words", async () => {
    const { user } = await createUser();
    await failPasswords(user.email, 10);
    await clearRateLimits();
    const locked = await login(user.email, WRONG);
    for (let i = 0; i < 5; i++) await login("nobody-here@example.com", WRONG);
    const limited = await login("nobody-here@example.com", WRONG);
    expect(locked.status).toBe(429);
    expect(limited.status).toBe(429);
    expect(locked.body.error.code).toBe(limited.body.error.code);
  });
});

describe("unknown email", () => {
  it("gets the same answer as a wrong password, after the same password check", async () => {
    const { user } = await createUser();
    const verify = vi.spyOn(argon2, "verify");
    try {
      const unknown = await login("nobody-by-that-name@example.com", WRONG);
      expect(verify).toHaveBeenCalledTimes(1); // a throwaway hash was checked: the work is the same as for a real account
      const known = await login(user.email, WRONG);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(unknown.status).toBe(401);
      expect(unknown.body).toEqual(known.body);
    } finally {
      verify.mockRestore();
    }
  });
});

describe("MFA failures count toward the same lockout", () => {
  it("5 wrong codes on one sign-in plus 5 on the next lock the account; the holder is told; the password alone no longer works", async () => {
    const { user, totpSecret } = await createAdmin();
    const startChallenge = async () => (await login(user.email)).body.mfaToken as string;
    const code = totpIn(totpSecret, 0);

    let mfaToken = await startChallenge();
    for (let i = 0; i < 5; i++) expect((await request(app).post("/auth/mfa/verify").send({ mfaToken, totp: wrongCode(code) })).status).toBe(401);

    await clearRateLimits();
    mfaToken = await startChallenge();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await request(app).post("/auth/mfa/verify").send({ mfaToken, totp: wrongCode(code) })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 429]); // the 10th wrong code in all is the one that locks it

    expect(emailsTo(user.email, LOCKED_SUBJECT)).toHaveLength(1);
    await clearRateLimits();
    const again = await login(user.email);
    expect(again.status).toBe(429);
    expect(again.body.mfaToken).toBeUndefined();
    // Even the right code, with a token from before the lock, gets nothing.
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken, totp: code })).status).toBeGreaterThanOrEqual(401);
  });
});

describe("the way back in", () => {
  it("a password reset lifts the lock", async () => {
    const { user } = await createUser();
    await failPasswords(user.email, 10);
    expect(await getRedis().exists(lockKey(user.id))).toBe(1);

    await clearCooldowns();
    await clearRateLimits();
    await request(app).post("/auth/forgot-password").send({ email: user.email });
    const code = codeEmailedTo(user.email, "Your Investment Portal password reset code");
    const done = await request(app).post("/auth/reset-password").send({ email: user.email, otp: code, newPassword: "Brand-New-Pass1" });
    expect(done.status).toBe(200);

    expect(await getRedis().exists(lockKey(user.id))).toBe(0);
    expect((await login(user.email, "Brand-New-Pass1")).status).toBe(200);
  });
});
