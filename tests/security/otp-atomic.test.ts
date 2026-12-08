import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { issueCode, verifyCode } from "../../src/security/otpStore";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { sentEmails } from "../helpers/mailer";
import { clearCooldowns, clearRateLimits, codeEmailedTo, emailsTo, login, wrongCode } from "../helpers/authFlow";

// C1 — every OTP counter is atomic: parallel guesses cannot beat the five-attempt limit, and asking for a new code while
// one is live does not hand the attempts back.

const RESET_SUBJECT = "Your Investment Portal password reset code";
const VERIFY_SUBJECT = "Your Investment Portal verification code";
const forgot = (email: string) => request(app).post("/auth/forgot-password").send({ email });
const reset = (email: string, otp: string, newPassword = "Brand-New-Pass1") => request(app).post("/auth/reset-password").send({ email, otp, newPassword });

describe("the store itself", () => {
  it.each([1, 2, 3])("round %i: of 60 simultaneous guesses at most 5 are ever compared with the code", async () => {
    const code = (await issueCode("test", "subject", 600, 5))!;
    const right = Math.floor(Math.random() * 60);
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => verifyCode("test", "subject", i === right ? code : wrongCode(code), 5)));

    const compared = results.filter((r) => r === "ok" || r === "wrong").length;
    expect(compared).toBeLessThanOrEqual(5);
    // Everything else was refused without being compared: "exhausted" once the attempts were used up, or "missing" if the
    // right guess was one of the first five and so consumed the code before the rest arrived. Either way, not compared.
    expect(results.filter((r) => r === "exhausted" || r === "missing").length).toBe(60 - compared);
    expect(results.filter((r) => r === "ok").length).toBeLessThanOrEqual(1);
    // If the right guess was not among those compared, the attempts were all used up.
    if (!results.includes("ok")) expect(results.filter((r) => r === "exhausted").length).toBe(55);
  });

  it("the right guess among the first five wins and spends the code; one after them loses", async () => {
    const early = (await issueCode("test", "early", 600, 5))!;
    expect(await verifyCode("test", "early", wrongCode(early), 5)).toBe("wrong");
    expect(await verifyCode("test", "early", early, 5)).toBe("ok");
    expect(await verifyCode("test", "early", early, 5)).toBe("missing");

    const late = (await issueCode("test", "late", 600, 5))!;
    for (let i = 0; i < 5; i++) await verifyCode("test", "late", wrongCode(late), 5);
    expect(await verifyCode("test", "late", late, 5)).toBe("exhausted");
  });

  it("a code that is used up stays dead, and no new one is issued until it would have expired", async () => {
    const code = (await issueCode("test", "dead", 600, 5))!;
    for (let i = 0; i < 5; i++) expect(await verifyCode("test", "dead", wrongCode(code), 5)).toBe("wrong");
    expect(await verifyCode("test", "dead", code, 5)).toBe("exhausted");
    expect(await issueCode("test", "dead", 600, 5)).toBeNull();
  });

  it("re-issuing keeps the count and refreshes the lifetime of both keys", async () => {
    const first = (await issueCode("test", "keep", 600, 5))!;
    await verifyCode("test", "keep", wrongCode(first), 5);
    await verifyCode("test", "keep", wrongCode(first), 5);
    const second = (await issueCode("test", "keep", 600, 5))!;
    expect(await getRedis().get("code_attempts:test:keep")).toBe("2");
    expect(await getRedis().ttl("code_attempts:test:keep")).toBeGreaterThan(590);
    // The old code no longer works; the new one does, and clears both keys.
    expect(await verifyCode("test", "keep", first, 5)).toBe("wrong");
    expect(await verifyCode("test", "keep", second, 5)).toBe("ok");
    expect(await getRedis().exists("code:test:keep", "code_attempts:test:keep")).toBe(0);
  });

  it("stores no bare code: the stored value is a keyed hash, and the attempts key expires with the code", async () => {
    const code = (await issueCode("test", "shape", 600, 5))!;
    await verifyCode("test", "shape", wrongCode(code), 5);
    const stored = (await getRedis().get("code:test:shape"))!;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain(code);
    expect(await getRedis().pttl("code_attempts:test:shape")).toBeGreaterThan(0);
  });
});

describe("password reset over HTTP", () => {
  it("parallel wrong guesses cannot use up more than the five attempts, and the right code is then refused", async () => {
    const { user } = await createUser();
    expect((await forgot(user.email)).status).toBe(200);
    const code = codeEmailedTo(user.email, RESET_SUBJECT);

    const burst = await Promise.all(Array.from({ length: 19 }, () => reset(user.email, wrongCode(code))));
    expect(burst.every((r) => r.status === 400)).toBe(true);

    // All 19 arrived together and every one was counted before anything was compared (the store test above proves that at
    // most five of such a burst are ever compared with the code).
    expect(Number(await getRedis().get(`code_attempts:password_reset:${user.email}`))).toBe(19);
    await clearRateLimits();
    expect((await reset(user.email, code)).status).toBe(400);
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(200); // password unchanged
  });

  it("asking for a new code while one is live reuses the attempt counter instead of resetting it", async () => {
    const { user } = await createUser();
    await forgot(user.email);
    const first = codeEmailedTo(user.email, RESET_SUBJECT);
    for (let i = 0; i < 3; i++) await reset(user.email, wrongCode(first));

    await clearCooldowns();
    expect((await forgot(user.email)).status).toBe(200);
    expect(emailsTo(user.email, RESET_SUBJECT)).toHaveLength(2); // a new code did go out...
    expect(await getRedis().get(`code_attempts:password_reset:${user.email}`)).toBe("3"); // ...but the count carried over

    const second = codeEmailedTo(user.email, RESET_SUBJECT);
    expect(second).not.toBe(first);
    for (let i = 0; i < 2; i++) await reset(user.email, wrongCode(second));
    // Five attempts have now been used across both codes: even the right one is refused.
    expect((await reset(user.email, second)).status).toBe(400);
    expect((await login(user.email, DEFAULT_TEST_PASSWORD)).status).toBe(200);
  });

  it("once the attempts are used up, asking again sends nothing new", async () => {
    const { user } = await createUser();
    await forgot(user.email);
    const code = codeEmailedTo(user.email, RESET_SUBJECT);
    for (let i = 0; i < 5; i++) await reset(user.email, wrongCode(code));
    await clearCooldowns();
    await clearRateLimits();
    const before = emailsTo(user.email, RESET_SUBJECT).length;
    const res = await forgot(user.email);
    expect(res.status).toBe(200); // the same answer as ever
    expect(emailsTo(user.email, RESET_SUBJECT)).toHaveLength(before);
  });

  it("the right code still works inside the limit, and spends itself", async () => {
    const { user } = await createUser();
    await forgot(user.email);
    const code = codeEmailedTo(user.email, RESET_SUBJECT);
    await reset(user.email, wrongCode(code));
    expect((await reset(user.email, code)).status).toBe(200);
    expect((await reset(user.email, code)).status).toBe(400);
    expect((await login(user.email, "Brand-New-Pass1")).status).toBe(200);
  });
});

describe("email verification over HTTP", () => {
  const register = (email: string) => request(app).post("/auth/register").send({ fullName: "Verify Me", email, phone: "+447700900125", password: "Passw0rd!x" });
  const verify = (email: string, otp: string) => request(app).post("/auth/verify-email").send({ email, otp });

  it("five wrong codes use it up; the right one is then refused, and so is a resend while it lives", async () => {
    const email = "verify-limit@example.com";
    await register(email);
    const code = codeEmailedTo(email, VERIFY_SUBJECT);
    for (let i = 0; i < 5; i++) expect((await verify(email, wrongCode(code))).status).toBe(400);
    const sixth = await verify(email, code);
    expect(sixth.status).toBe(429);

    await clearCooldowns();
    await request(app).post("/auth/resend-otp").send({ email });
    expect(emailsTo(email, VERIFY_SUBJECT)).toHaveLength(1); // no new code while the attempts are used up
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).emailVerified).toBe(false);
  });

  it("a resend keeps the count of the live code", async () => {
    const email = "verify-resend@example.com";
    await register(email);
    const first = codeEmailedTo(email, VERIFY_SUBJECT);
    for (let i = 0; i < 3; i++) await verify(email, wrongCode(first));
    await clearCooldowns();
    await request(app).post("/auth/resend-otp").send({ email });
    const second = codeEmailedTo(email, VERIFY_SUBJECT);
    expect(sentEmails.filter((m) => m.to === email && m.subject === VERIFY_SUBJECT)).toHaveLength(2);
    const userId = (await prisma.user.findUniqueOrThrow({ where: { email } })).id;
    expect(await getRedis().get(`code_attempts:verify_email:${userId}`)).toBe("3");
    for (let i = 0; i < 2; i++) await verify(email, wrongCode(second));
    expect((await verify(email, second)).status).toBe(429);
  });

  it("parallel guesses at an email code cannot exceed five comparisons either", async () => {
    const email = "verify-parallel@example.com";
    await register(email);
    const code = codeEmailedTo(email, VERIFY_SUBJECT);
    const burst = await Promise.all(Array.from({ length: 18 }, () => verify(email, wrongCode(code))));
    expect(burst.filter((r) => r.status === 400).length).toBeLessThanOrEqual(5);
    expect(burst.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(13);
    await clearRateLimits();
    expect((await verify(email, code)).status).toBe(429);
  });
});
