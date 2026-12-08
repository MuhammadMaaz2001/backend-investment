import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { issueRefreshToken, peekRefreshToken } from "../../src/security/refreshTokens";
import { createAdmin, createUnenrolledAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { enrolThroughApi, signInAdminThroughApi } from "../helpers/mfa";

// Batch B, item 2: the admin lifecycle. The super admin alone invites, re-roles, deactivates, reactivates and resets the MFA of
// admins; everything is audited and emailed, and an ended session is stopped at once on the money routes.

const NEW_PASSWORD = "Fresh@Pass123";

async function superAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  return { user, headers: authHeaderFor(user.id, { roles: ["super_admin"] }) };
}

const invite = (headers: object, body: Record<string, unknown>) => request(app).post("/admin/admins").set(headers).send(body);
const act = (headers: object, id: string, what: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/admins/${id}/${what}`).set(headers).send(body);

/** The set-password token from the newest invitation email to `to`. */
function linkTokenFor(to: string): string {
  const mail = [...sentEmails].reverse().find((m) => m.to === to && /set-password\?token=/.test(m.body));
  const token = mail?.body.match(/set-password\?token=([0-9a-f]{64})/)?.[1];
  if (!token) throw new Error(`no invitation link emailed to ${to}`);
  return token;
}
const mailsTo = (to: string, subject: string) => sentEmails.filter((m) => m.to === to && m.subject.includes(subject));

async function invited(roles: string[] = ["finance_admin"], name = "Fiona Finance", existing?: Awaited<ReturnType<typeof superAdmin>>) {
  const sup = existing ?? (await superAdmin());
  const email = `invitee-${Math.random().toString(36).slice(2)}@test.example.local`;
  const res = await invite(sup.headers, { email, name, roles });
  expect(res.status).toBe(201);
  await vi.waitFor(() => linkTokenFor(email), { timeout: 5000 });
  return { sup, email, id: res.body.admin.id as string, token: linkTokenFor(email), body: res.body.admin };
}

describe("inviting an admin", () => {
  it("creates the account with no password, a pending state and a single emailed link", async () => {
    const { id, email, body, token } = await invited(["finance_admin", "compliance_admin"]);
    expect(body).toMatchObject({ email, name: "Fiona Finance", roles: ["compliance_admin", "finance_admin"], status: "invited", mfaEnrolled: false, isSuperAdmin: false, lastSignInAt: null });
    expect(new Date(body.invitationExpiresAt).getTime() - Date.now()).toBeGreaterThan(71 * 3600 * 1000);
    expect(new Date(body.invitationExpiresAt).getTime() - Date.now()).toBeLessThanOrEqual(72 * 3600 * 1000);

    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(user.passwordPending).toBe(true);
    expect(user.displayName).toBe("Fiona Finance");
    // The link's token is stored only as a hash.
    const row = await prisma.adminInvitation.findFirstOrThrow({ where: { userId: id } });
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toBe(token);
    expect(row.tokenHash).not.toContain(token);
    expect(await prisma.auditLog.count({ where: { action: "admin_invited", entityId: id } })).toBe(1);
    // Nothing but the invitation was sent, and it names the 72-hour life.
    const mails = sentEmails.filter((m) => m.to === email);
    expect(mails).toHaveLength(1);
    expect(mails[0].body).toMatch(/72 hours/);
  });

  it("super_admin cannot be handed out, a repeated or existing address is refused, and bodies are strict", async () => {
    const sup = await superAdmin();
    const base = { email: "someone@test.example.local", name: "Some One" };
    expect((await invite(sup.headers, { ...base, roles: ["super_admin"] })).status).toBe(422);
    expect((await invite(sup.headers, { ...base, roles: [] })).status).toBe(422);
    expect((await invite(sup.headers, { ...base, roles: ["admin", "admin"] })).status).toBe(422);
    expect((await invite(sup.headers, { ...base, roles: ["investor"] })).status).toBe(422);
    expect((await invite(sup.headers, { ...base, roles: ["admin"], status: "active" })).status).toBe(422);
    expect((await invite(sup.headers, { email: "bad", name: "x", roles: ["admin"] })).status).toBe(422);
    expect((await invite(sup.headers, { ...base, roles: ["admin"] })).status).toBe(201);
    expect((await invite(sup.headers, { ...base, email: "SomeOne@Test.Example.Local ", roles: ["admin"] })).status).toBe(409);
    const { user } = await createUser();
    expect((await invite(sup.headers, { ...base, email: user.email, roles: ["admin"] })).status).toBe(409);
  });

  it("only the super admin may call it (and every other admin route)", async () => {
    for (const role of ["admin", "finance_admin", "compliance_admin"]) {
      const { user } = await createAdmin({ roles: [role] });
      const headers = authHeaderFor(user.id, { roles: [role] });
      expect((await request(app).get("/admin/admins").set(headers)).status).toBe(403);
      expect((await invite(headers, { email: "x@test.example.local", name: "X", roles: ["admin"] })).status).toBe(403);
      expect((await act(headers, user.id, "deactivate")).status).toBe(403);
    }
    expect((await request(app).get("/admin/admins")).status).toBe(401);
  });
});

describe("an invited admin has no password until they use the link", () => {
  it("cannot sign in with any password, and forgot-password answers the generic 200 but sends nothing", async () => {
    const { email, id } = await invited();
    for (const password of [DEFAULT_TEST_PASSWORD, NEW_PASSWORD, "", "x"]) {
      expect((await request(app).post("/auth/login").send({ email, password: password || "x" })).status).toBe(401);
    }
    const before = sentEmails.length;
    const forgot = await request(app).post("/auth/forgot-password").send({ email });
    expect(forgot.status).toBe(200);
    expect(forgot.body.message).toMatch(/if that email is registered/i);
    await new Promise((r) => setTimeout(r, 300));
    expect(sentEmails.slice(before).filter((m) => m.to === email)).toHaveLength(0);
    // And the answer is the same one an unknown address gets.
    const unknown = await request(app).post("/auth/forgot-password").send({ email: "nobody@test.example.local" });
    expect(unknown.body).toEqual(forgot.body);
    // A reset code cannot be conjured either.
    const reset = await request(app).post("/auth/reset-password").send({ email, otp: "123456", newPassword: NEW_PASSWORD });
    expect(reset.status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).passwordPending).toBe(true);
  });

  it("sets a password from the link once; then must enrol MFA before any real token", async () => {
    const { email, id, token } = await invited();
    const set = await request(app).post("/auth/set-password").send({ token, password: NEW_PASSWORD });
    expect(set.status).toBe(200);
    expect(set.body.accessToken).toBeUndefined();
    expect(set.headers["set-cookie"]).toBeUndefined();
    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(user.passwordPending).toBe(false);
    expect(user.emailVerified).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: "admin_password_set", entityId: id } })).toBe(1);

    // The link is single use.
    expect((await request(app).post("/auth/set-password").send({ token, password: "Another@Pass1" })).status).toBe(400);

    // Signing in gives only the enrolment token - no session.
    const login = await request(app).post("/auth/login").send({ email, password: NEW_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaEnrollmentRequired).toBe(true);
    expect(login.headers["set-cookie"]).toBeUndefined();
    const restricted = { Authorization: `Bearer ${login.body.accessToken}` };
    expect((await request(app).get("/admin/approvals").set(restricted)).status).toBe(401);

    // After enrolment the next sign-in asks for a code.
    await enrolThroughApi(restricted, id, email);
    const again = await request(app).post("/auth/login").send({ email, password: NEW_PASSWORD });
    expect(again.body.mfaRequired).toBe(true);
    expect(again.body.accessToken).toBeUndefined();
  });

  it("the token is never accepted when wrong, malformed, expired, or for an account that was deactivated", async () => {
    const { token, id, sup } = await invited();
    expect((await request(app).post("/auth/set-password").send({ token: "a".repeat(64), password: NEW_PASSWORD })).status).toBe(400);
    expect((await request(app).post("/auth/set-password").send({ token: "short", password: NEW_PASSWORD })).status).toBe(422);
    expect((await request(app).post("/auth/set-password").send({ token, password: "weak" })).status).toBe(422);

    await prisma.adminInvitation.updateMany({ where: { userId: id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await request(app).post("/auth/set-password").send({ token, password: NEW_PASSWORD });
    expect(expired.status).toBe(400);
    expect(expired.body.error.message).toBe((await request(app).post("/auth/set-password").send({ token: "a".repeat(64), password: NEW_PASSWORD })).body.error.message);

    const second = await invited(["admin"], "Second", sup);
    await act(sup.headers, second.id, "deactivate");
    expect((await request(app).post("/auth/set-password").send({ token: second.token, password: NEW_PASSWORD })).status).toBe(400);
  });

  it("two simultaneous uses of one link: exactly one wins", async () => {
    const { token } = await invited();
    const results = await Promise.all([1, 2, 3].map(() => request(app).post("/auth/set-password").send({ token, password: NEW_PASSWORD })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("a re-invite sends a fresh link and kills the old one", async () => {
    const { sup, id, email, token: oldToken } = await invited();
    const res = await act(sup.headers, id, "reinvite");
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(linkTokenFor(email)).not.toBe(oldToken), { timeout: 5000 });
    const newToken = linkTokenFor(email);
    expect(await prisma.adminInvitation.count({ where: { userId: id, usedAt: null, revokedAt: null } })).toBe(1);
    expect((await request(app).post("/auth/set-password").send({ token: oldToken, password: NEW_PASSWORD })).status).toBe(400);
    expect((await request(app).post("/auth/set-password").send({ token: newToken, password: NEW_PASSWORD })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "admin_reinvited", entityId: id } })).toBe(1);
    // Nothing left to resend once a password exists.
    expect((await act(sup.headers, id, "reinvite")).status).toBe(409);
  });
});

describe("listing admins", () => {
  it("shows roles, status, MFA enrolled and last sign-in; the super admin is flagged", async () => {
    const sup = await superAdmin();
    const { user: active } = await createAdmin({ roles: ["admin"] });
    const signedIn = await signInAdminThroughApi(active.email, active.id, DEFAULT_TEST_PASSWORD);
    expect(signedIn.accessToken).toBeTruthy();
    const { user: fresh } = await createUnenrolledAdmin({ roles: ["compliance_admin"] });
    const pending = await invite(sup.headers, { email: "pending@test.example.local", name: "Penny Pending", roles: ["admin"] });
    const gone = await createAdmin({ roles: ["finance_admin"] });
    await act(sup.headers, gone.user.id, "deactivate");
    const { user: investor } = await createUser();

    const res = await request(app).get("/admin/admins").set(sup.headers);
    expect(res.status).toBe(200);
    const byId = new Map<string, Record<string, unknown>>(res.body.admins.map((a: { id: string }) => [a.id, a]));
    expect(byId.has(investor.id)).toBe(false);
    expect(byId.get(sup.user.id)).toMatchObject({ isSuperAdmin: true, roles: ["super_admin"], status: "active", mfaEnrolled: true });
    expect(byId.get(active.id)).toMatchObject({ status: "active", mfaEnrolled: true });
    expect(byId.get(active.id)!.lastSignInAt).toEqual(expect.any(String));
    expect(byId.get(fresh.id)).toMatchObject({ status: "active", mfaEnrolled: false, lastSignInAt: null });
    expect(byId.get(pending.body.admin.id)).toMatchObject({ status: "invited", name: "Penny Pending", invitationExpiresAt: expect.any(String) });
    expect(byId.get(gone.user.id)).toMatchObject({ status: "deactivated", invitationExpiresAt: null });
    for (const a of res.body.admins) expect(JSON.stringify(a)).not.toMatch(/secret|password|hash/i);
  });

  it("a completed sign-in sets last sign-in; a refresh does not", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const { refreshToken } = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    const first = (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).lastSignInAt!;
    expect(first).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 20));
    await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${refreshToken}`);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).lastSignInAt!.getTime()).toBe(first.getTime());
  });
});

describe("changing roles", () => {
  it("replaces the set, bumps the token version at once, ends the sessions, audits and emails the admin", async () => {
    const sup = await superAdmin();
    const { user } = await createAdmin({ roles: ["admin"] });
    const { headers, refreshToken } = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(200);

    const res = await request(app).patch(`/admin/admins/${user.id}/roles`).set(sup.headers).send({ roles: ["compliance_admin"] });
    expect(res.status).toBe(200);
    expect(res.body.admin.roles).toEqual(["compliance_admin"]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(1);

    // The same token is dead on the money routes, and the refresh token is gone.
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(401);
    expect(await peekRefreshToken(refreshToken)).toBeNull();
    expect((await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${refreshToken}`)).status).toBe(401);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "admin_roles_changed", entityId: user.id } });
    expect(JSON.parse(audit.details!)).toEqual({ from: ["admin"], to: ["compliance_admin"] });
    expect(audit.actor).toBe(sup.user.id);
    await new Promise((r) => setTimeout(r, 100));
    expect(mailsTo(user.email, "roles were changed")).toHaveLength(1);
  });

  it("the same roles again change nothing (no bump, no email); super_admin is not assignable", async () => {
    const sup = await superAdmin();
    const { user } = await createAdmin({ roles: ["admin", "finance_admin"] });
    const same = await request(app).patch(`/admin/admins/${user.id}/roles`).set(sup.headers).send({ roles: ["finance_admin", "admin"] });
    expect(same.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(0);
    expect(mailsTo(user.email, "roles were changed")).toHaveLength(0);
    expect((await request(app).patch(`/admin/admins/${user.id}/roles`).set(sup.headers).send({ roles: ["super_admin"] })).status).toBe(422);
    expect((await request(app).patch(`/admin/admins/${user.id}/roles`).set(sup.headers).send({ roles: [] })).status).toBe(422);
  });

  it("the super admin's own roles, an investor and an unknown id are not touched", async () => {
    const sup = await superAdmin();
    const { user: investor } = await createUser();
    expect((await request(app).patch(`/admin/admins/${sup.user.id}/roles`).set(sup.headers).send({ roles: ["admin"] })).status).toBe(409);
    expect((await request(app).patch(`/admin/admins/${investor.id}/roles`).set(sup.headers).send({ roles: ["admin"] })).status).toBe(404);
    expect((await request(app).patch(`/admin/admins/00000000-0000-4000-8000-000000000009/roles`).set(sup.headers).send({ roles: ["admin"] })).status).toBe(404);
    expect(await prisma.userRole.count({ where: { userId: investor.id, roleKey: "admin" } })).toBe(0);
  });
});

describe("deactivating and reactivating", () => {
  it("a deactivated admin cannot sign in, refresh, use a live token on money routes, or reset a password", async () => {
    const sup = await superAdmin();
    const { user } = await createAdmin({ roles: ["finance_admin"] });
    const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    const spare = await issueRefreshToken(user.id, 0);

    const res = await act(sup.headers, user.id, "deactivate");
    expect(res.status).toBe(200);
    expect(res.body.admin.status).toBe("deactivated");
    expect(await prisma.auditLog.count({ where: { action: "admin_deactivated", entityId: user.id } })).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(mailsTo(user.email, "deactivated")).toHaveLength(1);

    expect((await request(app).get("/admin/refunds").set(session.headers)).status).toBe(401);
    expect((await request(app).post("/auth/refresh").set("Cookie", session.cookie)).status).toBe(401);
    expect((await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${spare}`)).status).toBe(401);
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(login.status).toBe(403);

    // No password reset: the code is never sent, and one that existed is useless.
    const before = sentEmails.length;
    expect((await request(app).post("/auth/forgot-password").send({ email: user.email })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(sentEmails.slice(before).filter((m) => m.to === user.email)).toHaveLength(0);
    const { issueCode } = await import("../../src/security/otpStore");
    const code = (await issueCode("password_reset", user.email, 600))!;
    expect((await request(app).post("/auth/reset-password").send({ email: user.email, otp: code, newPassword: NEW_PASSWORD })).status).toBe(400);
  });

  it("an enrolled admin deactivated between the password and the code cannot finish signing in", async () => {
    const sup = await superAdmin();
    const { user, totpSecret } = await createAdmin({ roles: ["admin"] });
    const first = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    await act(sup.headers, user.id, "deactivate");
    const { authenticator } = await import("otplib");
    const verify = await request(app).post("/auth/mfa/verify").send({ mfaToken: first.body.mfaToken, totp: authenticator.generate(totpSecret) });
    expect(verify.status).toBe(403);
  });

  it("reactivation lets them sign in again; repeating either action changes nothing", async () => {
    const sup = await superAdmin();
    const { user } = await createAdmin({ roles: ["admin"] });
    await act(sup.headers, user.id, "deactivate");
    expect((await act(sup.headers, user.id, "deactivate")).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "admin_deactivated", entityId: user.id } })).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(1);

    const res = await act(sup.headers, user.id, "reactivate");
    expect(res.status).toBe(200);
    expect(res.body.admin.status).toBe("active");
    expect((await act(sup.headers, user.id, "reactivate")).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "admin_reactivated", entityId: user.id } })).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(mailsTo(user.email, "reactivated")).toHaveLength(1);
    await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
  });

  it("deactivating an invited admin retires their link", async () => {
    const { sup, id, token } = await invited();
    await act(sup.headers, id, "deactivate");
    expect(await prisma.adminInvitation.count({ where: { userId: id, usedAt: null, revokedAt: null } })).toBe(0);
    expect((await request(app).post("/auth/set-password").send({ token, password: NEW_PASSWORD })).status).toBe(400);
    expect((await act(sup.headers, id, "reinvite")).status).toBe(409);
  });

  it("the super admin cannot deactivate, reset or re-invite themselves", async () => {
    const sup = await superAdmin();
    const res = await act(sup.headers, sup.user.id, "deactivate");
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/your own account/);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: sup.user.id } })).status).toBe("active");
    expect((await act(sup.headers, sup.user.id, "reset-mfa")).status).toBe(409);
    expect((await act(sup.headers, sup.user.id, "reinvite")).status).toBe(409);
  });

  it("a deactivated user is nobody's approver and receives no admin notices", async () => {
    const sup = await superAdmin();
    const { user } = await createAdmin({ roles: ["finance_admin"] });
    const { getPaymentsAdminRecipientUserIds } = await import("../../src/notifications/recipients");
    expect(await getPaymentsAdminRecipientUserIds()).toContain(user.id);
    await act(sup.headers, user.id, "deactivate");
    expect(await getPaymentsAdminRecipientUserIds()).not.toContain(user.id);
  });
});

describe("resetting an admin's MFA", () => {
  it("clears the secret and recovery codes, ends sessions, makes them enrol again, and emails them and the super admin", async () => {
    const sup = await superAdmin();
    const { user } = await createUnenrolledAdmin({ roles: ["admin"] });
    await enrolThroughApi(authHeaderFor(user.id, { roles: ["admin"] }), user.id, user.email);
    const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: user.id } })).toBe(10);

    const res = await act(sup.headers, user.id, "reset-mfa");
    expect(res.status).toBe(200);
    expect(res.body.admin.mfaEnrolled).toBe(false);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, tokenVersion: 1 });
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "admin_mfa_reset", entityId: user.id } })).toBe(1);

    expect((await request(app).get("/admin/refunds").set(session.headers)).status).toBe(401);
    expect((await request(app).post("/auth/refresh").set("Cookie", session.cookie)).status).toBe(401);
    await new Promise((r) => setTimeout(r, 100));
    expect(mailsTo(user.email, "Two-factor sign-in was reset")).toHaveLength(1);
    expect(mailsTo(sup.user.email, "Two-factor sign-in was reset")).toHaveLength(1);

    // At the next sign-in they are asked to enrol again - and may.
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(login.body.mfaEnrollmentRequired).toBe(true);
    await enrolThroughApi({ Authorization: `Bearer ${login.body.accessToken}` }, user.id, user.email);
  });

  it("refuses an admin with nothing to reset", async () => {
    const sup = await superAdmin();
    const { user } = await createUnenrolledAdmin({ roles: ["admin"] });
    expect((await act(sup.headers, user.id, "reset-mfa")).status).toBe(409);
  });
});
