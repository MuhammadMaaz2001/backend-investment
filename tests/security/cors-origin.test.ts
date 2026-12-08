import { describe, expect, it } from "vitest";
import { peekRefreshToken } from "../../src/security/refreshTokens";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { getRedis } from "../../src/lib/redis";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { login } from "../helpers/authFlow";

// H3 and M7 — only the portals named in PORTAL_URL / ADMIN_PORTAL_URL may call the API from a browser, and the two
// cookie-driven routes (refresh, logout) also refuse a request that names any other site.

const ALLOWED = env.CORS_ALLOWED_ORIGINS[0];
const ADMIN_ALLOWED = env.CORS_ALLOWED_ORIGINS[1];
const EVIL = "https://evil.example";

describe("CORS", () => {
  it("the allowlist is built from PORTAL_URL and ADMIN_PORTAL_URL", () => {
    expect(env.CORS_ALLOWED_ORIGINS).toEqual([new URL(env.PORTAL_URL).origin, new URL(env.ADMIN_PORTAL_URL).origin, new URL(env.AGENT_PORTAL_URL).origin]);
  });

  it.each([ALLOWED, ADMIN_ALLOWED])("an allowed origin (%s) gets its own origin back, with credentials", async (origin) => {
    const res = await request(app).get("/health").set("Origin", origin);
    expect(res.headers["access-control-allow-origin"]).toBe(origin);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers.vary).toMatch(/Origin/i);
  });

  it.each([EVIL, "null", "http://localhost:3000.evil.example", "http://localhost:3001/"])("any other origin (%s) gets no CORS permission", async (origin) => {
    const res = await request(app).get("/health").set("Origin", origin);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("a preflight from another origin is not granted; one from an allowed origin is", async () => {
    const asks = (origin: string) =>
      request(app).options("/auth/login").set("Origin", origin).set("Access-Control-Request-Method", "POST").set("Access-Control-Request-Headers", "content-type,authorization");
    const bad = await asks(EVIL);
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
    expect(bad.headers["access-control-allow-methods"]).toBeUndefined();
    const good = await asks(ALLOWED);
    expect(good.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(good.headers["access-control-allow-methods"]).toMatch(/POST/);
  });

  it("a caller that sends no Origin (not a browser) is unaffected", async () => {
    expect((await request(app).get("/health")).status).toBe(200);
  });
});

async function signedIn() {
  const { user } = await createUser();
  const res = await login(user.email, DEFAULT_TEST_PASSWORD);
  const token = String(res.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
  return { user, token, cookie: `refreshToken=${token}`, accessToken: res.body.accessToken as string };
}

describe("refresh and logout check the Origin", () => {
  it("refresh from another site is refused and does not use up the token", async () => {
    const { token, cookie } = await signedIn();
    const res = await request(app).post("/auth/refresh").set("Cookie", cookie).set("Origin", EVIL);
    expect(res.status).toBe(403);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(await peekRefreshToken(token)).not.toBeNull();
  });

  it("refresh from an allowed origin, from an allowed Referer, or with neither, works", async () => {
    for (const set of [(r: request.Test) => r.set("Origin", ALLOWED), (r: request.Test) => r.set("Referer", `${ADMIN_ALLOWED}/dashboard?x=1`), (r: request.Test) => r]) {
      const { cookie } = await signedIn();
      const res = await set(request(app).post("/auth/refresh").set("Cookie", cookie));
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toEqual(expect.any(String));
    }
  });

  it("a foreign or unreadable Referer (and no Origin) is refused too", async () => {
    const { cookie } = await signedIn();
    expect((await request(app).post("/auth/refresh").set("Cookie", cookie).set("Referer", `${EVIL}/page`)).status).toBe(403);
    expect((await request(app).post("/auth/refresh").set("Cookie", cookie).set("Referer", "not a url")).status).toBe(403);
  });

  it("logout from another site is refused and revokes nothing", async () => {
    const { token, cookie } = await signedIn();
    const res = await request(app).post("/auth/logout").set("Cookie", cookie).set("Origin", EVIL);
    expect(res.status).toBe(403);
    expect(await peekRefreshToken(token)).not.toBeNull();
  });
});

describe("logout works from the refresh cookie alone", () => {
  it("no Authorization header at all: 204, the cookie is cleared and the refresh token is revoked", async () => {
    const { token, cookie } = await signedIn();
    const res = await request(app).post("/auth/logout").set("Cookie", cookie).set("Origin", ALLOWED);
    expect(res.status).toBe(204);
    expect(String(res.headers["set-cookie"])).toMatch(/refreshToken=;/);
    expect(await peekRefreshToken(token)).toBeNull();
    expect((await request(app).post("/auth/refresh").set("Cookie", cookie)).status).toBe(401);
  });

  it("an expired or garbage access token does not stop it either", async () => {
    const { token, cookie } = await signedIn();
    const res = await request(app).post("/auth/logout").set("Cookie", cookie).set("Authorization", "Bearer an.expired.token");
    expect(res.status).toBe(204);
    expect(await peekRefreshToken(token)).toBeNull();
  });

  it("with no cookie, or one that is not a live token, it is still a clean 204", async () => {
    expect((await request(app).post("/auth/logout")).status).toBe(204);
    expect((await request(app).post("/auth/logout").set("Cookie", "refreshToken=unknown")).status).toBe(204);
  });
});
