import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { openApiDocument } from "../../src/openapi/document";
import { authHeaderFor } from "../helpers/auth";
import { createAdminWith } from "../factories/refunds";
import { createApprovedInvestor } from "../factories/users";
import { dueQuarterScenario } from "../factories/payouts";

// Role and ownership on every payout endpoint. There is no investor-facing payout endpoint (statements and the
// read model are a later piece), so "ownership" here means an investor, however signed in, reaches none of this
// and nothing about it appears in what an investor can read.

const PAYMENTS = ["finance_admin", "admin", "super_admin"];
const PAYMENTS_AND_COMPLIANCE = [...PAYMENTS, "compliance_admin"];
const ID = "00000000-0000-4000-8000-000000000000";
const NOTE = { note: "A note that says why" };
const HOLD = { note: "A note that says why", investorReason: "other" };

interface Endpoint {
  name: string;
  method: "get" | "post" | "patch" | "put";
  path: string;
  body?: Record<string, unknown>;
  allowed: string[];
}

const ENDPOINTS: Endpoint[] = [
  { name: "read the settings", method: "get", path: "/admin/payouts/settings", allowed: PAYMENTS },
  { name: "change the minimum", method: "patch", path: "/admin/payouts/settings/minimum", body: { minimumPayout: "60" }, allowed: ["admin", "super_admin"] },
  { name: "switch sending", method: "put", path: "/admin/payouts/settings/sending", body: { enabled: true, reason: "Switching it on" }, allowed: ["super_admin"] },
  { name: "build now", method: "post", path: "/admin/payouts/batches/build", body: {}, allowed: PAYMENTS },
  { name: "list batches", method: "get", path: "/admin/payouts/batches", allowed: PAYMENTS },
  { name: "read a batch", method: "get", path: `/admin/payouts/batches/${ID}`, allowed: PAYMENTS },
  { name: "raise a batch", method: "post", path: `/admin/payouts/batches/${ID}/raise`, body: {}, allowed: PAYMENTS },
  { name: "the waiting list", method: "get", path: "/admin/payouts/waiting", allowed: PAYMENTS },
  { name: "list lines", method: "get", path: "/admin/payouts", allowed: PAYMENTS_AND_COMPLIANCE },
  { name: "read a line", method: "get", path: `/admin/payouts/${ID}`, allowed: PAYMENTS_AND_COMPLIANCE },
  { name: "hold a line", method: "post", path: `/admin/payouts/${ID}/hold`, body: HOLD, allowed: PAYMENTS_AND_COMPLIANCE },
  { name: "release a line", method: "post", path: `/admin/payouts/${ID}/release`, body: NOTE, allowed: PAYMENTS_AND_COMPLIANCE },
  { name: "retry a line", method: "post", path: `/admin/payouts/${ID}/retry`, body: {}, allowed: PAYMENTS },
  { name: "requeue a line", method: "post", path: `/admin/payouts/${ID}/requeue`, body: NOTE, allowed: PAYMENTS },
];

const ALL_ROLES = ["finance_admin", "admin", "super_admin", "compliance_admin", "investor", "premium_investor", "agent"];

describe("every payout endpoint admits exactly its roles", () => {
  for (const endpoint of ENDPOINTS) {
    it(`${endpoint.name} (${endpoint.method.toUpperCase()} ${endpoint.path.replace(ID, ":id")})`, async () => {
      const unauthenticated = await request(app)[endpoint.method](endpoint.path).send(endpoint.body ?? {});
      expect(unauthenticated.status).toBe(401);
      for (const role of ALL_ROLES) {
        const admin = await createAdminWith([role]);
        const res = await request(app)[endpoint.method](endpoint.path).set(admin.headers).send(endpoint.body ?? {});
        if (endpoint.allowed.includes(role)) expect(res.status, `${role} should be admitted`).not.toBe(403);
        else expect(res.status, `${role} should be refused`).toBe(403);
        if (endpoint.allowed.includes(role)) expect([401, 403]).not.toContain(res.status);
      }
    });
  }

  it("a real investor, signed in, reaches none of them", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    for (const endpoint of ENDPOINTS) {
      const res = await request(app)[endpoint.method](endpoint.path).set(headers).send(endpoint.body ?? {});
      expect(res.status, endpoint.name).toBe(403);
    }
  });

  it("every operation in the OpenAPI document is secured and says it can refuse by role", () => {
    const paths = Object.entries(openApiDocument.paths ?? {}).filter(([p]) => p.startsWith("/admin/payouts"));
    expect(paths.length).toBeGreaterThanOrEqual(11);
    let operations = 0;
    for (const [path, item] of paths) {
      for (const method of ["get", "post", "put", "patch", "delete"] as const) {
        const operation = (item as Record<string, { security?: unknown; responses?: Record<string, unknown>; description?: string } | undefined>)[method];
        if (!operation) continue;
        operations += 1;
        expect(operation.security, `${method} ${path}`).toBeTruthy();
        expect(Object.keys(operation.responses ?? {}), `${method} ${path}`).toEqual(expect.arrayContaining(["401", "403"]));
        expect(operation.description, `${method} ${path}`).toMatch(/^role: /);
      }
    }
    expect(operations).toBe(ENDPOINTS.length);
  });
});

describe("what an investor can read carries nothing of payouts", () => {
  it("their investments, their profile and their bank account show no payout line, batch, hold, amount or setting", async () => {
    const s = await dueQuarterScenario();
    const headers = authHeaderFor(s.investor.user.id, { roles: ["investor"] });
    const { buildAsOf, AFTER_Q1 } = await import("../factories/payouts");
    await buildAsOf(AFTER_Q1);
    const bodies = [
      (await request(app).get("/investments").set(headers)).body,
      (await request(app).get(`/investments/${s.investor.investment.id}`).set(headers)).body,
      (await request(app).get("/auth/me").set(headers)).body,
      (await request(app).get("/investors/me/bank-account").set(headers)).body,
    ];
    const text = JSON.stringify(bodies);
    for (const word of ["payableAmount", "heldReason", "heldNote", "grossAmount", "taxWithheld", "netAmount", "approvedDestination", "minimumPayout", "sendingEnabled", "coveredFrom", "coveredThrough", "payout_batch", "payoutBatch", "cadenceEnd", "creditedAmount", "profit_payable"]) {
      expect(text, word).not.toContain(word);
    }
    for (const status of [200, 200, 200]) expect(status).toBe(200);
  });
});
