import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUnenrolledAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { startEnrollment } from "../helpers/mfa";

// Locks in the new first-time MFA enrollment path (A4c/A4d) — before this, the only way to
// get a working twoFactorSecret onto an account was scripts/create-test-admin.ts, which never
// produced a QR code or otpauth:// URI, so an admin's authenticator app and the server could
// never reliably end up holding the same secret. See CLAUDE.md for the full root-cause.
describe("MFA enrollment", () => {
  it("full happy path: start -> secret is inert -> confirm -> MFA is now required at login", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });

    const startRes = await startEnrollment(headers, user.id, user.email);
    expect(startRes.status).toBe(200);
    expect(startRes.body.secret).toEqual(expect.any(String));
    expect(startRes.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(startRes.body.otpauthUrl).toContain(encodeURIComponent(user.email));
    expect(startRes.body.otpauthUrl).toContain("issuer=Investment%20Portal");

    // Not yet active: twoFactorSecret is stored but twoFactorEnabled must still be false, so the
    // account is still "not enrolled" — login gives it only the enrollment-only token, never a session.
    const pending = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(pending.twoFactorSecret).toBe(startRes.body.secret);
    expect(pending.twoFactorEnabled).toBe(false);

    const loginBeforeConfirm = await request(app)
      .post("/auth/login")
      .send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(loginBeforeConfirm.status).toBe(200);
    expect(loginBeforeConfirm.body.mfaRequired).toBeUndefined();
    expect(loginBeforeConfirm.body.mfaEnrollmentRequired).toBe(true);
    expect(loginBeforeConfirm.body.accessToken).toEqual(expect.any(String));
    expect(loginBeforeConfirm.headers["set-cookie"]).toBeUndefined();

    // Wrong code at confirm: rejected, still not enabled.
    const wrongConfirm = await request(app)
      .post("/auth/mfa/enroll/confirm")
      .set(headers)
      .send({ totp: "000000" });
    expect(wrongConfirm.status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(false);

    // Correct code at confirm: now active, and an audit log entry was written.
    const code = authenticator.generate(startRes.body.secret);
    const confirmRes = await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: code });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body).toEqual({ enabled: true, recoveryCodes: expect.any(Array) });

    const enrolled = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(enrolled.twoFactorEnabled).toBe(true);

    const auditRows = await prisma.auditLog.findMany({ where: { entityId: user.id, action: "mfa_enrolled" } });
    expect(auditRows).toHaveLength(1);

    // From here on, login must require MFA.
    const loginAfterConfirm = await request(app)
      .post("/auth/login")
      .send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(loginAfterConfirm.status).toBe(200);
    expect(loginAfterConfirm.body.mfaRequired).toBe(true);
  });

  it("409s starting or confirming enrollment once MFA is already enabled", async () => {
    const { user } = await createAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });

    const startRes = await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: "123456" });
    expect(startRes.status).toBe(409);

    const confirmRes = await request(app)
      .post("/auth/mfa/enroll/confirm")
      .set(headers)
      .send({ totp: "123456" });
    expect(confirmRes.status).toBe(409);
  });

  it("400s confirming before enrollment was ever started", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });

    const res = await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: "123456" });
    expect(res.status).toBe(400);
  });

  it("403s a non-admin role calling either enrollment endpoint", async () => {
    const { user } = await createUser({ roles: ["investor"] });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const startRes = await request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode: "123456" });
    expect(startRes.status).toBe(403);

    const confirmRes = await request(app)
      .post("/auth/mfa/enroll/confirm")
      .set(headers)
      .send({ totp: "123456" });
    expect(confirmRes.status).toBe(403);
  });

  it("401s an unauthenticated caller", async () => {
    const res = await request(app).post("/auth/mfa/enroll/start").send();
    expect(res.status).toBe(401);
  });

  it("restarting enrollment before confirmation replaces the secret", async () => {
    const { user } = await createUnenrolledAdmin();
    const headers = authHeaderFor(user.id, { roles: ["admin"] });

    const first = await startEnrollment(headers, user.id, user.email);
    const second = await startEnrollment(headers, user.id, user.email);
    expect(second.status).toBe(200);
    expect(second.body.secret).not.toBe(first.body.secret);

    // The old secret's code no longer confirms; the new one does.
    const oldCode = authenticator.generate(first.body.secret);
    const staleConfirm = await request(app)
      .post("/auth/mfa/enroll/confirm")
      .set(headers)
      .send({ totp: oldCode });
    expect(staleConfirm.status).toBe(401);

    const newCode = authenticator.generate(second.body.secret);
    const freshConfirm = await request(app)
      .post("/auth/mfa/enroll/confirm")
      .set(headers)
      .send({ totp: newCode });
    expect(freshConfirm.status).toBe(200);
  });
});
