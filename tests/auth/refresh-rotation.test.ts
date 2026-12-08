import { describe, expect, it } from "vitest";
import request from "supertest";
import type { Response } from "supertest";
import { app } from "../../src/app";
import { createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";

function extractRefreshCookie(res: Response): string {
  const raw = res.headers["set-cookie"] as unknown as string[] | string | undefined;
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const cookie = cookies.find((c) => c.startsWith("refreshToken="));
  if (!cookie) throw new Error("Response had no refreshToken cookie");
  return cookie.split(";")[0];
}

// Locks in refresh() in auth/service.ts: refreshing spends the OLD token (security/refreshTokens.ts), so a refresh token can
// only ever be used once — replayed inside the grace window it returns the session it was rotated into, after it the session family ends.
describe("Refresh token rotation", () => {
  it("spends a refresh token once: a replay inside the grace window returns the same new session", async () => {
    const { user } = await createUser({ roles: ["investor"] });

    const loginRes = await request(app)
      .post("/auth/login")
      .send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
    expect(loginRes.status).toBe(200);
    const firstCookie = extractRefreshCookie(loginRes);

    const refreshRes = await request(app).post("/auth/refresh").set("Cookie", firstCookie);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.accessToken).toEqual(expect.any(String));
    const secondCookie = extractRefreshCookie(refreshRes);
    expect(secondCookie).not.toBe(firstCookie);

    // Replayed within the grace window it is a browser presenting the cookie it was rotated away from (a double reload): it is given the
    // very session that rotation produced, not a second one...
    const reuseRes = await request(app).post("/auth/refresh").set("Cookie", firstCookie);
    expect(reuseRes.status).toBe(200);
    expect(extractRefreshCookie(reuseRes)).toBe(secondCookie);

    // ...and that session keeps working (tests/auth/session-revocation.test.ts covers the other side of the window, and theft).
    const followUpRes = await request(app).post("/auth/refresh").set("Cookie", secondCookie);
    expect(followUpRes.status).toBe(200);
  });
});
