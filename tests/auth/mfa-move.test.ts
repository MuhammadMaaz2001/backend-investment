import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { ADMIN_ROLES } from "../../src/config/constants";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { hashRecoveryCode } from "../../src/security/recoveryCodes";
import { peekRefreshToken } from "../../src/security/refreshTokens";
import { createAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { emailedCode, freshTotp, signInAdminThroughApi } from "../helpers/mfa";

// Moving a signed-in admin's authenticator to a new phone (auth/mfaMove.ts): password + old-phone code, or password + recovery code + emailed
// code; nothing changes until the new phone's code is confirmed; then one transaction swaps the secret, replaces the recovery codes and ends
// every other session, audited and announced.

type Headers = { Authorization: string };
const bearer = (token: string): Headers => ({ Authorization: `Bearer ${token}` });
const start = (headers: Headers, body: object) => request(app).post("/auth/mfa/move/start").set(headers).send(body);
const confirm = (headers: Headers, totp: string) => request(app).post("/auth/mfa/move/confirm").set(headers).send({ totp });
const status = (headers: Headers) => request(app).get("/auth/mfa").set(headers);
const refreshWith = (token: string) => request(app).post("/auth/refresh").set("Cookie", `refreshToken=${token}`);
const cookieIn = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
const secretOf = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).twoFactorSecret!;
const alerts = () => sentEmails.filter((m) => env.SECURITY_ALERT_EMAILS.includes(m.to));

async function signedInAdmin(roles: string[] = ["admin"]) {
  const { user, totpSecret } = await createAdmin({ roles });
  const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
  return { user, oldSecret: totpSecret, ...session };
}

async function requestMoveCode(headers: Headers, userId: string, email: string): Promise<string> {
  await getRedis().del(`cooldown:mfa_move_code:${userId}`);
  const before = sentEmails.length;
  const res = await request(app).post("/auth/mfa/move/request-code").set(headers).send();
  expect(res.status).toBe(200);
  await vi.waitFor(() => expect(sentEmails.length).toBeGreaterThan(before), { timeout: 5000 });
  return emailedCode(email, "code to change your authenticator");
}

describe("moving with the old phone (password + its code)", () => {
  it("nothing changes until the new phone's code is confirmed; then the secret, recovery codes and every other session change together", async () => {
    const a = await signedInAdmin();
    const b = await signInAdminThroughApi(a.user.email, a.user.id, DEFAULT_TEST_PASSWORD);
    const oldRecovery = await prisma.mfaRecoveryCode.count({ where: { userId: a.user.id } });
    const versionBefore = (await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).tokenVersion;

    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect(started.status).toBe(200);
    expect(started.body).toEqual({ secret: expect.any(String), otpauthUrl: expect.stringMatching(/^otpauth:\/\/totp\//), expiresAt: expect.any(String) });
    const newSecret = started.body.secret as string;
    expect(newSecret).not.toBe(a.oldSecret);

    // Still the old phone: the live secret is untouched, the new one waits encrypted.
    expect(await secretOf(a.user.id)).toBe(a.oldSecret);
    const [raw] = await prisma.$queryRaw<{ v: string }[]>`SELECT two_factor_pending_secret_enc AS v FROM users WHERE id = ${a.user.id}::uuid`;
    expect(raw.v.startsWith("bx1.")).toBe(true);
    expect(raw.v).not.toContain(newSecret);
    expect((await status(a.headers)).body).toEqual({ enrolled: true, recoveryCodesRemaining: oldRecovery, move: { expiresAt: started.body.expiresAt } });

    // Straight away: the old phone's code and the new one's fall in the same 30-second step, and the old one does not refuse the new one.
    const done = await confirm(a.headers, authenticator.generate(newSecret));
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ accessToken: expect.any(String), recoveryCodes: expect.any(Array) });
    expect(done.body.recoveryCodes).toHaveLength(10);
    const newCookie = cookieIn(done);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } });
    expect(after.twoFactorSecret).toBe(newSecret);
    expect(after.twoFactorPendingSecret).toBeNull();
    expect(after.twoFactorPendingExpiresAt).toBeNull();
    expect(after.tokenVersion).toBe(versionBefore + 1);
    const codes = await prisma.mfaRecoveryCode.findMany({ where: { userId: a.user.id } });
    expect(codes).toHaveLength(10);
    expect(new Set(codes.map((c) => c.codeHash))).toEqual(new Set(done.body.recoveryCodes.map((c: string) => hashRecoveryCode(a.user.id, c))));

    // Every earlier session is over, this device's included; the pair handed back works.
    expect((await status(a.headers)).status).toBe(401);
    expect((await status(b.headers)).status).toBe(401);
    expect(await peekRefreshToken(a.refreshToken)).toBeNull();
    expect(await peekRefreshToken(b.refreshToken)).toBeNull();
    expect((await refreshWith(b.refreshToken)).status).toBe(401);
    expect((await status(bearer(done.body.accessToken))).status).toBe(200);
    expect((await refreshWith(newCookie)).status).toBe(200);
  });

  it("is audited with ids only, and emails the admin, the super admin and the security alert list without a code, secret or address", async () => {
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const a = await signedInAdmin();
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    const done = await confirm(a.headers, authenticator.generate(started.body.secret));
    expect(done.status).toBe(200);

    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: "mfa_authenticator_changed", entityId: a.user.id } });
    expect(entry.actor).toBe(a.user.id);
    expect(JSON.parse(entry.details as string)).toEqual({ factor: "totp", recoveryCodesReplaced: true });
    expect(await prisma.auditLog.count({ where: { action: "mfa_move_started", entityId: a.user.id } })).toBe(1);
    const everything = JSON.stringify(await prisma.auditLog.findMany({ where: { entityId: a.user.id } }));
    for (const secret of [started.body.secret, a.oldSecret, a.user.email, ...done.body.recoveryCodes]) expect(everything).not.toContain(secret);

    await vi.waitFor(() => {
      expect(sentEmails.filter((m) => m.to === a.user.email && m.subject.includes("authenticator app was changed"))).toHaveLength(1);
      expect(sentEmails.filter((m) => m.to === superAdmin.email && m.subject.includes("authenticator app was changed"))).toHaveLength(1);
    });
    const sent = alerts().filter((m) => m.subject.includes("authenticator was changed"));
    expect(sent.map((m) => m.to).sort()).toEqual([...env.SECURITY_ALERT_EMAILS].sort());
    expect(sent[0].body).toContain(a.user.id);
    for (const mail of sentEmails) for (const secret of [started.body.secret, a.oldSecret, ...done.body.recoveryCodes]) expect(mail.body).not.toContain(secret);
    expect(sent[0].body).not.toContain(a.user.email);
  });

  it("afterwards the new phone signs in, the confirming code cannot be replayed in its step, and the old phone's codes fail", async () => {
    const a = await signedInAdmin();
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    const code = authenticator.generate(started.body.secret);
    expect((await confirm(a.headers, code)).status).toBe(200);

    const login = async () => (await request(app).post("/auth/login").send({ email: a.user.email, password: DEFAULT_TEST_PASSWORD })).body.mfaToken as string;
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: await login(), totp: code })).status).toBe(401);
    const oldCode = authenticator.generate(a.oldSecret);
    if (oldCode !== code) expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: await login(), totp: oldCode })).status).toBe(401);
    const next = authenticator.clone({ epoch: Date.now() + 30_000 }).generate(started.body.secret);
    expect((await request(app).post("/auth/mfa/verify").send({ mfaToken: await login(), totp: next })).status).toBe(200);
  });

  it("a wrong password and a wrong code get the same 401, each counts toward the lockout; a reused code says so", async () => {
    const a = await signedInAdmin();
    const failures = async () => Number((await getRedis().get(`auth_fail:${a.user.id}`)) ?? 0);

    const badPassword = await start(a.headers, { password: "Wrong@1234", totp: await freshTotp(a.user.id) });
    expect(badPassword.status).toBe(401);
    expect(badPassword.body.error.code).toBe("MFA_MOVE_CREDENTIALS_INVALID");
    expect(await failures()).toBe(1);

    const badCode = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: "000000" === (await freshTotp(a.user.id)) ? "111111" : "000000" });
    expect(badCode.status).toBe(401);
    expect(badCode.body.error.code).toBe("MFA_MOVE_CREDENTIALS_INVALID");
    expect(JSON.stringify(badCode.body)).toEqual(JSON.stringify(badPassword.body));
    expect(await failures()).toBe(2);

    const code = await freshTotp(a.user.id);
    expect((await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: code })).status).toBe(200);
    const reused = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: code });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe("TOTP_ALREADY_USED");
    expect(await prisma.auditLog.count({ where: { action: "mfa_move_refused", entityId: a.user.id } })).toBe(2);
  });

  it("a locked account is refused before anything is compared (429 with Retry-After)", async () => {
    const a = await signedInAdmin();
    await getRedis().set(`auth_lock:${a.user.id}`, "1", "EX", 900);
    const res = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect(res.status).toBe(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).twoFactorPendingSecret).toBeNull();
  });

  it("refuses a body with both factors, neither, or an emailed code beside an authenticator code (422)", async () => {
    const a = await signedInAdmin();
    for (const body of [
      { password: DEFAULT_TEST_PASSWORD },
      { password: DEFAULT_TEST_PASSWORD, totp: "123456", recoveryCode: "ABCDE-FGHJK", emailCode: "123456" },
      { password: DEFAULT_TEST_PASSWORD, totp: "123456", emailCode: "123456" },
      { password: DEFAULT_TEST_PASSWORD, recoveryCode: "ABCDE-FGHJK" },
    ]) {
      expect((await start(a.headers, body)).status).toBe(422);
    }
  });
});

describe("moving with a recovery code (old phone gone)", () => {
  it("needs the emailed code too; a wrong emailed code spends no recovery code; then confirm works and replaces the codes", async () => {
    const a = await signedInAdmin();
    const recovery = (await request(app).post("/auth/mfa/recovery-codes/regenerate").set(a.headers).send({ totp: await freshTotp(a.user.id) })).body.recoveryCodes as string[];
    const unused = () => prisma.mfaRecoveryCode.count({ where: { userId: a.user.id, usedAt: null } });

    const emailCode = await requestMoveCode(a.headers, a.user.id, a.user.email);
    const wrong = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, recoveryCode: recovery[0], emailCode: emailCode === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("EMAIL_CODE_INVALID");
    expect(await unused()).toBe(10);

    const wrongRecovery = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, recoveryCode: "ZZZZZ-ZZZZZ", emailCode });
    expect(wrongRecovery.status).toBe(401);
    expect(wrongRecovery.body.error.code).toBe("MFA_MOVE_CREDENTIALS_INVALID");

    const emailCode2 = await requestMoveCode(a.headers, a.user.id, a.user.email);
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, recoveryCode: recovery[0], emailCode: emailCode2 });
    expect(started.status).toBe(200);
    expect(await unused()).toBe(9);
    // The emailed code works once.
    expect((await start(a.headers, { password: DEFAULT_TEST_PASSWORD, recoveryCode: recovery[1], emailCode: emailCode2 })).status).toBe(400);
    await vi.waitFor(() => expect(sentEmails.some((m) => m.to === a.user.email && m.subject.includes("A recovery code was used") && m.body.includes("new authenticator"))).toBe(true));

    const done = await confirm(a.headers, authenticator.generate(started.body.secret));
    expect(done.status).toBe(200);
    expect(JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "mfa_authenticator_changed", entityId: a.user.id } })).details as string)).toEqual({ factor: "recovery_code", recoveryCodesReplaced: true });
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: a.user.id, codeHash: { in: recovery.map((c) => hashRecoveryCode(a.user.id, c)) } } })).toBe(0);
    expect(alerts().find((m) => m.subject.includes("authenticator was changed"))?.body).toContain("recovery code");
  });

  it("asking for the emailed code again within 60 seconds is a 429 with Retry-After", async () => {
    const a = await signedInAdmin();
    await requestMoveCode(a.headers, a.user.id, a.user.email);
    const again = await request(app).post("/auth/mfa/move/request-code").set(a.headers).send();
    expect(again.status).toBe(429);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("confirming", () => {
  it("five wrong codes cancel the change (the fifth is 429 MFA_MOVE_ATTEMPTS_EXHAUSTED); the old phone still works", async () => {
    const a = await signedInAdmin();
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    const right = authenticator.generate(started.body.secret);
    const wrong = right === "000000" ? "111111" : "000000";
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await confirm(a.headers, wrong));
    expect(results.map((r) => r.status)).toEqual([401, 401, 401, 401, 429]);
    expect(results[0].body.error.code).toBe("MFA_CODE_INVALID");
    expect(results[4].body.error.code).toBe("MFA_MOVE_ATTEMPTS_EXHAUSTED");
    expect(Number(results[4].headers["retry-after"])).toBeGreaterThan(0);

    const later = await confirm(a.headers, right);
    expect(later.status).toBe(409);
    expect(later.body.error.code).toBe("MFA_MOVE_NOT_STARTED");
    expect(await secretOf(a.user.id)).toBe(a.oldSecret);
    expect((await status(a.headers)).body.move).toBeNull();
  });

  it("with nothing started, after a cancel, after it expired, or after a restart with a new secret, nothing changes", async () => {
    const a = await signedInAdmin();
    const notStarted = await confirm(a.headers, "123456");
    expect(notStarted.status).toBe(409);
    expect(notStarted.body.error.code).toBe("MFA_MOVE_NOT_STARTED");

    const first = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect((await request(app).delete("/auth/mfa/move").set(a.headers)).status).toBe(204);
    expect((await request(app).delete("/auth/mfa/move").set(a.headers)).status).toBe(204);
    expect((await confirm(a.headers, authenticator.generate(first.body.secret))).status).toBe(409);

    const second = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    await prisma.user.update({ where: { id: a.user.id }, data: { twoFactorPendingExpiresAt: new Date(Date.now() - 1000) } });
    expect((await confirm(a.headers, authenticator.generate(second.body.secret))).status).toBe(409);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).twoFactorPendingSecret).toBeNull();

    const third = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    const fourth = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect(fourth.body.secret).not.toBe(third.body.secret);
    const thirdCode = authenticator.generate(third.body.secret);
    if (thirdCode !== authenticator.generate(fourth.body.secret)) expect((await confirm(a.headers, thirdCode)).status).toBe(401);
    expect(await secretOf(a.user.id)).toBe(a.oldSecret);
  });

  it("the super admin's reset of this admin's two-factor sign-in also drops a waiting change", async () => {
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const a = await signedInAdmin();
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect((await request(app).post(`/admin/admins/${a.user.id}/reset-mfa`).set(authHeaderFor(superAdmin.id, { roles: ["super_admin"] })).send()).status).toBe(200);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } });
    expect(after.twoFactorPendingSecret).toBeNull();
    expect(after.twoFactorPendingExpiresAt).toBeNull();
    expect(await getRedis().exists(`mfa_move_attempts:${a.user.id}`)).toBe(0);
    expect(started.status).toBe(200);
  });
});

describe("who may", () => {
  it.each([...ADMIN_ROLES])("%s can move their own authenticator", async (role) => {
    const a = await signedInAdmin([role]);
    const started = await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) });
    expect(started.status).toBe(200);
    expect((await confirm(a.headers, authenticator.generate(started.body.secret))).status).toBe(200);
  });

  it("investors and agents are refused (403), and an admin with no two-factor sign-in gets 409 MFA_NOT_ENROLLED", async () => {
    const { user: investor } = await createUser();
    const { user: agent } = await createUser();
    for (const headers of [authHeaderFor(investor.id), authHeaderFor(agent.id, { roles: ["agent"] })]) {
      expect((await status(headers)).status).toBe(403);
      expect((await start(headers, { password: DEFAULT_TEST_PASSWORD, totp: "123456" })).status).toBe(403);
      expect((await request(app).post("/auth/mfa/move/request-code").set(headers).send()).status).toBe(403);
      expect((await confirm(headers, "123456")).status).toBe(403);
      expect((await request(app).delete("/auth/mfa/move").set(headers)).status).toBe(403);
    }
    const { user } = await createAdmin();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false, twoFactorSecret: null } });
    const res = await start(authHeaderFor(user.id, { roles: ["admin"] }), { password: DEFAULT_TEST_PASSWORD, totp: "123456" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("MFA_NOT_ENROLLED");
  });

  it("a session ended elsewhere cannot start one (the live check)", async () => {
    const a = await signedInAdmin();
    await prisma.user.update({ where: { id: a.user.id }, data: { tokenVersion: { increment: 1 } } });
    expect((await start(a.headers, { password: DEFAULT_TEST_PASSWORD, totp: await freshTotp(a.user.id) })).status).toBe(401);
  });
});
