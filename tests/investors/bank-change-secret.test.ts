import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { GB_BANK_DETAILS, createValidatedAccount, gbChangeBody, lastConfirmationCode } from "../factories/bank";

// The 6-digit code that confirms a change of bank details is stored only as an HMAC. That HMAC has its own
// secret (OTP_HMAC_SECRET), never the one that signs access tokens, and the server will not start in
// production without one.

const hmac = (secret: string, changeId: string, code: string) => createHmac("sha256", secret).update(`bank-change-code:${changeId}:${code}`).digest("hex");

async function submitChange() {
  const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
  await createValidatedAccount(investorProfile.id, "Amara Okafor"); // a change to saved details is what needs a code
  const headers = authHeaderFor(user.id, { roles: ["investor"] });
  const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, bankName: "Changed Bank" } }));
  expect(res.status).toBe(202);
  return { user, investorProfile, headers, changeId: res.body.outcome.change.id as string, code: lastConfirmationCode(user.email) };
}

describe("the bank-change code's secret", () => {
  it("is its own secret, not the access-token secret", () => {
    expect(env.OTP_HMAC_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(env.OTP_HMAC_SECRET).not.toBe(env.JWT_ACCESS_SECRET);
  });

  it("the stored hash is the HMAC under OTP_HMAC_SECRET — and not the HMAC under the access-token secret", async () => {
    const { changeId, code } = await submitChange();
    const row = await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: changeId } });
    expect(row.codeHash).toBe(hmac(env.OTP_HMAC_SECRET, changeId, code));
    expect(row.codeHash).not.toBe(hmac(env.JWT_ACCESS_SECRET, changeId, code));
  });

  it("a code verifies only under OTP_HMAC_SECRET: a hash made with the access-token secret does not confirm", async () => {
    const { headers, changeId, code } = await submitChange();
    await prisma.investingAccountPendingChange.update({ where: { id: changeId }, data: { codeHash: hmac(env.JWT_ACCESS_SECRET, changeId, code) } });
    const wrong = await request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(headers).send({ code });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("BANK_CHANGE_CODE_INVALID");
    expect((await prisma.investingAccount.findFirstOrThrow()).bankDetails).toMatchObject({ bankName: GB_BANK_DETAILS.bankName });

    await prisma.investingAccountPendingChange.update({ where: { id: changeId }, data: { codeHash: hmac(env.OTP_HMAC_SECRET, changeId, code) } });
    await request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(headers).send({ code }).expect(200);
    expect((await prisma.investingAccount.findFirstOrThrow()).bankDetails).toMatchObject({ bankName: "Changed Bank" });
  });

  it("a code does not verify against another change's id", async () => {
    const first = await submitChange();
    const second = await submitChange();
    await prisma.investingAccountPendingChange.update({ where: { id: second.changeId }, data: { codeHash: hmac(env.OTP_HMAC_SECRET, first.changeId, first.code) } });
    const res = await request(app).post(`/investors/me/bank-account/changes/${second.changeId}/confirm`).set(second.headers).send({ code: first.code });
    expect(res.status).toBe(400);
  });
});

describe("OTP_HMAC_SECRET at start-up", () => {
  afterEach(() => vi.unstubAllEnvs());

  const prodEnv: Record<string, string> = {
    NODE_ENV: "production",
    PORTAL_URL: "https://portal.example.test",
    ADMIN_PORTAL_URL: "https://admin.example.test",
    AGENT_PORTAL_URL: "https://agent.example.test",
    DEV_EMAIL_OUTBOX: "false",
    JWT_ACCESS_SECRET: "j".repeat(48),
    EMAIL_UNSUBSCRIBE_SECRET: "u".repeat(48),
    API_PUBLIC_URL: "https://api.example.test",
    // Production requires TLS to Redis; a .test host never resolves, and nothing here connects.
    REDIS_URL: "rediss://redis.example.test:6379",
  };
  const load = async (overrides: Record<string, string>) => {
    vi.resetModules();
    const merged = { ...prodEnv, ...overrides };
    // The Airwallex host must agree with the environment (config/airwallexEnvironment.ts): live in production, a sandbox otherwise.
    const airwallex = merged.NODE_ENV.toLowerCase() === "production" ? "https://api.airwallex.com" : "https://api.sandbox.airwallex.com";
    for (const [k, v] of Object.entries({ AIRWALLEX_BASE_URL: airwallex, ...merged })) vi.stubEnv(k, v);
    return (await import("../../src/config/env")).env;
  };

  it("is required in production", async () => {
    await expect(load({ OTP_HMAC_SECRET: "" })).rejects.toThrow(/Missing required env var: OTP_HMAC_SECRET/);
    // "Production" is not "production": the app now refuses to start rather than treating it as development.
    await expect(load({ NODE_ENV: "Production", OTP_HMAC_SECRET: "" })).rejects.toThrow(/NODE_ENV must be exactly/);
  });

  it("must be long and must not be the access-token secret", async () => {
    await expect(load({ OTP_HMAC_SECRET: "short" })).rejects.toThrow(/at least 32 characters/);
    await expect(load({ OTP_HMAC_SECRET: "j".repeat(48) })).rejects.toThrow(/must not be the same as JWT_ACCESS_SECRET/);
    expect((await load({ OTP_HMAC_SECRET: "o".repeat(48) })).OTP_HMAC_SECRET).toBe("o".repeat(48));
  });

  it("outside production a missing one falls back to a fixed development value, never the access-token secret", async () => {
    const dev = await load({ NODE_ENV: "development", OTP_HMAC_SECRET: "", JWT_ACCESS_SECRET: "some-jwt-secret" });
    expect(dev.OTP_HMAC_SECRET).toBeTruthy();
    expect(dev.OTP_HMAC_SECRET).not.toBe("some-jwt-secret");
  });
});
