import { describe, expect, it } from "vitest";
import "../../src/app"; // loads every module, so every approval action is registered
import { listApprovalActions, needsSuperAdminStepUp } from "../../src/approvals/registry";
import { STEP_UP_ACTION_ROUTES, STEP_UP_DELETE_ROUTES, STEP_UP_DIRECT_ROUTES, STEP_UP_GENERIC_ROUTES, STEP_UP_OPERATIONS } from "../../src/openapi/stepUpOperations";
import { getOpenApiDocument } from "../helpers/openapi";

// The super admin acting alone must carry a fresh authenticator code in X-Step-Up-Code on every request that raises or decides an action that moves money.
// The contract the frontends are generated from has to say so on each of those requests, or a client never sends the header and the request is refused.

const HEADER = "X-Step-Up-Code";
const declaresHeader = (operation: { parameters?: { name?: string; in?: string }[] } | undefined) => (operation?.parameters ?? []).some((p) => p.in === "header" && p.name === HEADER);

describe("X-Step-Up-Code in the OpenAPI document", () => {
  it("is declared (once, optional, six digits) on every step-up route, and every one of them is in the document", async () => {
    const { body } = await getOpenApiDocument();
    expect(STEP_UP_OPERATIONS.length).toBeGreaterThanOrEqual(14);
    for (const [path, method] of STEP_UP_OPERATIONS) {
      const operation = body.paths[path]?.[method];
      expect(operation, `${method.toUpperCase()} ${path} is in the document`).toBeDefined();
      const declared = (operation.parameters as { name?: string; in?: string; required?: boolean; schema?: { pattern?: string } }[]).filter((p) => p.name === HEADER);
      expect(declared, `${method.toUpperCase()} ${path} declares the header exactly once`).toHaveLength(1);
      expect(declared[0]).toMatchObject({ in: "header", required: false, schema: { type: "string", pattern: "^[0-9]{6}$" } });
    }
  });

  it("is declared on no other route: the list and the document agree both ways", async () => {
    const { body } = await getOpenApiDocument();
    const listed = new Set(STEP_UP_OPERATIONS.map(([path, method]) => `${method} ${path}`));
    const declaring: string[] = [];
    for (const [path, item] of Object.entries<Record<string, any>>(body.paths)) {
      for (const [method, operation] of Object.entries(item)) if (declaresHeader(operation)) declaring.push(`${method} ${path}`);
    }
    expect(declaring.sort()).toEqual([...listed].sort());
  });

  it("covers every registered action that moves money (or is held to the same protection): one that is not on the list fails here, before a client finds out", () => {
    const moving = listApprovalActions().filter((a) => needsSuperAdminStepUp(a));
    expect(moving.length).toBeGreaterThanOrEqual(13);
    const keys = moving.map((a) => `${a.entityType}:${a.action}`).sort();
    for (const key of keys) expect(STEP_UP_ACTION_ROUTES[key], `${key} has its routes named in openapi/stepUpOperations.ts`).toBeDefined();
    for (const key of Object.keys(STEP_UP_ACTION_ROUTES)) expect(keys, `${key} is a registered action that needs the code`).toContain(key);
    // A High-risk KYC approval moves no money but is held to the same protection: its decision route declares the header.
    expect(STEP_UP_ACTION_ROUTES["kyc:approve_high_risk"]).toEqual(["/admin/compliance/{kycId}/decision"]);
    for (const [key, routes] of Object.entries(STEP_UP_ACTION_ROUTES)) expect(routes.length, key).toBeGreaterThan(0);
  });

  it("names the routes that decide or raise any request, the super admin's own write-off and admin account creation", async () => {
    const { body } = await getOpenApiDocument();
    for (const path of [...STEP_UP_GENERIC_ROUTES, ...STEP_UP_DIRECT_ROUTES]) expect(declaresHeader(body.paths[path]?.post), path).toBe(true);
    expect(STEP_UP_GENERIC_ROUTES).toContain("/admin/approvals/{id}/approve");
    expect(declaresHeader(body.paths["/admin/commissions/batches/{id}/raise"]?.post)).toBe(true);
    expect(declaresHeader(body.paths["/admin/commissions/debts/{id}/write-off"]?.post)).toBe(true);
    // Creating an account with a password: the code is needed for an admin account.
    expect(STEP_UP_DIRECT_ROUTES).toContain("/admin/accounts");
    expect(declaresHeader(body.paths["/admin/accounts"]?.post)).toBe(true);
  });

  it("names every permanent delete (DELETE, not POST): the super admin's needs the code, and no preview does", async () => {
    const { body } = await getOpenApiDocument();
    expect(STEP_UP_DELETE_ROUTES).toHaveLength(8);
    for (const path of STEP_UP_DELETE_ROUTES) {
      expect(declaresHeader(body.paths[path]?.delete), path).toBe(true);
      expect(declaresHeader(body.paths[`${path}/deletion`]?.get), `${path}/deletion`).toBe(false);
    }
  });
});

describe("payments paid or received by hand", () => {
  it("names every raise route of the manual actions and the rail setting, and the document declares the header on each", async () => {
    const { body } = await getOpenApiDocument();
    expect(STEP_UP_ACTION_ROUTES["investment:record_manual_payment"]).toEqual(["/admin/investments/{id}/manual-payment"]);
    for (const kind of ["commission", "payout", "refund", "withdrawal"]) {
      expect(STEP_UP_ACTION_ROUTES[`${kind}:record_manual_paid`], kind).toEqual(["/admin/payments/outbound/manual-paid", "/admin/payments/outbound/{paymentId}/manual-paid"]);
      expect(STEP_UP_ACTION_ROUTES[`${kind}:record_manual_return`], kind).toEqual(["/admin/payments/outbound/{paymentId}/manual-returned"]);
    }
    for (const path of ["/admin/investments/{id}/manual-payment", "/admin/payments/outbound/manual-paid", "/admin/payments/outbound/{paymentId}/manual-paid", "/admin/payments/outbound/{paymentId}/manual-returned"]) {
      expect(declaresHeader(body.paths[path]?.post), path).toBe(true);
    }
    // The one PUT: the super admin changing the default outbound rail.
    expect(declaresHeader(body.paths["/admin/payments/settings/outbound-rail"]?.put)).toBe(true);
    // Moving a payment to the manual rail posts nothing and needs no code.
    expect(declaresHeader(body.paths["/admin/payments/outbound/{paymentId}/pay-manually"]?.post)).toBe(false);
  });
});
