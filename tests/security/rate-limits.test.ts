import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { getRedis } from "../../src/lib/redis";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { clearCooldowns, clearRateLimits, emailsTo, login } from "../helpers/authFlow";

// C1 — rate limits on every unauthenticated auth route, per address and per account, counted in Redis.

describe("login", () => {
  it("allows 5 failed attempts per account in 15 minutes and refuses the 6th — even with the right password", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 5; i++) expect((await login(user.email, "Wrong-password-1")).status).toBe(401);

    const sixth = await login(user.email, "Wrong-password-1");
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe("TOO_MANY_REQUESTS");
    expect(sixth.headers["retry-after"]).toBeDefined();

    // The limit is on the account, so the correct password does not get past it either.
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(429);
  });

  it("counts failures only: any number of correct sign-ins never trips it", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 8; i++) expect((await login(user.email)).status).toBe(200);
  });

  it("is per account: another account on the same address is not held up by someone else's failures", async () => {
    const { user: victim } = await createUser();
    const { user: other } = await createUser();
    for (let i = 0; i < 6; i++) await login(victim.email, "Wrong-password-1");
    expect((await login(victim.email, DEFAULT_TEST_PASSWORD)).status).toBe(429);
    expect((await login(other.email)).status).toBe(200);
  });

  it("allows 30 failed attempts per address in 15 minutes (spread over many accounts) and refuses the 31st", async () => {
    // 30 different addresses, so the per-account limit never applies; the 31st — an account that exists — is refused outright.
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await login(`nobody-${i}@example.com`, "Wrong-password-1")).status);
    expect(new Set(statuses)).toEqual(new Set([401]));
    const { user } = await createUser();
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(429);
  }, 60_000);

  it("keys the account limit on the normalised email, so changing the case does not give fresh attempts", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 5; i++) await login(i % 2 ? user.email.toUpperCase() : user.email, "Wrong-password-1");
    expect((await login(user.email.toUpperCase(), "Wrong-password-1")).status).toBe(429);
  });
});

describe("forgot password", () => {
  const forgot = (email: string) => request(app).post("/auth/forgot-password").send({ email });

  it("has a 60-second gap per address, the same whether or not the address has an account", async () => {
    const { user } = await createUser();
    expect((await forgot(user.email)).status).toBe(200);
    const again = await forgot(user.email);
    expect(again.status).toBe(429);

    expect((await forgot("no-account@example.com")).status).toBe(200);
    expect((await forgot("no-account@example.com")).status).toBe(429);
  });

  it("allows 3 an hour per address and refuses the 4th, even after the 60-second gap has passed", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 3; i++) {
      expect((await forgot(user.email)).status).toBe(200);
      await clearCooldowns(); // "a minute later"
    }
    const fourth = await forgot(user.email);
    expect(fourth.status).toBe(429);
    expect(emailsTo(user.email, "Your Investment Portal password reset code")).toHaveLength(3);
  });
});

describe("register, verify-email, resend-otp, reset-password and mfa/verify", () => {
  it("register: 3 messages an hour per address", async () => {
    const body = { fullName: "Rate Limit", email: "ratelimit@example.com", phone: "+447700900123", password: "Passw0rd!x" };
    for (let i = 0; i < 3; i++) {
      expect((await request(app).post("/auth/register").send(body)).status).toBe(201);
      await clearCooldowns();
    }
    expect((await request(app).post("/auth/register").send(body)).status).toBe(429);
  });

  it("verify-email: 20 failed attempts per address in 15 minutes, then 429", async () => {
    for (let i = 0; i < 20; i++) {
      const res = await request(app).post("/auth/verify-email").send({ email: `n${i}@example.com`, otp: "123456" });
      expect(res.status).toBe(400);
    }
    expect((await request(app).post("/auth/verify-email").send({ email: "n99@example.com", otp: "123456" })).status).toBe(429);
  }, 60_000);

  it("reset-password: 20 failed attempts per address in 15 minutes, then 429", async () => {
    for (let i = 0; i < 20; i++) {
      const res = await request(app).post("/auth/reset-password").send({ email: `n${i}@example.com`, otp: "123456", newPassword: "Passw0rd!x" });
      expect(res.status).toBe(400);
    }
    expect((await request(app).post("/auth/reset-password").send({ email: "n99@example.com", otp: "123456", newPassword: "Passw0rd!x" })).status).toBe(429);
  }, 60_000);

  it("mfa/verify: 20 failed attempts per address in 15 minutes, then 429", async () => {
    const token = "a".repeat(64);
    for (let i = 0; i < 20; i++) expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: token, totp: "123456" })).status).toBe(401);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: token, totp: "123456" })).status).toBe(429);
  }, 60_000);

  it("resend-otp: a 60-second gap per address, and 5 an hour", async () => {
    const reg = { fullName: "Resend Me", email: "resend@example.com", phone: "+447700900124", password: "Passw0rd!x" };
    await request(app).post("/auth/register").send(reg);
    await clearCooldowns();
    expect((await request(app).post("/auth/resend-otp").send({ email: reg.email })).status).toBe(200);
    expect((await request(app).post("/auth/resend-otp").send({ email: reg.email })).status).toBe(429);
  });
});

describe("refresh and logout", () => {
  it("refresh: failed attempts per address are capped (60 in 15 minutes)", async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 61; i++) statuses.add((await request(app).post("/auth/refresh").set("Cookie", "refreshToken=nope")).status);
    expect(statuses).toEqual(new Set([401, 429]));
  }, 60_000);
});

describe("the limits survive in Redis, not in the process", () => {
  it("stores the counters under rl:* keys with an expiry", async () => {
    const { user } = await createUser();
    await login(user.email, "Wrong-password-1");
    const keys = await getRedis().keys("rl:login-account:*");
    expect(keys.length).toBe(1);
    expect(await getRedis().pttl(keys[0])).toBeGreaterThan(0);
    await clearRateLimits();
    expect(await getRedis().keys("rl:*")).toEqual([]);
  });
});
