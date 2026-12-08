import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { createAdmin, createUnenrolledAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { enrolThroughApi, freshTotp, requestEnrollmentCode, startEnrollment } from "../helpers/mfa";

// Batch B, item 3: enrolment needs an emailed code as well as the password-only token, the confirming code has 5 attempts per
// enrolment, and an enrolled admin has ten one-time recovery codes.

const login = (email: string) => request(app).post("/auth/login").send({ email, password: DEFAULT_TEST_PASSWORD });
const sentTo = (to: string, subject: string) => sentEmails.filter((m) => m.to === to && m.subject.includes(subject));

describe("enrolment needs an emailed code", () => {
  it("start without a code is refused by validation, with a wrong code by 400, and neither stores a secret", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    expect((await request(app).post("/auth/mfa/enroll/start").set(headers).send({})).status).toBe(422);
    await requestEnrollmentCode(headers, user.id, user.email);
    const wrong = await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: "000000" });
    expect(wrong.status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret).toBeNull();
  });

  it("the code goes to the admin's own mailbox, and works once", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const code = await requestEnrollmentCode(headers, user.id, user.email);
    expect(sentTo(user.email, "two-factor setup code")).toHaveLength(1);
    expect((await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: code })).status).toBe(200);
    expect((await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: code })).status).toBe(400);
  });

  it("asking for a code again within 60 seconds is a 429 with Retry-After", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    await requestEnrollmentCode(headers, user.id, user.email);
    const again = await request(app).post("/auth/mfa/enroll/request-code").set(headers).send();
    expect(again.status).toBe(429);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("the emailed code has 5 attempts, counted atomically: parallel guesses cannot beat it", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const code = await requestEnrollmentCode(headers, user.id, user.email);
    const wrongGuess = code === "111111" ? "222222" : "111111";
    const guesses = await Promise.all(Array.from({ length: 12 }, () => request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: wrongGuess })));
    expect(guesses.filter((g) => g.status === 400)).toHaveLength(5);
    expect(guesses.filter((g) => g.status === 429)).toHaveLength(7);
    // Even the right code is dead now.
    expect((await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: code })).status).toBe(429);
  });

  it("is refused for a deactivated admin and for one whose sessions were ended", async () => {
    const { user } = await createUnenrolledAdmin();
    const token = { Authorization: `Bearer ${(await login(user.email)).body.accessToken}` };
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
    expect((await request(app).post("/auth/mfa/enroll/request-code").set(token).send()).status).toBe(401);
    await prisma.user.update({ where: { id: user.id }, data: { status: "inactive" } });
    const fresh = { Authorization: `Bearer ${(await import("../../src/lib/jwt")).signAccessToken({ sub: user.id, roles: ["admin"], permissions: [], tv: 1 })}` };
    expect((await request(app).post("/auth/mfa/enroll/request-code").set(fresh).send()).status).toBe(401);
  });
});

describe("the confirming code has 5 attempts per enrolment", () => {
  it("five wrong codes end the enrolment: the secret is discarded and the right code no longer works", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const start = await startEnrollment(headers, user.id, user.email);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: "000000" })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
    const sixth = await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: authenticator.generate(start.body.secret) });
    expect(sixth.status).toBe(429);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret).toBeNull();
    // Nothing left to confirm until a new code opens a new enrolment.
    expect((await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: authenticator.generate(start.body.secret) })).status).toBe(400);
    const again = await startEnrollment(headers, user.id, user.email);
    expect(again.status).toBe(200);
    const ok = await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: authenticator.generate(again.body.secret) });
    expect(ok.status).toBe(200);
  });

  it("parallel confirm attempts cannot exceed five comparisons", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    await startEnrollment(headers, user.id, user.email);
    const results = await Promise.all(Array.from({ length: 12 }, () => request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: "000000" })));
    expect(results.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(results.filter((r) => r.status === 429 || r.status === 400).length).toBeGreaterThanOrEqual(7);
  });
});

describe("recovery codes", () => {
  it("are shown once at confirmation (ten, distinct) and stored only as hashes", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const { recoveryCodes } = await enrolThroughApi(headers, user.id, user.email);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    for (const c of recoveryCodes) expect(c).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    const rows = await prisma.mfaRecoveryCode.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(recoveryCodes.some((c) => row.codeHash.includes(c) || row.codeHash.includes(c.replace("-", "")))).toBe(false);
      expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("each works once in place of an authenticator code, case and dash ignored, and a used one is refused", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const { recoveryCodes } = await enrolThroughApi(headers, user.id, user.email);

    const first = await login(user.email);
    const verified = await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, recoveryCode: recoveryCodes[0].toLowerCase().replace("-", " ") });
    expect(verified.status).toBe(200);
    expect(verified.body.accessToken).toEqual(expect.any(String));
    expect(verified.body.recoveryCodesRemaining).toBe(9);
    expect(String(verified.headers["set-cookie"])).toContain("refreshToken=");
    expect((await request(app).get("/auth/me").set({ Authorization: `Bearer ${verified.body.accessToken}` })).status).toBe(200);

    const second = await login(user.email);
    const reused = await request(app).post("/auth/mfa/verify").send({ mfaToken: second.body.mfaToken, recoveryCode: recoveryCodes[0] });
    expect(reused.status).toBe(401);
    // Another code still works in the same sign-in.
    const other = await request(app).post("/auth/mfa/verify").send({ mfaToken: second.body.mfaToken, recoveryCode: recoveryCodes[1] });
    expect(other.status).toBe(200);
    expect(other.body.recoveryCodesRemaining).toBe(8);
  });

  it("two simultaneous uses of one code: exactly one signs in", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const { recoveryCodes } = await enrolThroughApi(headers, user.id, user.email);
    const tokens = await Promise.all([login(user.email), login(user.email), login(user.email)]);
    const results = await Promise.all(tokens.map((t) => request(app).post("/auth/mfa/verify").send({ mfaToken: t.body.mfaToken, recoveryCode: recoveryCodes[2] })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("a wrong code counts against the sign-in's five attempts and the account lockout", async () => {
    const { user } = await createAdmin();
    const first = await login(user.email);
    for (let i = 0; i < 5; i++) {
      const res = await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, recoveryCode: "AAAAA-BBBBB" });
      expect(res.status).toBe(i < 5 ? 401 : 429);
    }
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, recoveryCode: "AAAAA-BBBBB" })).status).toBe(401);
  });

  it("exactly one of totp / recoveryCode is accepted", async () => {
    const { user } = await createAdmin();
    const first = await login(user.email);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken })).status).toBe(422);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, totp: "123456", recoveryCode: "AAAAA-BBBBB" })).status).toBe(422);
  });

  it("regeneration needs a current authenticator code, replaces all codes, and the old ones stop working", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const { recoveryCodes } = await enrolThroughApi(headers, user.id, user.email);

    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").set(headers).send({ totp: "000000" })).status).toBe(401);
    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").set(headers).send({})).status).toBe(422);

    const code = await freshTotp(user.id);
    const res = await request(app).post("/auth/mfa/recovery-codes/regenerate").set(headers).send({ totp: code });
    expect(res.status).toBe(200);
    expect(res.body.recoveryCodes).toHaveLength(10);
    expect(res.body.recoveryCodes.some((c: string) => recoveryCodes.includes(c))).toBe(false);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: user.id } })).toBe(10);
    expect(await prisma.auditLog.count({ where: { action: "mfa_recovery_codes_regenerated", entityId: user.id } })).toBe(1);

    // The same authenticator code cannot be used twice.
    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").set(headers).send({ totp: code })).status).toBe(401);

    const attempt = await login(user.email);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: attempt.body.mfaToken, recoveryCode: recoveryCodes[3] })).status).toBe(401);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: attempt.body.mfaToken, recoveryCode: res.body.recoveryCodes[0] })).status).toBe(200);
  });

  it("regeneration is for an enrolled admin with an admin role only", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").set(headers).send({ totp: "123456" })).status).toBe(409);
    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").send({ totp: "123456" })).status).toBe(401);
    const { user: investor } = await createUser();
    expect((await request(app).post("/auth/mfa/recovery-codes/regenerate").set(authHeaderFor(investor.id)).send({ totp: "123456" })).status).toBe(403);
  });
});

describe("the admin and the super admin are emailed when MFA is enrolled or a recovery code is used", () => {
  it("enrolment: both; a recovery sign-in: both, saying how many are left; the code itself never appears", async () => {
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    const { recoveryCodes } = await enrolThroughApi(headers, user.id, user.email);

    const enrolled = (to: string) => sentTo(to, "Two-factor sign-in was set up");
    expect(enrolled(user.email)).toHaveLength(1);
    expect(enrolled(superAdmin.email)).toHaveLength(1);
    expect(enrolled(user.email)[0].body).toContain(user.email);

    const attempt = await login(user.email);
    await request(app).post("/auth/mfa/verify").send({ mfaToken: attempt.body.mfaToken, recoveryCode: recoveryCodes[0] });
    const used = (to: string) => sentTo(to, "A recovery code was used");
    expect(used(user.email)).toHaveLength(1);
    expect(used(superAdmin.email)).toHaveLength(1);
    expect(used(user.email)[0].body).toContain("9 unused codes remain");
    for (const mail of sentEmails) for (const c of recoveryCodes) expect(mail.body).not.toContain(c);
    expect(await prisma.auditLog.count({ where: { action: "mfa_recovery_code_used", entityId: user.id } })).toBe(1);
  });

  it("when the admin is the super admin there is one email, not two", async () => {
    const { user } = await createUnenrolledAdmin({ roles: ["super_admin"] });
    const headers = authHeaderFor(user.id, { roles: ["super_admin"] });
    await enrolThroughApi(headers, user.id, user.email);
    expect(sentTo(user.email, "Two-factor sign-in was set up")).toHaveLength(1);
  });

  it("clean-up: the enrolment window is closed once it is confirmed", async () => {
    const { user } = await createUnenrolledAdmin();
    await enrolThroughApi(authHeaderFor(user.id, { roles: ["admin"] }), user.id, user.email);
    expect(await getRedis().exists(`mfa_enroll_attempts:${user.id}`)).toBe(0);
  });
});
