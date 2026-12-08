import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { issueRefreshToken, peekRefreshToken, rememberRotation, rotateRefreshToken } from "../../src/security/refreshTokens";
import { signAccessToken } from "../../src/lib/jwt";
import { createAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { signInAdminThroughApi } from "../helpers/mfa";

// Batch B, item 1: ending a session takes effect at once where it matters (every money-moving admin route re-reads the account),
// and refresh tokens are stored hashed, spent atomically, and kept in families so a replayed one ends the whole session.

const refreshWith = (cookie: string) => request(app).post("/auth/refresh").set("Cookie", cookie);
const cookieOf = (token: string) => `refreshToken=${token}`;
const tokenIn = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
const maxAgeIn = (res: { headers: Record<string, unknown> }) => Number(String(res.headers["set-cookie"]).match(/Max-Age=(\d+)/)![1]);
const expiryOf = (accessToken: string): number => JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString()).exp;

describe("refresh tokens: stored hashed, spent once, in families", () => {
  it("keeps no plain token in Redis", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    const keys = await getRedis().keys("*");
    expect(keys.some((k) => k.includes(token))).toBe(false);
    const values = await Promise.all(keys.map((k) => getRedis().type(k).then((t) => (t === "string" ? getRedis().get(k) : null))));
    expect(values.some((v) => v?.includes(token))).toBe(false);
  });

  it("parallel refreshes with one token (a double reload): the token is spent once and every request gets that one new session", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    const results = await Promise.all([refreshWith(cookieOf(token)), refreshWith(cookieOf(token)), refreshWith(cookieOf(token))]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const cookies = new Set(results.map((r) => String(r.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1]));
    expect(cookies.size).toBe(1); // one new refresh token, not three: the family still has exactly one live token
    expect(new Set(results.map((r) => expiryOf(r.body.accessToken))).size).toBe(1); // and one access-token lifetime
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(0);
    const winnerCookie = [...cookies][0];
    expect(await peekRefreshToken(winnerCookie)).not.toBeNull();
    expect((await refreshWith(cookieOf(winnerCookie))).status).toBe(200);
  });

  it("rotation keeps the family; a token spent MORE than 30 s ago and replayed revokes the whole family, logs it and audits it", async () => {
    const { user } = await createUser();
    const first = await issueRefreshToken(user.id, 0);
    const second = await rotateAndIssue(first, user.id, 31_000);
    const third = await rotateAndIssue(second, user.id);

    // The thief replays the first token.
    expect((await refreshWith(cookieOf(first))).status).toBe(401);
    // The owner's current token is dead too: the family is gone.
    expect(await peekRefreshToken(third)).toBeNull();
    expect((await refreshWith(cookieOf(third))).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
  });

  it("a replay ends only its own family: the user's other sign-ins carry on", async () => {
    const { user } = await createUser();
    const phone = await issueRefreshToken(user.id, 0);
    const laptop = await issueRefreshToken(user.id, 0);
    const phone2 = await rotateAndIssue(phone, user.id, 31_000);
    expect((await refreshWith(cookieOf(phone))).status).toBe(401);
    expect(await peekRefreshToken(phone2)).toBeNull();
    expect((await refreshWith(cookieOf(laptop))).status).toBe(200);
  });

  it("logout ends its family; the cookie cannot refresh afterwards", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    expect((await request(app).post("/auth/logout").set("Cookie", cookieOf(token))).status).toBe(204);
    expect((await refreshWith(cookieOf(token))).status).toBe(401);
  });

  it("an unknown token is simply refused", async () => {
    expect((await refreshWith(cookieOf("f".repeat(96)))).status).toBe(401);
  });

  it("change-password ends every session at once (token_version moves on) and hands the one that asked a new pair", async () => {
    const { user } = await createUser();
    const login = await request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    const mine = String(login.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
    const other = await issueRefreshToken(user.id, 0);
    const res = await request(app)
      .post("/auth/change-password")
      .set({ Authorization: `Bearer ${login.body.accessToken}` })
      .set("Cookie", cookieOf(mine))
      .send({ currentPassword: DEFAULT_TEST_PASSWORD, newPassword: "NewPass@5678" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: "Password changed", accessToken: expect.any(String) });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(1);
    expect(await peekRefreshToken(other)).toBeNull();
    expect(await peekRefreshToken(mine)).toBeNull();
    expect((await refreshWith(cookieOf(other))).status).toBe(401);
    expect((await refreshWith(cookieOf(tokenIn(res)))).status).toBe(200);
  });

  it("change-password without this browser's cookie (the investor app) ends every session and hands back none", async () => {
    const { user } = await createUser();
    const other = await issueRefreshToken(user.id, 0);
    const res = await request(app)
      .post("/auth/change-password")
      .set(authHeaderFor(user.id))
      .send({ currentPassword: DEFAULT_TEST_PASSWORD, newPassword: "NewPass@5678" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: "Password changed" });
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(other)).toBeNull();
  });

  it("change-password ends an admin's other sessions at once: their access tokens stop working on admin routes", async () => {
    const { user } = await createAdmin();
    const asking = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    const elsewhere = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    const res = await request(app).post("/auth/change-password").set(asking.headers).set("Cookie", asking.cookie).send({ currentPassword: DEFAULT_TEST_PASSWORD, newPassword: "NewPass@5678" });
    expect(res.status).toBe(200);
    expect((await request(app).get("/admin/approvals").set(elsewhere.headers)).status).toBe(401);
    expect((await request(app).get("/admin/approvals").set(asking.headers)).status).toBe(401);
    expect((await request(app).get("/admin/approvals").set({ Authorization: `Bearer ${res.body.accessToken}` })).status).toBe(200);
  });

  it("a wrong current password counts toward the account lockout: the tenth locks it, and then even the right one is refused", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id);
    const attempt = (currentPassword: string) => request(app).post("/auth/change-password").set(headers).send({ currentPassword, newPassword: "NewPass@5678" });
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await attempt("Wrong@1234")).status);
    expect(statuses).toEqual([...Array(9).fill(401), 429]);
    const locked = await attempt(DEFAULT_TEST_PASSWORD);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect(await prisma.auditLog.count({ where: { action: "password_change_refused", entityId: user.id } })).toBe(10);
    expect(await prisma.auditLog.count({ where: { action: "account_locked", entityId: user.id } })).toBe(1);
  });
});

/** Spends `token` as if it had been spent `spentMsAgo` ago, and issues its successor in the same family. */
async function rotateAndIssue(token: string, userId: string, spentMsAgo = 0): Promise<string> {
  const rotated = await rotateRefreshToken(token, Date.now() - spentMsAgo);
  if (rotated.status !== "ok") throw new Error("expected a live token");
  return issueRefreshToken(userId, rotated.record.tokenVersion, rotated.record.familyId);
}

// Real time is used for the window except where a test needs "30 seconds later": then only Date is moved (Redis keeps its own clock).
async function thirtyOneSecondsLater<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 31_000);
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

const loginCookie = async (email: string) => tokenIn(await request(app).post("/auth/login").send({ email, password: DEFAULT_TEST_PASSWORD }));

describe("the 30-second grace window for a spent refresh token", () => {
  it("inside it the spent token gets the SAME new session: the same refresh token, an access token that expires when the first does, nothing revoked or audited", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const rotated = await refreshWith(cookieOf(first));
    expect(rotated.status).toBe(200);
    const second = tokenIn(rotated);
    expect(second).not.toBe(first);

    const replay = await refreshWith(cookieOf(first));
    expect(replay.status).toBe(200);
    expect(tokenIn(replay)).toBe(second);
    expect(expiryOf(replay.body.accessToken)).toBe(expiryOf(rotated.body.accessToken));
    // The replayed access token is a working one for the same account.
    expect((await request(app).get("/auth/me").set({ Authorization: `Bearer ${replay.body.accessToken}` })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected" } })).toBe(0);

    // The family still has one live token - the one both responses carry - and it keeps working.
    expect(await peekRefreshToken(second)).not.toBeNull();
    expect((await refreshWith(cookieOf(second))).status).toBe(200);
  });

  it("repeating the replay inside the window gives the same answer every time", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const second = tokenIn(await refreshWith(cookieOf(first)));
    for (let i = 0; i < 3; i++) {
      const replay = await refreshWith(cookieOf(first));
      expect(replay.status).toBe(200);
      expect(tokenIn(replay)).toBe(second);
    }
  });

  it("does not extend anything: the replayed refresh token keeps the life it had, and the replay gives it no new one", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const rotated = await refreshWith(cookieOf(first));
    const second = tokenIn(rotated);
    const before = await getRedis().pttl(`refresh:{${createHash("sha256").update(second).digest("hex")}}`);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const replay = await refreshWith(cookieOf(first));
    const after = await getRedis().pttl(`refresh:{${createHash("sha256").update(second).digest("hex")}}`);
    expect(after).toBeLessThan(before); // it only ever runs down
    expect(maxAgeIn(replay)).toBeLessThanOrEqual(maxAgeIn(rotated));
    expect(maxAgeIn(replay)).toBeLessThan(maxAgeIn(rotated)); // and the cookie was told the time that is left, not a fresh 30 days
    expect(await getRedis().keys("refresh:*")).toHaveLength(1);
  });

  it("keeps no plain token in Redis, grace record included", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const second = tokenIn(await refreshWith(cookieOf(first)));
    const redis = getRedis();
    const keys = await redis.keys("*");
    expect(keys.some((k) => k.startsWith("refresh_grace:"))).toBe(true);
    for (const key of keys) {
      expect(key).not.toContain(second);
      if ((await redis.type(key)) === "string") {
        const value = (await redis.get(key))!;
        expect(value).not.toContain(second);
        expect(value).not.toContain(first);
      }
    }
    // The record is held for the window, not longer.
    const grace = keys.find((k) => k.startsWith("refresh_grace:"))!;
    expect(await redis.ttl(grace)).toBeLessThanOrEqual(30);
  });

  it("outside it (31 s later) the replay revokes the family, is audited, and the owner's newest token is dead too", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const second = tokenIn(await refreshWith(cookieOf(first)));

    const replay = await thirtyOneSecondsLater(() => refreshWith(cookieOf(first)));
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("UNAUTHORIZED");
    expect(replay.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(second)).toBeNull();
    expect((await refreshWith(cookieOf(second))).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
  });

  it("the window is measured from the moment the token was spent, on both sides of 30 s", async () => {
    for (const [ageMs, expected] of [[1_000, 200], [29_500, 200], [30_500, 401], [120_000, 401]] as const) {
      const { user } = await createUser();
      const first = await issueRefreshToken(user.id, 0);
      // Spent `ageMs` ago, with the record a real rotation leaves behind.
      const rotated = await rotateRefreshToken(first, Date.now() - ageMs);
      if (rotated.status !== "ok") throw new Error("expected a live token");
      const next = await issueRefreshToken(user.id, 0, rotated.record.familyId);
      await rememberRotation(first, { next, accessExp: Math.floor(Date.now() / 1000) + 600 }, 30);
      const replay = await refreshWith(cookieOf(first));
      expect({ ageMs, status: replay.status }).toEqual({ ageMs, status: expected });
    }
  });

  it("with no record of what replaced it (an older rotation) it is refused as superseded - nothing issued, nothing revoked - and the newest token works", async () => {
    const { user } = await createUser();
    const first = await issueRefreshToken(user.id, 0);
    const second = await rotateAndIssue(first, user.id, 1_000);
    const replay = await refreshWith(cookieOf(first));
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("REFRESH_SUPERSEDED");
    expect(replay.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(second)).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected" } })).toBe(0);
  });

  it("once the session has rotated on, the older spent token inside the window gets nothing (superseded) and nothing is revoked", async () => {
    const { user } = await createUser();
    const first = await loginCookie(user.email);
    const second = tokenIn(await refreshWith(cookieOf(first)));
    const third = tokenIn(await refreshWith(cookieOf(second)));

    const replay = await refreshWith(cookieOf(first));
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("REFRESH_SUPERSEDED");
    expect(replay.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(third)).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected" } })).toBe(0);
  });

  it("a replay inside the window never hands out anything for a session that has ended since: logout, a bumped token_version, a deactivated account", async () => {
    // Signed out in between.
    const a = await createUser();
    const a1 = await loginCookie(a.user.email);
    const a2 = tokenIn(await refreshWith(cookieOf(a1)));
    expect((await request(app).post("/auth/logout").set("Cookie", cookieOf(a2))).status).toBe(204);
    const afterLogout = await refreshWith(cookieOf(a1));
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.headers["set-cookie"]).toBeUndefined();

    // Sessions ended by the account (a password reset, a role change).
    const b = await createUser();
    const b1 = await loginCookie(b.user.email);
    const b2 = tokenIn(await refreshWith(cookieOf(b1)));
    await prisma.user.update({ where: { id: b.user.id }, data: { tokenVersion: { increment: 1 } } });
    const afterBump = await refreshWith(cookieOf(b1));
    expect(afterBump.status).toBe(401);
    expect(afterBump.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(b2)).toBeNull();

    // Deactivated.
    const c = await createUser();
    const c1 = await loginCookie(c.user.email);
    await refreshWith(cookieOf(c1));
    await prisma.user.update({ where: { id: c.user.id }, data: { status: "inactive" } });
    const afterDeactivate = await refreshWith(cookieOf(c1));
    expect(afterDeactivate.status).toBe(401);
    expect(afterDeactivate.headers["set-cookie"]).toBeUndefined();
  });

  it("a replay inside the window never issues anything to a different account's token", async () => {
    const { user } = await createUser();
    const { user: other } = await createUser();
    const first = await loginCookie(user.email);
    await refreshWith(cookieOf(first));
    const theirs = await issueRefreshToken(other.id, 0);
    await refreshWith(cookieOf(first));
    expect(await peekRefreshToken(theirs)).not.toBeNull();
  });

  describe("the theft case", () => {
    it("a thief who replays a stolen, just-spent token inside the window gets only the owner's own session - and the first to rotate it makes the other's copy a reuse that ends the family", async () => {
      const { user } = await createUser();
      const stolen = await loginCookie(user.email); // the thief copied this cookie
      const owner = tokenIn(await refreshWith(cookieOf(stolen))); // the owner refreshes first
      const thief = tokenIn(await refreshWith(cookieOf(stolen))); // the thief replays inside the window
      expect(thief).toBe(owner); // not a second session, not a longer one

      // The owner moves on; the thief presents the (now spent) token later: that is reuse, and the whole family goes.
      const ownerNext = tokenIn(await refreshWith(cookieOf(owner)));
      const late = await thirtyOneSecondsLater(() => refreshWith(cookieOf(thief)));
      expect(late.status).toBe(401);
      expect(late.headers["set-cookie"]).toBeUndefined();
      expect(await peekRefreshToken(ownerNext)).toBeNull();
      expect((await refreshWith(cookieOf(ownerNext))).status).toBe(401);
      expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
    });

    it("a thief who waits out the window with the stolen token gets nothing and ends the session", async () => {
      const { user } = await createUser();
      const stolen = await loginCookie(user.email);
      const owner = tokenIn(await refreshWith(cookieOf(stolen)));
      const thief = await thirtyOneSecondsLater(() => refreshWith(cookieOf(stolen)));
      expect(thief.status).toBe(401);
      expect(thief.headers["set-cookie"]).toBeUndefined();
      expect(thief.body.accessToken).toBeUndefined();
      expect(await peekRefreshToken(owner)).toBeNull();
      expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
    });

    it("the revocation takes only the stolen session's family: the user's other sign-ins carry on", async () => {
      const { user } = await createUser();
      const laptop = await loginCookie(user.email);
      const phone = await loginCookie(user.email);
      await refreshWith(cookieOf(phone));
      await thirtyOneSecondsLater(() => refreshWith(cookieOf(phone)));
      expect((await refreshWith(cookieOf(laptop))).status).toBe(200);
    });
  });

  describe("admin sessions", () => {
    it("get the same grace: a double refresh returns one session; a replay after the window ends it", async () => {
      const { user } = await createAdmin({ roles: ["finance_admin"] });
      const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
      const rotated = await refreshWith(session.cookie);
      expect(rotated.status).toBe(200);
      const replay = await refreshWith(session.cookie);
      expect(replay.status).toBe(200);
      expect(tokenIn(replay)).toBe(tokenIn(rotated));
      expect(expiryOf(replay.body.accessToken)).toBe(expiryOf(rotated.body.accessToken));
      // The replayed access token is a working admin one.
      expect((await request(app).get("/admin/refunds").set({ Authorization: `Bearer ${replay.body.accessToken}` })).status).toBe(200);

      const late = await thirtyOneSecondsLater(() => refreshWith(session.cookie));
      expect(late.status).toBe(401);
      expect(await peekRefreshToken(tokenIn(rotated))).toBeNull();
      expect(await prisma.auditLog.count({ where: { action: "refresh_token_reuse_detected", entityId: user.id } })).toBe(1);
    });

    it("an admin whose two-factor sign-in was reset in between gets nothing from the replay, and every session of theirs ends", async () => {
      const { user } = await createAdmin({ roles: ["admin"] });
      const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
      const rotated = await refreshWith(session.cookie);
      expect(rotated.status).toBe(200);
      await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false } });
      const replay = await refreshWith(session.cookie);
      expect(replay.status).toBe(401);
      expect(replay.headers["set-cookie"]).toBeUndefined();
      expect(await peekRefreshToken(tokenIn(rotated))).toBeNull();
    });

    it("a deactivated admin gets nothing from the replay", async () => {
      const { user } = await createAdmin({ roles: ["admin"] });
      const session = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
      await refreshWith(session.cookie);
      await prisma.user.update({ where: { id: user.id }, data: { status: "inactive" } });
      const replay = await refreshWith(session.cookie);
      expect(replay.status).toBe(401);
      expect(replay.headers["set-cookie"]).toBeUndefined();
    });
  });
});

describe("refresh rejects a session that no longer matches the account", () => {
  it("a bumped token_version ends the session at the next refresh", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
    const res = await refreshWith(cookieOf(token));
    expect(res.status).toBe(401);
    expect(await peekRefreshToken(token)).toBeNull();
  });

  it("a deactivated or suspended account cannot refresh", async () => {
    for (const status of ["inactive", "suspended"] as const) {
      const { user } = await createUser();
      const token = await issueRefreshToken(user.id, 0);
      await prisma.user.update({ where: { id: user.id }, data: { status } });
      expect((await refreshWith(cookieOf(token))).status).toBe(401);
    }
  });

  it("a refreshed session carries the user's current token_version", async () => {
    const { user } = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: 4 } });
    const token = await issueRefreshToken(user.id, 4);
    const res = await refreshWith(cookieOf(token));
    expect(res.status).toBe(200);
    const claims = JSON.parse(Buffer.from(res.body.accessToken.split(".")[1], "base64url").toString());
    expect(claims.tv).toBe(4);
  });

  it("password reset bumps the version and ends every session", async () => {
    const { user } = await createUser();
    const token = await issueRefreshToken(user.id, 0);
    // The reset code flow itself is covered in tests/auth; here the effect on sessions.
    const { issueCode } = await import("../../src/security/otpStore");
    const code = (await issueCode("password_reset", user.email, 600))!;
    const res = await request(app).post("/auth/reset-password").send({ email: user.email, otp: code, newPassword: "BrandNew@1234" });
    expect(res.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).tokenVersion).toBe(1);
    expect((await refreshWith(cookieOf(token))).status).toBe(401);
  });
});

describe("money-moving admin routes re-read the account on every request", () => {
  const MONEY_READS = ["/admin/approvals", "/admin/refunds", "/admin/payouts/batches", "/admin/profit-periods", "/admin/ledger/transactions?sourceType=investment&sourceId=00000000-0000-4000-8000-000000000001", "/admin/payments/reconciliations", "/admin/returns/balances-check"];

  it("a fresh session works", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const { headers } = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    for (const path of MONEY_READS) expect({ path, status: (await request(app).get(path).set(headers)).status }).toEqual({ path, status: 200 });
  });

  it("a bumped token_version stops the SAME access token at once, on every one of them", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const { headers } = await signInAdminThroughApi(user.email, user.id, DEFAULT_TEST_PASSWORD);
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
    for (const path of MONEY_READS) expect({ path, status: (await request(app).get(path).set(headers)).status }).toEqual({ path, status: 401 });
    expect((await request(app).post("/admin/refunds").set(headers).send({})).status).toBe(401);
    expect((await request(app).post("/admin/approvals/00000000-0000-4000-8000-000000000001/approve").set(headers).send({})).status).toBe(401);
  });

  it("a deactivated admin is stopped at once, with the token still unexpired", async () => {
    const { user } = await createAdmin({ roles: ["finance_admin"] });
    const headers = authHeaderFor(user.id, { roles: ["finance_admin"] });
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(200);
    await prisma.user.update({ where: { id: user.id }, data: { status: "inactive" } });
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(401);
  });

  it("roles come from the database, not the token: a role removed since sign-in no longer opens the route", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    // The token still says admin ...
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(200);
    // ... but the account is now only a compliance admin.
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await prisma.userRole.create({ data: { userId: user.id, roleKey: "compliance_admin" } });
    expect((await request(app).get("/admin/refunds").set(headers)).status).toBe(403);
  });

  it("a token carrying no version counts as 0 (matches a fresh account, not a bumped one)", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const old = signAccessToken({ sub: user.id, roles: ["admin"], permissions: [] });
    expect((await request(app).get("/admin/refunds").set({ Authorization: `Bearer ${old}` })).status).toBe(200);
    await prisma.user.update({ where: { id: user.id }, data: { tokenVersion: 1 } });
    expect((await request(app).get("/admin/refunds").set({ Authorization: `Bearer ${old}` })).status).toBe(401);
  });
});
