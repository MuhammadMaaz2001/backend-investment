import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { BreakGlassRefusedError, breakGlassResetSuperAdminMfa } from "../../src/admins/breakGlass";
import { peekRefreshToken } from "../../src/security/refreshTokens";
import { createAdmin, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { failNextSends, failSendsAfter, sentEmails } from "../helpers/mailer";
import { freshTotp, signInAdminThroughApi } from "../helpers/mfa";
import { routeInventory } from "../helpers/routeInventory";

// The super admin lost BOTH their authenticator and their recovery codes: the server-only reset (src/admins/breakGlass.ts,
// scripts/break-glass-reset-super-admin-mfa.ts). Announced before anything changes, never silent, never a web route.

const input = (email: string) => ({ email, operator: "Test Operator", reason: "Phone and recovery codes lost, confirmed by phone", host: "test-host" });
const alerts = (subject: string) => sentEmails.filter((m) => env.SECURITY_ALERT_EMAILS.includes(m.to) && m.subject.includes(subject));

async function signedInSuperAdmin() {
  const { user, totpSecret } = await createAdmin({ roles: ["super_admin"] });
  // Recovery codes, as an enrolled super admin would have.
  await request(app).post("/auth/mfa/recovery-codes/regenerate").set((await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD)).headers).send({ totp: await freshTotp(user.id) });
  const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
  return { user, totpSecret, session };
}

describe("break-glass reset of the super admin's two-factor sign-in", () => {
  it("alerts first, then clears the authenticator, the waiting change and the recovery codes, ends every session, lifts the lock, audits, and says it is done", async () => {
    const { user, session } = await signedInSuperAdmin();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorPendingSecret: "JBSWY3DPEHPK3PXP", twoFactorPendingExpiresAt: new Date(Date.now() + 60_000) } });
    await getRedis().set(`auth_lock:${user.id}`, "1", "EX", 900);
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion;

    expect(await breakGlassResetSuperAdminMfa(input(` ${user.email.toUpperCase()} `))).toEqual({ outcome: "reset", doneNoticeSent: true });

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null, tokenVersion: before + 1 });
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: user.id } })).toBe(0);
    expect(await peekRefreshToken(session.refreshToken)).toBeNull();
    expect((await request(app).get("/admin/approvals").set(session.headers)).status).toBe(401);
    expect(await getRedis().exists(`auth_lock:${user.id}`)).toBe(0);

    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: "super_admin_mfa_break_glass_reset", entityId: user.id } });
    expect(entry.actor).toBeNull();
    expect(JSON.parse(entry.details as string)).toEqual({ operator: "Test Operator", host: "test-host", reason: "Phone and recovery codes lost, confirmed by phone" });
    expect(JSON.stringify(entry)).not.toContain(user.email);

    // Advance alert and completion notice: to the alert list and the super admin, in that order; no address in the body.
    const about = alerts("is about to be reset");
    const done = alerts("was reset");
    expect(about.map((m) => m.to).sort()).toEqual([...env.SECURITY_ALERT_EMAILS].sort());
    expect(done.map((m) => m.to).sort()).toEqual([...env.SECURITY_ALERT_EMAILS].sort());
    expect(sentEmails.indexOf(about[0])).toBeLessThan(sentEmails.indexOf(done[0]));
    expect(sentEmails.filter((m) => m.to === user.email && m.subject.includes("super admin's two-factor sign-in"))).toHaveLength(2);
    for (const mail of [...about, ...done]) {
      expect(mail.body).toContain(user.id);
      expect(mail.body).toContain("Test Operator");
      expect(mail.body).not.toContain(user.email);
    }

    // The next sign-in sets it up again, like any admin's.
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaEnrollmentRequired).toBe(true);
  });

  it("changes nothing if the advance alert cannot be sent", async () => {
    const { user, totpSecret } = await signedInSuperAdmin();
    failNextSends(1);
    await expect(breakGlassResetSuperAdminMfa(input(user.email))).rejects.toThrow(BreakGlassRefusedError);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.twoFactorSecret).toBe(totpSecret);
    expect(after.twoFactorEnabled).toBe(true);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: user.id } })).toBe(10);
    expect(await prisma.auditLog.count({ where: { action: "super_admin_mfa_break_glass_reset" } })).toBe(0);
  });

  it("is done, and says the completion notice failed, if only that one cannot be sent", async () => {
    const { user } = await signedInSuperAdmin();
    // The advance alert (the alert list and the super admin) goes through; the first completion notice fails.
    failSendsAfter(env.SECURITY_ALERT_EMAILS.length + 1, 1);
    expect(await breakGlassResetSuperAdminMfa(input(user.email))).toEqual({ outcome: "reset", doneNoticeSent: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(false);
    expect(alerts("is about to be reset")).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
  });

  it("refuses an address that is not the super admin's, and an admin who is not the super admin, changing nothing", async () => {
    const { user } = await signedInSuperAdmin();
    const { user: admin } = await createAdmin();
    for (const email of ["someone@example.test", admin.email]) {
      await expect(breakGlassResetSuperAdminMfa(input(email))).rejects.toThrow(BreakGlassRefusedError);
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(true);
    expect(sentEmails.filter((m) => m.subject.includes("super admin's two-factor"))).toHaveLength(0);
  });

  it("refuses with an empty alert list, and has nothing to do for a super admin with no two-factor sign-in", async () => {
    const { user } = await signedInSuperAdmin();
    const list = env.SECURITY_ALERT_EMAILS;
    (env as { SECURITY_ALERT_EMAILS: string[] }).SECURITY_ALERT_EMAILS = [];
    try {
      await expect(breakGlassResetSuperAdminMfa(input(user.email))).rejects.toThrow(/alert list/);
    } finally {
      (env as { SECURITY_ALERT_EMAILS: string[] }).SECURITY_ALERT_EMAILS = list;
    }
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false, twoFactorSecret: null } });
    expect(await breakGlassResetSuperAdminMfa(input(user.email))).toEqual({ outcome: "nothing_to_reset" });
    expect(sentEmails.filter((m) => m.subject.includes("super admin's two-factor"))).toHaveLength(0);
  });

  it("has no web route", () => {
    expect(routeInventory().filter((r) => /break-?glass/i.test(r.path))).toEqual([]);
  });
});
