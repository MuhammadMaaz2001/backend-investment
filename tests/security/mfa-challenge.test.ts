import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { getRedis } from "../../src/lib/redis";
import { createAdmin } from "../factories/users";
import { clearRateLimits, login, totpIn, wrongCode } from "../helpers/authFlow";

// H1 — the second sign-in step is bound to the first by a single-use token, and a code works once per time step.

const verify = (body: Record<string, unknown>) => request(app).post("/auth/mfa/verify").send(body);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

async function startChallenge(email: string): Promise<string> {
  const res = await login(email);
  expect(res.status).toBe(200);
  expect(res.body.mfaRequired).toBe(true);
  return res.body.mfaToken as string;
}

describe("the token", () => {
  it("login returns a random 64-hex token and no tokens; it is different every time", async () => {
    const { user } = await createAdmin();
    const first = await login(user.email);
    const second = await login(user.email);
    expect(first.body).toEqual({ user: { id: user.id, role: expect.any(String), email: user.email }, mfaRequired: true, mfaToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(first.body.accessToken).toBeUndefined();
    expect(first.headers["set-cookie"]).toBeUndefined();
    expect(second.body.mfaToken).not.toBe(first.body.mfaToken);
  });

  it("is stored only as a hash, bound to the account, for the configured lifetime", async () => {
    const { user } = await createAdmin();
    const token = await startChallenge(user.email);
    const keys = await getRedis().keys("mfa_challenge:*");
    expect(keys).toEqual([`mfa_challenge:${sha256(token)}`]);
    expect(keys.join("")).not.toContain(token);
    expect(await getRedis().get(keys[0])).toBe(user.id);
    const ttl = await getRedis().ttl(keys[0]);
    expect(ttl).toBeGreaterThan(env.MFA_PENDING_TTL_MINUTES * 60 - 10);
    expect(ttl).toBeLessThanOrEqual(env.MFA_PENDING_TTL_MINUTES * 60);
  });

  it("the old request shape ({ userId, totp }) opens nothing, even with a right code", async () => {
    const { user, totpSecret } = await createAdmin();
    await startChallenge(user.email);
    const res = await verify({ userId: user.id, totp: totpIn(totpSecret) });
    expect(res.status).toBe(422);
    expect(res.body.accessToken).toBeUndefined();
  });

  it("an invented, malformed or expired token is refused", async () => {
    const { user, totpSecret } = await createAdmin();
    expect((await verify({ mfaToken: "f".repeat(64), totp: totpIn(totpSecret) })).status).toBe(401);
    expect((await verify({ mfaToken: "not-a-token", totp: totpIn(totpSecret) })).status).toBe(422);
    const token = await startChallenge(user.email);
    await getRedis().del(`mfa_challenge:${sha256(token)}`); // "five minutes later"
    expect((await verify({ mfaToken: token, totp: totpIn(totpSecret) })).status).toBe(401);
  });

  it("is single-use: after a successful verify the same token (and a fresh code) gets nothing", async () => {
    const { user, totpSecret } = await createAdmin();
    const token = await startChallenge(user.email);
    const ok = await verify({ mfaToken: token, totp: totpIn(totpSecret) });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toEqual(expect.any(String));
    expect(String(ok.headers["set-cookie"])).toContain("refreshToken=");
    expect(await getRedis().keys("mfa_challenge*")).toEqual([]);

    expect((await verify({ mfaToken: token, totp: totpIn(totpSecret, 1) })).status).toBe(401);
  });

  it("a token for one account never opens another: the code is checked against the account that passed the password step", async () => {
    const { user: a } = await createAdmin();
    const { totpSecret: bSecret } = await createAdmin();
    const tokenForA = await startChallenge(a.email);
    expect((await verify({ mfaToken: tokenForA, totp: totpIn(bSecret) })).status).toBe(401);
  });
});

describe("attempts", () => {
  it("five wrong codes end the challenge: the sixth try, with the right code, finds nothing", async () => {
    const { user, totpSecret } = await createAdmin();
    const token = await startChallenge(user.email);
    const code = totpIn(totpSecret);
    for (let i = 0; i < 5; i++) expect((await verify({ mfaToken: token, totp: wrongCode(code) })).status).toBe(401);
    expect(await getRedis().keys("mfa_challenge:*")).toEqual([]); // deleted by the fifth failure, not the sixth request
    expect((await verify({ mfaToken: token, totp: code })).status).toBe(401);
  });

  it("parallel guesses cannot exceed five: 15 at once, then the right code, still refused; exactly five were compared", async () => {
    const { user, totpSecret } = await createAdmin();
    const token = await startChallenge(user.email);
    const code = totpIn(totpSecret);
    const burst = await Promise.all(Array.from({ length: 15 }, () => verify({ mfaToken: token, totp: wrongCode(code) })));
    expect(burst.some((r) => r.status === 200)).toBe(false);
    // Each guess that was actually compared with the code counted one failure against the account: five, never more.
    expect(await getRedis().get(`auth_fail:${user.id}`)).toBe("5");
    await clearRateLimits();
    expect((await verify({ mfaToken: token, totp: code })).status).toBe(401);
  });
});

describe("a code works once", () => {
  it("the same code cannot be used for a second sign-in in the same 30 seconds", async () => {
    const { user, totpSecret } = await createAdmin();
    const code = totpIn(totpSecret);
    expect((await verify({ mfaToken: await startChallenge(user.email), totp: code })).status).toBe(200);

    const replay = await verify({ mfaToken: await startChallenge(user.email), totp: code });
    expect(replay.status).toBe(401);
    expect(replay.body.error.message).toMatch(/already been used/);

    // The next step's code is fine, and the step the used code was accepted in is what is remembered.
    expect((await verify({ mfaToken: await startChallenge(user.email), totp: totpIn(totpSecret, 1) })).status).toBe(200);
    expect((await getRedis().keys(`totp_used:${user.id}:*`)).length).toBe(2);
  });

  it("is keyed by user: another admin's identical-looking step is unaffected", async () => {
    const { user: a, totpSecret: aSecret } = await createAdmin();
    const { user: b, totpSecret: bSecret } = await createAdmin();
    expect((await verify({ mfaToken: await startChallenge(a.email), totp: totpIn(aSecret) })).status).toBe(200);
    expect((await verify({ mfaToken: await startChallenge(b.email), totp: totpIn(bSecret) })).status).toBe(200);
  });
});
