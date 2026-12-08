import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { TooManyRequestsError } from "../../src/errors/AppError";
import { getRedis } from "../../src/lib/redis";
import { createAdmin, createUser } from "../factories/users";
import { clearCooldowns, clearRateLimits, codeEmailedTo, login, totpIn, wrongCode } from "../helpers/authFlow";
import { recordFailure } from "../../src/security/lockout";

// Every 429 says when to come back (Retry-After, whole seconds), and a browser may read it (CORS exposes the header).

const retryAfter = (res: request.Response) => Number(res.headers["retry-after"]);
const ALLOWED = env.CORS_ALLOWED_ORIGINS[0];

describe("CORS exposes Retry-After to the browser", () => {
  it("an allowed origin is told it may read the header — on ordinary responses and on a 429", async () => {
    const ok = await request(app).get("/health").set("Origin", ALLOWED);
    expect(ok.headers["access-control-expose-headers"]).toMatch(/Retry-After/i);

    const { user } = await createUser();
    for (let i = 0; i < 5; i++) await request(app).post("/auth/login").set("Origin", ALLOWED).send({ email: user.email, password: "Wrong-password-1" });
    const limited = await request(app).post("/auth/login").set("Origin", ALLOWED).send({ email: user.email, password: "Wrong-password-1" });
    expect(limited.status).toBe(429);
    expect(limited.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(limited.headers["access-control-expose-headers"]).toMatch(/Retry-After/i);
    expect(retryAfter(limited)).toBeGreaterThan(0);
  });

  it("another origin gets neither permission nor exposure", async () => {
    const res = await request(app).get("/health").set("Origin", "https://evil.example");
    expect(res.headers["access-control-expose-headers"]).toBeUndefined();
  });
});

describe("the rate limiters send the window's reset time", () => {
  it("login (per account): Retry-After matches the counter's remaining life, not the window's whole length", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 5; i++) await login(user.email, "Wrong-password-1");
    // Let some of the window "pass" by shortening the counter's life to 100 s.
    const [key] = await getRedis().keys("rl:login-account:*");
    await getRedis().pexpire(key, 100_000);
    const res = await login(user.email, "Wrong-password-1");
    expect(res.status).toBe(429);
    expect(retryAfter(res)).toBeGreaterThanOrEqual(98);
    expect(retryAfter(res)).toBeLessThanOrEqual(100);
  });

  it("forgot-password (3 an hour): the rest of the hour", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 3; i++) {
      await request(app).post("/auth/forgot-password").send({ email: user.email });
      await clearCooldowns();
    }
    const fourth = await request(app).post("/auth/forgot-password").send({ email: user.email });
    expect(fourth.status).toBe(429);
    expect(retryAfter(fourth)).toBeGreaterThan(3500);
    expect(retryAfter(fourth)).toBeLessThanOrEqual(3600);
  });

  it("an address limiter (mfa/verify, 20 failures in 15 minutes) sends it too", async () => {
    for (let i = 0; i < 20; i++) await request(app).post("/auth/mfa/verify").send({ mfaToken: "a".repeat(64), totp: "123456" });
    const res = await request(app).post("/auth/mfa/verify").send({ mfaToken: "a".repeat(64), totp: "123456" });
    expect(res.status).toBe(429);
    expect(retryAfter(res)).toBeGreaterThan(800);
    expect(retryAfter(res)).toBeLessThanOrEqual(900);
  }, 60_000);
});

describe("the cooldowns", () => {
  it("resend-otp: Retry-After is what is left of the gap (OTP_RESEND_COOLDOWN_SECONDS)", async () => {
    const { user } = await createUser({ emailVerified: false, status: "pending_kyc" });
    expect((await request(app).post("/auth/resend-otp").send({ email: user.email })).status).toBe(200);
    const second = await request(app).post("/auth/resend-otp").send({ email: user.email });
    expect(second.status).toBe(429);
    expect(retryAfter(second)).toBeGreaterThanOrEqual(env.OTP_RESEND_COOLDOWN_SECONDS - 3);
    expect(retryAfter(second)).toBeLessThanOrEqual(env.OTP_RESEND_COOLDOWN_SECONDS);

    // It follows the clock: with 7 seconds left, it says 7.
    const [key] = await getRedis().keys("cooldown:resend_otp:*");
    await getRedis().expire(key, 7);
    expect(retryAfter(await request(app).post("/auth/resend-otp").send({ email: user.email }))).toBeLessThanOrEqual(7);
    expect(retryAfter(await request(app).post("/auth/resend-otp").send({ email: user.email }))).toBeGreaterThanOrEqual(1);
  });

  it("forgot-password: Retry-After is what is left of the 60-second gap — the same for an address with no account", async () => {
    const { user } = await createUser();
    for (const email of [user.email, "nobody-here@example.com"]) {
      await request(app).post("/auth/forgot-password").send({ email });
      const again = await request(app).post("/auth/forgot-password").send({ email });
      expect(again.status).toBe(429);
      expect(retryAfter(again)).toBeGreaterThanOrEqual(57);
      expect(retryAfter(again)).toBeLessThanOrEqual(60);
    }
  });
});

describe("codes and sign-in", () => {
  it("verify-email with the attempts used up: Retry-After is when the code expires", async () => {
    await request(app).post("/auth/register").send({ fullName: "Retry After", email: "retry-after@example.com", phone: "+447700900128", password: "Passw0rd!x" });
    const code = codeEmailedTo("retry-after@example.com", "Your Investment Portal verification code");
    for (let i = 0; i < 5; i++) await request(app).post("/auth/verify-email").send({ email: "retry-after@example.com", otp: wrongCode(code) });
    const res = await request(app).post("/auth/verify-email").send({ email: "retry-after@example.com", otp: code });
    expect(res.status).toBe(429);
    expect(retryAfter(res)).toBeGreaterThan(env.OTP_TTL_MINUTES * 60 - 30);
    expect(retryAfter(res)).toBeLessThanOrEqual(env.OTP_TTL_MINUTES * 60);
  });

  it("a locked account: Retry-After is the rest of the lock", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 10; i++) await recordFailure(user.id);
    await clearRateLimits();
    const res = await login(user.email);
    expect(res.status).toBe(429);
    expect(retryAfter(res)).toBeGreaterThan(14 * 60);
    expect(retryAfter(res)).toBeLessThanOrEqual(15 * 60);
  });

  it("MFA attempts used up in a burst: the 429s say 1 (signing in again is possible straight away)", async () => {
    const { user, totpSecret } = await createAdmin();
    const mfaToken = (await login(user.email)).body.mfaToken as string;
    const code = totpIn(totpSecret);
    const burst = await Promise.all(Array.from({ length: 15 }, () => request(app).post("/auth/mfa/verify").send({ mfaToken, totp: wrongCode(code) })));
    const limited = burst.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    for (const res of limited) expect(res.headers["retry-after"]).toBe("1");
  });
});

describe("no 429 can be built without one", () => {
  it("the error always carries a whole number of seconds of at least 1", () => {
    expect(new TooManyRequestsError("x", 0).retryAfterSeconds).toBe(1);
    expect(new TooManyRequestsError("x", -5).retryAfterSeconds).toBe(1);
    expect(new TooManyRequestsError("x", 59.2).retryAfterSeconds).toBe(60);
  });
});
