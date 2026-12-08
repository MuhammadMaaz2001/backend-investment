import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { ADMIN_ROLES, MFA_ROLES } from "../../src/config/constants";
import { issueRefreshToken, peekRefreshToken } from "../../src/security/refreshTokens";
import { startEnrollment } from "../helpers/mfa";
import { createAdmin, createUnenrolledAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";

// Two-factor sign-in is mandatory for EVERY admin role, not only the super admin: an admin who has not
// enrolled gets no working session — only a restricted enrollment-only token and no refresh cookie.
// Investors and agents are never asked.

const login = (email: string) => request(app).post("/auth/login").send({ email, password: DEFAULT_TEST_PASSWORD });

/** Routes spanning investor, admin and account areas — the enrollment-only token must open none of them. */
const ROUTES_THAT_REFUSE_THE_TOKEN: { method: "get" | "post"; path: string }[] = [
  { method: "get", path: "/auth/me" },
  { method: "get", path: "/admin/approvals" },
  { method: "get", path: "/admin/investments" },
  { method: "get", path: "/admin/refunds" },
  { method: "get", path: "/admin/payments/reconciliations" },
  { method: "get", path: "/admin/compliance/queue" },
  { method: "get", path: "/investments" },
  { method: "get", path: "/investors/me/agreement-profile" },
  { method: "post", path: "/admin/refunds" },
  { method: "post", path: "/auth/change-password" },
];

describe.each([...ADMIN_ROLES])("an admin holding %s who has not enrolled", (role) => {
  it("gets only an enrollment token (no session, no refresh cookie, no refresh token in the body)", async () => {
    const { user } = await createUnenrolledAdmin({ roles: [role] });
    const res = await login(user.email);
    expect(res.status).toBe(200);
    expect(res.body.mfaEnrollmentRequired).toBe(true);
    expect(res.body.mfaRequired).toBeUndefined();
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/refresh/i);
  });

  it("cannot reach any other route with that token", async () => {
    const { user } = await createUnenrolledAdmin({ roles: [role] });
    const token = { Authorization: `Bearer ${(await login(user.email)).body.accessToken}` };
    for (const { method, path } of ROUTES_THAT_REFUSE_THE_TOKEN) {
      const res = await request(app)[method](path).set(token).send({});
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });

  it("can enroll with it, and from then on is asked for a code and gets a real session only after giving one", async () => {
    const { user } = await createUnenrolledAdmin({ roles: [role] });
    const token = { Authorization: `Bearer ${(await login(user.email)).body.accessToken}` };

    const start = await startEnrollment(token, user.id, user.email);
    expect(start.status).toBe(200);
    const confirm = await request(app).post("/auth/mfa/enroll/confirm").set(token).send({ totp: authenticator.generate(start.body.secret) });
    expect(confirm.status).toBe(200);

    const again = await login(user.email);
    expect(again.body.mfaRequired).toBe(true);
    expect(again.body.accessToken).toBeUndefined();
    expect(again.headers["set-cookie"]).toBeUndefined();

    // The code that confirmed the enrollment is spent (a code works once per time step), so the first sign-in needs the next one.
    const nextCode = authenticator.clone({ epoch: Date.now() + 30_000 }).generate(start.body.secret);
    const verified = await request(app).post("/auth/mfa/verify").send({ mfaToken: again.body.mfaToken, totp: nextCode });
    expect(verified.status).toBe(200);
    expect((await request(app).get("/auth/me").set({ Authorization: `Bearer ${verified.body.accessToken}` })).status).toBe(200);
  });

  it("an enrolled one is asked for a code, never handed a session by the password alone", async () => {
    const { user } = await createAdmin({ roles: [role] });
    const res = await login(user.email);
    expect(res.body.mfaRequired).toBe(true);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.mfaEnrollmentRequired).toBeUndefined();
  });

  it("an old refresh token gives no new session, and the account's refresh tokens are all revoked", async () => {
    const { user } = await createUnenrolledAdmin({ roles: [role] });
    const stale = await issueRefreshToken(user.id, 0);
    const sibling = await issueRefreshToken(user.id, 0);
    const res = await request(app).post("/auth/refresh").set("Cookie", [`refreshToken=${stale}`]).send();
    expect(res.status).toBe(401);
    expect(await getRedis().smembers(`user_refresh_families:${user.id}`)).toEqual([]);
    expect(await peekRefreshToken(sibling)).toBeNull();
  });
});

describe("other ways of being 'not enrolled' are treated the same", () => {
  it("a half-finished enrollment (secret stored, never confirmed) still gets only the enrollment token", async () => {
    const { user } = await createUnenrolledAdmin({ roles: ["finance_admin"] });
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: authenticator.generateSecret(), twoFactorEnabled: false } });
    const res = await login(user.email);
    expect(res.body.mfaEnrollmentRequired).toBe(true);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("MFA switched on with no secret on file is also not enrolled", async () => {
    const { user } = await createAdmin({ roles: ["compliance_admin"] });
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: null } });
    expect((await login(user.email)).body.mfaEnrollmentRequired).toBe(true);
  });

  it("an admin who also holds another role is still an admin", async () => {
    const { user } = await createUnenrolledAdmin({ roles: ["investor", "admin"] });
    expect((await login(user.email)).body.mfaEnrollmentRequired).toBe(true);
  });
});

describe("investors sign in unchanged", () => {
  it.each(["investor", "premium_investor"])("%s: tokens and a refresh cookie straight away, no MFA fields", async (role) => {
    const { user } = await createUser({ roles: [role] });
    const res = await login(user.email);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.mfaRequired).toBeUndefined();
    expect(res.body.mfaEnrollmentRequired).toBeUndefined();
    expect(String(res.headers["set-cookie"])).toContain("refreshToken=");
    expect((await request(app).get("/auth/me").set({ Authorization: `Bearer ${res.body.accessToken}` })).status).toBe(200);
  });

  it("an agent is not: tokens and a refresh cookie from the password alone, no MFA fields", async () => {
    const { user } = await createUser({ roles: ["agent"] });
    const res = await login(user.email);
    expect(res.status).toBe(200);
    expect(res.body.mfaRequired).toBeUndefined();
    expect(res.body.mfaEnrollmentRequired).toBeUndefined();
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(String(res.headers["set-cookie"])).toContain("refreshToken=");
  });

  it("nor is an agent who set up an authenticator before agents stopped using it: never asked, the secret stays stored", async () => {
    const { user } = await createUser({ roles: ["agent"] });
    const secret = authenticator.generateSecret();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: true, twoFactorSecret: secret } });
    const res = await login(user.email);
    expect(res.status).toBe(200);
    expect(res.body.mfaToken).toBeUndefined();
    expect(String(res.headers["set-cookie"])).toContain("refreshToken=");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret).toBe(secret);
  });

  it("MFA_ROLES is exactly the admin roles", () => {
    expect([...MFA_ROLES].sort()).toEqual([...ADMIN_ROLES].sort());
    expect(MFA_ROLES).not.toContain("agent");
  });

  it("an investor's old refresh token still refreshes", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    const res = await request(app).post("/auth/refresh").set("Cookie", [`refreshToken=${token}`]).send();
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
  });
});
