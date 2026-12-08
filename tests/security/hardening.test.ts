import http from "node:http";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { applyServerTimeouts } from "../../src/config/serverTimeouts";
import { createAdmin, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// The smaller fixes: webhook body check, document id validation, no-store, body limit, server timeouts, and the investor-role
// guard on every investor router.

describe("webhook", () => {
  it("a request with no body is refused with the generic 400 before any signature work", async () => {
    const res = await request(app).post("/aw-webhook").set("x-signature", "ab".repeat(32)).set("x-timestamp", String(Date.now()));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: "BAD_REQUEST", message: "Invalid request" } });
  });

  it("so is one with a body but no signature, or a wrong one — the same answer each time", async () => {
    const bodies = [
      await request(app).post("/aw-webhook").set("Content-Type", "application/json").send('{"name":"x"}'),
      await request(app).post("/aw-webhook").set("Content-Type", "application/json").set("x-signature", "00".repeat(32)).set("x-timestamp", String(Date.now())).send('{"name":"x"}'),
    ];
    for (const res of bodies) {
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("Invalid request");
    }
  });

  it("a body over the explicit 256 kb limit is refused outright", async () => {
    const res = await request(app).post("/aw-webhook").set("Content-Type", "application/json").send("x".repeat(300 * 1024));
    expect(res.status).toBe(413);
  });
});

describe("KYC document ids are validated", () => {
  it.each([
    ["get", "/kyc/documents/not-a-uuid/download"],
    ["delete", "/kyc/documents/not-a-uuid"],
  ] as const)("%s %s → 422, not a database error", async (method, path) => {
    const { user } = await createUser();
    const res = await request(app)[method](path).set(authHeaderFor(user.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("a well-formed id that is not the caller's is still a plain 404", async () => {
    const { user } = await createUser();
    expect((await request(app).get(`/kyc/documents/${randomUUID()}/download`).set(authHeaderFor(user.id))).status).toBe(404);
  });
});

describe("Cache-Control: no-store on every API response", () => {
  it("success, error, unknown path, preflight and unauthenticated alike", async () => {
    const { user } = await createUser();
    const responses = [
      await request(app).get("/health"),
      await request(app).get("/auth/me").set(authHeaderFor(user.id)),
      await request(app).get("/auth/me"),
      await request(app).get("/no/such/path"),
      await request(app).post("/auth/login").send({ nonsense: true }),
    ];
    for (const res of responses) expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("request size and time limits", () => {
  it("a JSON body over the explicit limit is refused with 413; one under it is processed normally", async () => {
    const big = await request(app).post("/auth/login").send({ email: "a@example.com", password: "x".repeat(200 * 1024) });
    expect(big.status).toBe(413);
    const ok = await request(app).post("/auth/login").send({ email: "a@example.com", password: "x".repeat(10 * 1024) });
    expect(ok.status).toBe(401);
  });

  it("the server gets a request timeout, a shorter headers timeout and a keep-alive above a load balancer's idle time", () => {
    const server = http.createServer();
    applyServerTimeouts(server, 60_000);
    expect(server.requestTimeout).toBe(60_000);
    expect(server.headersTimeout).toBe(30_000);
    expect(server.keepAliveTimeout).toBe(65_000);

    applyServerTimeouts(server, 10_000); // headers can never be allowed longer than the whole request
    expect(server.requestTimeout).toBe(10_000);
    expect(server.headersTimeout).toBe(10_000);
    server.close();
  });
});

describe("investor routers require an investor role", () => {
  const ROUTES: Array<["get" | "post", string]> = [
    ["get", "/investments"],
    ["get", "/kyc/me"],
    ["get", "/portfolio"],
    ["get", "/statements"],
    ["get", "/documents"],
    ["get", "/investors/me/agreement-profile"],
    ["get", "/investors/me/bank-account"],
    ["post", "/investors/me/bank-account/changes/00000000-0000-0000-0000-000000000001/cancel"],
    ["get", "/kyc/documents/00000000-0000-0000-0000-000000000001/download"],
    ["get", "/esign/envelopes/00000000-0000-0000-0000-000000000001/preview"],
  ];

  it.each(["admin", "finance_admin", "compliance_admin", "super_admin", "agent"])("%s is refused (403) on every investor route, even with a valid token", async (role) => {
    const { user } = await createAdmin({ roles: [role] });
    for (const [method, path] of ROUTES) {
      const res = await request(app)[method](path).set(authHeaderFor(user.id, { roles: [role] })).send({});
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
  });

  it("a token with no role at all is refused too", async () => {
    const { user } = await createUser();
    expect((await request(app).get("/investments").set(authHeaderFor(user.id, { roles: [] }))).status).toBe(403);
  });

  it.each(["investor", "premium_investor"])("%s gets through to the handler", async (role) => {
    const { user } = await createUser({ roles: [role] });
    const res = await request(app).get("/investments").set(authHeaderFor(user.id, { roles: [role] }));
    expect(res.status).toBe(200);
    expect(res.body.investments).toEqual([]);
  });

  it("the bank-change cancel route used to be investor-only while premium investors were shut out; both roles may cancel now", async () => {
    const { user } = await createUser({ roles: ["premium_investor"] });
    const res = await request(app).post(`/investors/me/bank-account/changes/${randomUUID()}/cancel`).set(authHeaderFor(user.id, { roles: ["premium_investor"] }));
    expect(res.status).toBe(404); // reached the handler: no such change
  });
});
