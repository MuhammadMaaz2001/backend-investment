import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { sendingEnabledDefault } from "../../src/payouts/settings";
import { createAdmin, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// H4 — the app behaves as production only when NODE_ENV is exactly "production", and in production the dev-only routes do not
// exist at all. Each case loads a fresh copy of the whole app under the environment named.

// These cases boot the whole app as production against the suite's own Redis (plain, on localhost: signing in and /health use it),
// which production's REDIS_URL rule refuses. Only that rule is switched off here; it has its own tests (startup-checks.test.ts).
vi.mock("../../src/config/startupChecks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/config/startupChecks")>()),
  assertRedisUrlConfig: () => undefined,
}));

const loaded: Array<{ prisma: { $disconnect(): Promise<void> }; closeRedis(): Promise<void> }> = [];

async function loadApp(env: Record<string, string>): Promise<Express> {
  vi.resetModules();
  const base: Record<string, string> = {
    DEV_EMAIL_OUTBOX: "false",
    OTP_HMAC_SECRET: "o".repeat(48),
    EMAIL_UNSUBSCRIBE_SECRET: "u".repeat(48),
    API_PUBLIC_URL: "https://api.portal.example",
    PORTAL_URL: "https://portal.example.test",
    ADMIN_PORTAL_URL: "https://admin.example.test",
    AGENT_PORTAL_URL: "https://agent.example.test",
    LOG_LEVEL: "silent",
  };
  for (const [key, value] of Object.entries({ ...base, ...env })) vi.stubEnv(key, value);
  const { app } = await import("../../src/app");
  loaded.push({ prisma: (await import("../../src/lib/prisma")).prisma, closeRedis: (await import("../../src/lib/redis")).closeRedis });
  return app;
}

const PRODUCTION = { NODE_ENV: "production", AIRWALLEX_BASE_URL: "https://api.airwallex.com" };
const DEVELOPMENT = { NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" };
const TEST = { NODE_ENV: "test", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" };
const FUNDS = "/investments/00000000-0000-0000-0000-000000000001/dev/funds-received";

afterEach(async () => {
  for (const { prisma, closeRedis } of loaded.splice(0)) {
    await prisma.$disconnect();
    await closeRedis();
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("the dev-only funds-received route", () => {
  it("does not exist in production — the response is whatever an unknown path under /investments gets, for an admin and for an investor", async () => {
    const app = await loadApp(PRODUCTION);
    const { user: admin } = await createAdmin({ roles: ["super_admin"] });
    const { user: investor } = await createUser();
    // The tokens are signed by the test copy of the app, whose secret the production copy shares (JWT_ACCESS_SECRET is not overridden).
    const asAdmin = authHeaderFor(admin.id, { roles: ["super_admin"] });
    const asInvestor = authHeaderFor(investor.id);
    const UNKNOWN = "/investments/00000000-0000-0000-0000-000000000001/no-such-thing";

    for (const headers of [asAdmin, asInvestor]) {
      const res = await request(app).post(FUNDS).set(headers).send({ amountReceived: "50000.00" });
      const unknown = await request(app).post(UNKNOWN).set(headers).send({ amountReceived: "50000.00" });
      expect(res.status).toBe(unknown.status);
    }
    // For an investor that is a plain 404; an admin is stopped earlier by the investor-only guard. Neither reaches the handler.
    const investorResponse = await request(app).post(FUNDS).set(asInvestor).send({ amountReceived: "50000.00" });
    expect(investorResponse.status).toBe(404);
    expect(investorResponse.text).toContain("Cannot POST"); // Express's own "no such route", not a handler's answer
    expect((await request(app).post(FUNDS).set(asAdmin).send({ amountReceived: "50000.00" })).status).toBe(403);
  });

  it.each([["development", DEVELOPMENT], ["test", TEST]])("is mounted outside production (%s): it asks for a token, and for an admin one", async (_name, env) => {
    const app = await loadApp(env);
    expect((await request(app).post(FUNDS).send({})).status).toBe(401);
    const { user } = await createUser();
    expect((await request(app).post(FUNDS).set(authHeaderFor(user.id)).send({ amountReceived: "1.00" })).status).toBe(403);
  });
});

describe("/openapi.json", () => {
  it("is served in development", async () => {
    const res = await request(await loadApp(DEVELOPMENT)).get("/openapi.json");
    expect(res.status).toBe(200);
    expect(res.body.openapi).toMatch(/^3\./);
    expect(Object.keys(res.body.paths)).toContain("/auth/login");
  });

  it.each([["production", PRODUCTION], ["test", TEST]])("is not served in %s", async (_name, env) => {
    const res = await request(await loadApp(env)).get("/openapi.json");
    expect(res.status).toBe(404);
    expect(res.body.openapi).toBeUndefined();
  });
});

describe("the per-portal OpenAPI documents", () => {
  const under = (paths: string[], prefix: string) => paths.filter((p) => p === prefix || p.startsWith(`${prefix}/`));

  it("are served in development, each with its own portal's paths plus sign-in, and no other portal's", async () => {
    const app = await loadApp(DEVELOPMENT);
    const paths = async (name: string) => {
      const res = await request(app).get(`/openapi/${name}.json`);
      expect(res.status, name).toBe(200);
      expect(res.body.openapi).toMatch(/^3\./);
      return Object.keys(res.body.paths);
    };
    const investor = await paths("investor");
    const admin = await paths("admin");
    const agent = await paths("agent");
    for (const doc of [investor, admin, agent]) expect(doc).toContain("/auth/login");
    expect(investor).toContain("/portfolio");
    expect(under(investor, "/admin").concat(under(investor, "/agent"))).toEqual([]);
    expect(admin).toContain("/admin/approvals");
    expect(admin.filter((p) => !p.startsWith("/admin/") && !p.startsWith("/auth/"))).toEqual([]);
    expect(agent).toContain("/agent/me");
    expect(agent.filter((p) => !p.startsWith("/agent/") && !p.startsWith("/auth/"))).toEqual([]);
  });

  it.each([["production", PRODUCTION], ["test", TEST]])("are not served in %s", async (_name, env) => {
    const app = await loadApp(env);
    for (const name of ["investor", "admin", "agent"]) {
      const res = await request(app).get(`/openapi/${name}.json`);
      expect(res.status, name).toBe(404);
      expect(res.body.openapi).toBeUndefined();
    }
  });
});

describe("Swagger UI at /docs", () => {
  it("development: /docs redirects to /docs/, which serves the page with the four documents and nothing sent to an outside site", async () => {
    const app = await loadApp(DEVELOPMENT);
    const redirect = await request(app).get("/docs");
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe("/docs/");

    const page = await request(app).get("/docs/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.text).toContain("<title>Investment Portal API</title>");
    const csp = String(page.headers["content-security-policy"]);
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("upgrade-insecure-requests");

    const init = await request(app).get("/docs/swagger-ui-init.js");
    expect(init.status).toBe(200);
    // The dropdown: Investor (shown first), Admin, Agent, All, each a document on this server.
    const urls = [...init.text.matchAll(/"name": "([^"]+)",\s*"url": "([^"]+)"/g)].map(([, name, url]) => ({ name, url }));
    expect(urls).toEqual([
      { name: "Investor", url: "/openapi/investor.json" },
      { name: "Admin", url: "/openapi/admin.json" },
      { name: "Agent", url: "/openapi/agent.json" },
      { name: "All", url: "/openapi.json" },
    ]);
    expect(init.text).toContain('"urls.primaryName": "Investor"');
    // The online validator is off (Swagger UI's default sends the document's address to validator.swagger.io), and the page names no other site.
    expect(init.text).toContain('"validatorUrl": null');
    expect(init.text).not.toMatch(/https?:\/\//);

    expect((await request(app).get("/docs/swagger-ui-bundle.js")).status).toBe(200);
    for (const { url } of urls) expect((await request(app).get(url)).status, url).toBe(200);
  });

  it.each([["production", PRODUCTION], ["test", TEST]])("does not exist in %s", async (_name, env) => {
    const app = await loadApp(env);
    for (const path of ["/docs", "/docs/", "/docs/swagger-ui-init.js", "/docs/swagger-ui-bundle.js"]) {
      expect((await request(app).get(path)).status, path).toBe(404);
    }
  });
});

describe("the refresh cookie's Secure flag follows isProduction", () => {
  const signIn = async (app: Express) => {
    const { user } = await createUser();
    return request(app).post("/auth/login").send({ email: user.email, password: DEFAULT_TEST_PASSWORD });
  };

  it("production: Secure, HttpOnly, SameSite=Lax, scoped to /auth", async () => {
    const cookie = String((await signIn(await loadApp(PRODUCTION))).headers["set-cookie"]);
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).toMatch(/; Secure/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/auth/);
  });

  it("not production: no Secure flag (the local frontends run over http)", async () => {
    const cookie = String((await signIn(await loadApp(TEST))).headers["set-cookie"]);
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).not.toMatch(/Secure/);
  });
});

describe("production CORS", () => {
  it("allows the configured portals and not localhost", async () => {
    const app = await loadApp(PRODUCTION);
    expect((await request(app).get("/health").set("Origin", "https://portal.example.test")).headers["access-control-allow-origin"]).toBe("https://portal.example.test");
    expect((await request(app).get("/health").set("Origin", "https://admin.example.test")).headers["access-control-allow-origin"]).toBe("https://admin.example.test");
    expect((await request(app).get("/health").set("Origin", "http://localhost:3000")).headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("TRUST_PROXY reaches Express", () => {
  it("0 by default, the configured number when set", async () => {
    expect((await loadApp(TEST)).get("trust proxy")).toBe(0);
    expect((await loadApp({ ...TEST, TRUST_PROXY: "2" })).get("trust proxy")).toBe(2);
  });
});

describe("the payout sending default", () => {
  it("is off in production and on elsewhere", () => {
    expect(sendingEnabledDefault(true)).toBe(false);
    expect(sendingEnabledDefault(false)).toBe(true);
  });
});
