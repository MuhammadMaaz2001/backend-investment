import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import argon2 from "argon2";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { clearCooldowns, codeEmailedTo, emailsTo, login } from "../helpers/authFlow";

// M5 — an email is trimmed and lower-cased everywhere it names an account, and register says the same thing whether or not
// the address already has one.

const VERIFY_SUBJECT = "Your Investment Portal verification code";
const EXISTS_SUBJECT = "You already have an account on Investment Portal";
const register = (email: string, extra: Record<string, unknown> = {}) =>
  request(app).post("/auth/register").send({ fullName: "Test Person", email, phone: "+447700900126", password: "Passw0rd!x", ...extra });

describe("one spelling per account", () => {
  it("register stores the address trimmed and lower-case, and hands back that spelling", async () => {
    const res = await register("  MiXed.Case@Example.COM ");
    expect(res.status).toBe(201);
    expect(res.body.email).toBe("mixed.case@example.com");
    expect(await prisma.user.count({ where: { email: "mixed.case@example.com" } })).toBe(1);
    expect(emailsTo("mixed.case@example.com", VERIFY_SUBJECT)).toHaveLength(1);
  });

  it("the whole sign-up and sign-in path works whatever the case or surrounding spaces", async () => {
    await register("Alice@Example.com");
    const code = codeEmailedTo("alice@example.com", VERIFY_SUBJECT);
    expect((await request(app).post("/auth/verify-email").send({ email: " ALICE@example.COM", otp: code })).status).toBe(200);
    expect((await login("  aLiCe@EXAMPLE.com ", "Passw0rd!x")).status).toBe(200);
  });

  it("forgot and reset password find the account by any spelling", async () => {
    const { user } = await createUser();
    await request(app).post("/auth/forgot-password").send({ email: `  ${user.email.toUpperCase()}` });
    const code = codeEmailedTo(user.email, "Your Investment Portal password reset code");
    const done = await request(app).post("/auth/reset-password").send({ email: user.email.toUpperCase(), otp: code, newPassword: "Brand-New-Pass1" });
    expect(done.status).toBe(200);
    expect((await login(user.email.toUpperCase(), "Brand-New-Pass1")).status).toBe(200);
  });

  it("resend-otp finds the account by any spelling", async () => {
    await register("resender@example.com");
    await clearCooldowns();
    await request(app).post("/auth/resend-otp").send({ email: "RESENDER@example.com" });
    expect(emailsTo("resender@example.com", VERIFY_SUBJECT)).toHaveLength(2);
  });

  it("a second spelling of the same address never makes a second account", async () => {
    await register("dup@example.com");
    await clearCooldowns();
    await register("DUP@Example.com");
    expect(await prisma.user.count({ where: { email: { equals: "dup@example.com", mode: "insensitive" } } })).toBe(1);
  });
});

describe("register answers the same whether or not the address has an account", () => {
  it("the same status and body for a new address and an existing one — and no user id in either", async () => {
    const fresh = await register("brand-new@example.com");
    const { user } = await createUser();
    const existing = await register(user.email);

    expect(existing.status).toBe(fresh.status);
    expect(Object.keys(existing.body).sort()).toEqual(Object.keys(fresh.body).sort());
    expect(existing.body.message).toBe(fresh.body.message);
    expect(existing.body.email).toBe(user.email);
    for (const body of [fresh.body, existing.body]) expect(Object.keys(body).sort()).toEqual(["email", "message"]);
  });

  it("an existing, verified account is emailed 'you already have an account' and nothing else changes", async () => {
    const { user } = await createUser();
    const before = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    await register(user.email, { password: "Another-Pass-9" });

    const mails = emailsTo(user.email, EXISTS_SUBJECT);
    expect(mails).toHaveLength(1);
    expect(mails[0].body).toMatch(/already have one/);
    expect(emailsTo(user.email, VERIFY_SUBJECT)).toHaveLength(0);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.password).toBe(before.password); // the password typed on the second form is not applied
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(200);
  });

  it("an existing account that never finished verifying is sent a fresh code instead", async () => {
    const { user } = await createUser({ emailVerified: false, status: "pending_kyc" });
    await register(user.email);
    expect(emailsTo(user.email, VERIFY_SUBJECT)).toHaveLength(1);
    expect(emailsTo(user.email, EXISTS_SUBJECT)).toHaveLength(0);
  });

  it("costs the same either way: a password is hashed whether or not the address was taken", async () => {
    const { user } = await createUser();
    const hash = vi.spyOn(argon2, "hash");
    try {
      await register("hash-new@example.com");
      const forNew = hash.mock.calls.length;
      await register(user.email);
      expect(hash.mock.calls.length - forNew).toBe(forNew);
      expect(forNew).toBe(1);
    } finally {
      hash.mockRestore();
    }
  });
});

describe("verify-email and resend-otp do not reveal which addresses exist", () => {
  it("an unknown address and a wrong code get the same answer", async () => {
    await register("known@example.com");
    const wrong = await request(app).post("/auth/verify-email").send({ email: "known@example.com", otp: "000000" });
    const unknown = await request(app).post("/auth/verify-email").send({ email: "unknown@example.com", otp: "000000" });
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.body).toEqual(wrong.body);
  });

  it("resend-otp says the same for an unknown address, a verified one and one waiting for a code", async () => {
    const { user: verified } = await createUser();
    await register("waiting@example.com");
    await clearCooldowns();
    const answers = [];
    for (const email of ["nobody@example.com", verified.email, "waiting@example.com"]) {
      answers.push(await request(app).post("/auth/resend-otp").send({ email }));
      await clearCooldowns();
    }
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(new Set(answers.map((a) => JSON.stringify(a.body))).size).toBe(1);
    expect(emailsTo(verified.email, VERIFY_SUBJECT)).toHaveLength(0);
    expect(emailsTo("nobody@example.com")).toHaveLength(0);
  });

  it("the old { userId } shape is no longer accepted", async () => {
    const { user } = await createUser({ emailVerified: false });
    expect((await request(app).post("/auth/verify-email").send({ userId: user.id, otp: "123456" })).status).toBe(422);
    expect((await request(app).post("/auth/resend-otp").send({ userId: user.id })).status).toBe(422);
  });
});
