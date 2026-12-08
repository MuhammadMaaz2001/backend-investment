import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { issueRefreshToken } from "../../src/security/refreshTokens";
import { createAdmin, createUnenrolledAdmin } from "../factories/users";
import { codeEmailedTo } from "../helpers/authFlow";
import { freshTotp } from "../helpers/mfa";
import { sentEmails } from "../helpers/mailer";

// An admin who forgot their password uses the same two public routes as an investor (POST /auth/forgot-password, then POST /auth/reset-password
// with the emailed code). Resetting the password never touches two-factor sign-in: the next sign-in still asks for the authenticator code (or,
// for an admin who never enrolled, still sends them to enrolment), and every session the admin had ends.

const RESET = "Your Investment Portal password reset code";
const NEW_PASSWORD = "Reset@Pass456";

async function resetThroughApi(email: string) {
  const forgot = await request(app).post("/auth/forgot-password").send({ email });
  expect(forgot.status).toBe(200);
  await vi.waitFor(() => codeEmailedTo(email, RESET), { timeout: 5000 });
  const reset = await request(app).post("/auth/reset-password").send({ email, otp: codeEmailedTo(email, RESET), newPassword: NEW_PASSWORD });
  expect(reset.status).toBe(200);
}

describe("an admin resets a forgotten password", () => {
  it("works for an enrolled admin, ends their sessions, and the next sign-in still needs the authenticator code", async () => {
    for (const role of ["admin", "finance_admin", "compliance_admin", "super_admin"]) {
      const { user, totpSecret } = await createAdmin({ roles: [role] });
      const oldRefresh = await issueRefreshToken(user.id, 0);
      await resetThroughApi(user.email);

      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(after).toMatchObject({ twoFactorEnabled: true, twoFactorSecret: totpSecret });
      expect(after.tokenVersion).toBe(user.tokenVersion + 1);
      // The old session is over.
      expect((await request(app).post("/auth/refresh").set("Cookie", [`refreshToken=${oldRefresh}`]).send()).status).toBe(401);
      // The old password no longer works; the new one only gets as far as the second step.
      expect((await request(app).post("/auth/login").send({ email: user.email, password: "TestPass@1234" })).status).toBe(401);
      const login = await request(app).post("/auth/login").send({ email: user.email, password: NEW_PASSWORD });
      expect(login.status, role).toBe(200);
      expect(login.body.mfaRequired, role).toBe(true);
      expect(login.body.accessToken).toBeUndefined();
      expect(login.headers["set-cookie"]).toBeUndefined();
      const verified = await request(app).post("/auth/mfa/verify").send({ mfaToken: login.body.mfaToken, totp: await freshTotp(user.id) });
      expect(verified.status, role).toBe(200);
      expect(verified.body.accessToken).toEqual(expect.any(String));
      expect(await prisma.auditLog.count({ where: { action: "password_reset_completed", entityId: user.id } })).toBe(1);
    }
  });

  it("an admin who never enrolled is still sent to enrolment after a reset", async () => {
    const { user } = await createUnenrolledAdmin({ roles: ["admin"] });
    await resetThroughApi(user.email);
    const login = await request(app).post("/auth/login").send({ email: user.email, password: NEW_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaEnrollmentRequired).toBe(true);
    expect(login.headers["set-cookie"]).toBeUndefined();
  });

  it("the reset email carries the code and nothing about the authenticator", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    await resetThroughApi(user.email);
    const mail = sentEmails.find((m) => m.to === user.email && m.subject === RESET)!;
    expect(mail.body).toMatch(/\b\d{6}\b/);
    expect(mail.body).not.toMatch(/two-factor|authenticator|secret/i);
  });
});
