import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { issueRefreshToken, peekRefreshToken, rotateRefreshToken } from "../../src/security/refreshTokens";
import { createChallenge } from "../../src/security/mfaChallenge";
import { createAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { sentEmails } from "../helpers/mailer";

// The investor app's sign-in (POST /auth/mobile/*): the web portal's sign-in with the refresh token in the JSON body. Everything
// else (rotation, families, reuse detection, the 30-second grace, token version, limits, lockout) is the same service.

const login = (email: string, password = DEFAULT_TEST_PASSWORD) => request(app).post("/auth/mobile/login").send({ email, password });
const refresh = (refreshToken: string) => request(app).post("/auth/mobile/refresh").send({ refreshToken });

describe("mobile sign-in: tokens in the body, never a cookie", () => {
  it("an investor signs in, gets both tokens in the body and no cookie, and the access token works", async () => {
    const { user } = await createUser();
    const res = await login(user.email);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: expect.any(String), refreshToken: expect.any(String), user: { id: user.id, role: "investor", email: user.email } });
    expect(res.headers["set-cookie"]).toBeUndefined();
    const me = await request(app).get("/auth/me").set({ Authorization: `Bearer ${res.body.accessToken}` });
    expect(me.status).toBe(200);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "login_succeeded", entityId: user.id } });
    expect(JSON.parse(audit.details!)).toEqual({ method: "password", client: "mobile" });
  });

  it("a premium investor signs in too", async () => {
    const { user } = await createUser({ roles: ["premium_investor"] });
    expect((await login(user.email)).status).toBe(200);
  });

  it("refuses an admin (even with the right password) and an agent, and issues them nothing", async () => {
    const { user: admin } = await createAdmin({ roles: ["super_admin"] });
    const { user: agent } = await createUser({ roles: ["agent"] });
    const { user: both } = await createUser({ roles: ["investor", "admin"] });
    // Agents are not asked for two-factor sign-in, so an investor role beside the agent role must not make the account "investor only".
    const { user: investorAgent } = await createUser({ roles: ["investor", "agent"] });
    for (const u of [admin, agent, both, investorAgent]) {
      const res = await login(u.email);
      expect(res.status, u.email).toBe(403);
      expect(res.body.accessToken).toBeUndefined();
      expect(res.body.refreshToken).toBeUndefined();
      expect(res.body.mfaToken).toBeUndefined();
      expect(await prisma.auditLog.count({ where: { action: "login_refused", entityId: u.id } })).toBe(1);
    }
    // A wrong password still looks like any wrong password: it never reveals the role.
    expect((await login(admin.email, "Wrong@1234567")).status).toBe(401);
  });

  it("refuses an unknown address and a wrong password the same way, and shares the web portal's limits", async () => {
    const { user } = await createUser();
    expect((await login("nobody@test.example.local")).status).toBe(401);
    // 5 failures per account in 15 minutes, counted together with the web portal's.
    for (let i = 0; i < 5; i += 1) expect((await login(user.email, "Wrong@1234567")).status).toBe(401);
    const sixth = await login(user.email, "Wrong@1234567");
    expect(sixth.status).toBe(429);
    expect(sixth.headers["retry-after"]).toBeDefined();
    expect((await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD })).status).toBe(429);
  });

  it("locks the account after 10 failed passwords, on the same counter as the web", async () => {
    const { user } = await createUser();
    const { failedAttempt } = await import("../../src/security/accountLock");
    let locked = false;
    for (let i = 0; i < 10 && !locked; i += 1) locked = (await failedAttempt({ id: user.id, email: user.email }, { ip: "127.0.0.1" })).newlyLocked;
    expect(locked).toBe(true);
    const res = await login(user.email);
    expect([423, 429]).toContain(res.status);
    expect(res.body.accessToken).toBeUndefined();
  });

  it("sends no Origin check: a request with a foreign Origin header still works (a native app sends none)", async () => {
    const { user } = await createUser();
    const res = await request(app).post("/auth/mobile/login").set("Origin", "https://evil.example").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(res.status).toBe(200);
  });

  it("refuses a closed, deactivated or suspended account", async () => {
    for (const status of ["closed", "inactive", "suspended"] as const) {
      const { user } = await createUser({ status });
      const res = await login(user.email);
      expect(res.status, status).toBe(403);
      expect(res.body.accessToken).toBeUndefined();
    }
    const { user: closed } = await createUser({ status: "closed" });
    expect((await login(closed.email)).body.error.message).toBe("This account has been closed.");
  });

  it("validates the body", async () => {
    expect((await request(app).post("/auth/mobile/login").send({ email: "nope" })).status).toBe(422);
    expect((await request(app).post("/auth/mobile/refresh").send({})).status).toBe(422);
    expect((await request(app).post("/auth/mobile/refresh").send({ refreshToken: "x", extra: 1 })).status).toBe(422);
    expect((await request(app).post("/auth/mobile/logout").send({})).status).toBe(422);
  });
});

describe("mobile refresh: the same rotation, families, reuse detection and grace window", () => {
  it("rotates: the new token works, the old one inside the grace window gets the same new session, and the family survives", async () => {
    const { user } = await createUser();
    const first = (await login(user.email)).body.refreshToken as string;
    const second = await refresh(first);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(second.body.refreshToken).not.toBe(first);
    expect(second.headers["set-cookie"]).toBeUndefined();

    // The same session, not a second one: the same refresh token, in the body, with no cookie.
    const replay = await refresh(first);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ accessToken: expect.any(String), refreshToken: second.body.refreshToken });
    expect(replay.headers["set-cookie"]).toBeUndefined();
    expect((await refresh(second.body.refreshToken)).status).toBe(200);
  });

  it("a spent token replayed after the grace window ends the whole family and is audited", async () => {
    const { user } = await createUser();
    const first = await issueRefreshToken(user.id, 0);
    const rotated = await rotateRefreshToken(first, Date.now() - 31_000);
    if (rotated.status !== "ok") throw new Error("expected a live token");
    const second = await issueRefreshToken(user.id, 0, rotated.record.familyId);

    expect((await refresh(first)).status).toBe(401);
    expect(await peekRefreshToken(second)).toBeNull();
    expect((await refresh(second)).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
  });

  it("parallel refreshes with one token: one rotation, one new session for all", async () => {
    const { user } = await createUser();
    const token = (await login(user.email)).body.refreshToken as string;
    const results = await Promise.all([refresh(token), refresh(token), refresh(token)]);
    // A double refresh is one rotation: all three get the one new refresh token.
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(results.map((r) => r.body.refreshToken)).size).toBe(1);
  });

  it("a token version that moved on (sessions ended) stops refresh and ends the family", async () => {
    const { user } = await createUser();
    const token = (await login(user.email)).body.refreshToken as string;
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
    expect((await refresh(token)).status).toBe(401);
    expect(await peekRefreshToken(token)).toBeNull();
  });

  it("a closed account cannot refresh", async () => {
    const { user } = await createUser();
    const token = (await login(user.email)).body.refreshToken as string;
    await prisma.user.update({ where: { id: user.id }, data: { status: "closed" } });
    expect((await refresh(token)).status).toBe(401);
  });

  it("an unknown token is refused; an admin's refresh token presented here is refused and its session ended", async () => {
    expect((await refresh("f".repeat(96))).status).toBe(401);
    const { user: admin } = await createAdmin();
    const adminToken = await issueRefreshToken(admin.id, 0);
    expect((await refresh(adminToken)).status).toBe(403);
    expect(await peekRefreshToken(adminToken)).toBeNull();
  });

  it("the web cookie route still works with a token issued by mobile login (one set of families)", async () => {
    const { user } = await createUser();
    const token = (await login(user.email)).body.refreshToken as string;
    expect((await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${token}`)).status).toBe(200);
  });
});

describe("mobile logout", () => {
  it("ends the session family; the token cannot refresh afterwards; an unknown token is still 204", async () => {
    const { user } = await createUser();
    const token = (await login(user.email)).body.refreshToken as string;
    expect((await request(app).post("/auth/mobile/logout").send({ refreshToken: token })).status).toBe(204);
    expect((await refresh(token)).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "logout", entityId: user.id } })).toBe(1);
    expect((await request(app).post("/auth/mobile/logout").send({ refreshToken: "f".repeat(96) })).status).toBe(204);
  });
});

describe("mobile second step", () => {
  it("completes for an investor challenge, returns the refresh token in the body, and is single use", async () => {
    const { user } = await createUser();
    const secret = authenticator.generateSecret();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: true, twoFactorSecret: secret } });
    const mfaToken = await createChallenge(user.id);
    const res = await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken, totp: authenticator.generate(secret) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect((await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken, totp: authenticator.generate(secret) })).status).toBe(401);
  });

  it("refuses a challenge that belongs to an admin and ends it", async () => {
    const { user: admin, totpSecret } = await createAdmin();
    const mfaToken = await createChallenge(admin.id);
    const res = await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken, totp: authenticator.generate(totpSecret) });
    expect(res.status).toBe(403);
    expect(res.body.refreshToken).toBeUndefined();
    expect((await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken, totp: authenticator.generate(totpSecret) })).status).toBe(401);
  });

  it("rejects a malformed token", async () => {
    expect((await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken: "short", totp: "123456" })).status).toBe(422);
    expect((await request(app).post("/auth/mobile/mfa/verify").send({ mfaToken: "a".repeat(64), totp: "123456" })).status).toBe(401);
  });
});

describe("a closed account elsewhere", () => {
  it("keeps its address taken, answers a registration like any other, and sends that address nothing", async () => {
    const { user } = await createUser({ status: "closed" });
    sentEmails.length = 0;
    const res = await request(app).post("/auth/register").send({ email: user.email, password: "Strong@Pass123", fullName: "Someone", phone: "+10000000000" });
    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    expect(await prisma.user.count({ where: { email: user.email } })).toBe(1);
    expect(sentEmails.filter((e) => e.to === user.email)).toEqual([]);
  });
});
