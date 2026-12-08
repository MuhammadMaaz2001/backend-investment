import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { env } from "../../src/config/env";
import { assertWithinDirectDailyCap, authoriseDirectAction } from "../../src/approvals/directAction";
import { lockedForSeconds } from "../../src/security/lockout";
import { countTestExecutions, registerTestApprovalAction } from "../helpers/approvalActions";
import { bareAuthHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { freshTotp } from "../helpers/mfa";
import { createAdmin } from "../factories/users";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove } from "../factories/refunds";

// Batch B, item 5: the super admin acting alone on an action that moves money needs a fresh authenticator code in the
// X-Step-Up-Code header (checked once, like every code), and every such action alerts SECURITY_ALERT_EMAILS.

const ALERT_SUBJECT = "Security alert";
const alerts = () => sentEmails.filter((m) => m.subject.includes(ALERT_SUBJECT));

async function superAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  // Deliberately NO automatic step-up code: these tests supply their own, or none.
  return { user, headers: bareAuthHeaderFor(user.id, { roles: ["super_admin"] }) };
}

function raiseGeneric(headers: object, entityType: string, action: string, entityId: string, extra: Record<string, unknown> = {}) {
  return request(app)
    .post("/admin/approvals")
    .set(headers)
    .send({ entityType, action, entityId, requestedAmount: "1000.00", ...extra });
}

describe("the super admin raising a money action directly", () => {
  it("without a code: 403 STEP_UP_REQUIRED, and nothing was written, executed or alerted", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    const entityId = randomUUID();
    const res = await raiseGeneric(sup.headers, entityType, action, entityId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(res.body.error.message).toMatch(/authenticator/);
    expect(await countTestExecutions(entityId)).toBe(0);
    expect(await prisma.approvalRequest.count({ where: { entityId } })).toBe(0);
    expect(alerts()).toHaveLength(0);
  });

  it("with a wrong code: 403 STEP_UP_INVALID; a malformed one too", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    for (const code of ["000000", "12345", "abcdef"]) {
      const res = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": code }, entityType, action, randomUUID());
      expect({ code, status: res.status, error: res.body.error.code }).toEqual({ code, status: 403, error: "STEP_UP_INVALID" });
    }
    expect(alerts()).toHaveLength(0);
  });

  it("with a fresh code: done at once, and a code works once", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    const entityId = randomUUID();
    const code = await freshTotp(sup.user.id);
    const res = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": code }, entityType, action, entityId);
    expect(res.status).toBe(201);
    expect(res.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(await countTestExecutions(entityId)).toBe(1);

    // The same code again, inside its 30 seconds, for a different action: refused as already used.
    const again = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": code }, entityType, action, randomUUID());
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe("STEP_UP_INVALID");
    expect(again.body.error.message).toMatch(/already been used/);
  });

  it("a step-up code that was spent signing in cannot be reused for a money action", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    const code = await freshTotp(sup.user.id);
    const { useTotpStep } = await import("../../src/security/mfaChallenge");
    const { currentTotpStep } = await import("../../src/lib/totp");
    await useTotpStep(sup.user.id, currentTotpStep());
    const res = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": code }, entityType, action, randomUUID());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("STEP_UP_INVALID");
  });

  it("wrong codes count toward the account lockout", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    let last = 0;
    for (let i = 0; i < 10; i++) last = (await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": "000000" }, entityType, action, randomUUID())).status;
    expect(await lockedForSeconds(sup.user.id)).toBeGreaterThan(0);
    expect(last).toBe(429);
    const locked = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }, entityType, action, randomUUID());
    expect(locked.status).toBe(429);
  });

  it("alerts SECURITY_ALERT_EMAILS once, after commit: action, amount, reference, time, address - and only then", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true });
    const entityId = randomUUID();
    const res = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }, entityType, action, entityId);
    expect(res.status).toBe(201);
    const sent = alerts();
    expect(sent).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
    expect(sent.map((m) => m.to).sort()).toEqual([...env.SECURITY_ALERT_EMAILS].sort());
    const body = sent[0].body;
    expect(body).toContain("Amount: 1000.00");
    expect(body).toContain(`Reference: ${entityType} ${entityId}`);
    expect(body).toMatch(/Time: \d{4}-\d\d-\d\dT/);
    expect(body).toMatch(/From address: \S+/);
    expect(body).toContain(sup.user.email);
    // A refused one alerts nobody.
    const before = alerts().length;
    await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": "000000" }, entityType, action, randomUUID());
    expect(alerts()).toHaveLength(before);
  });

  it("a raise that fails inside execute() rolls back and sends no alert", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: true, throwOnExecute: true });
    const res = await raiseGeneric({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }, entityType, action, randomUUID());
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(alerts()).toHaveLength(0);
  });
});

describe("the super admin approving someone else's request alone", () => {
  it("needs the code too; rejecting does not", async () => {
    const sup = await superAdmin();
    const maker = await createAdminWith(["admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["admin"], movesMoney: true });
    const entityId = randomUUID();
    const raised = await request(app).post("/admin/approvals").set(maker.headers).send({ entityType, action, entityId, requestedAmount: "250.00" });
    expect(raised.status).toBe(201);
    const id = raised.body.approvalRequest.id;

    const bare = await request(app).post(`/admin/approvals/${id}/approve`).set(sup.headers).send({});
    expect(bare.status).toBe(403);
    expect(bare.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe("pending");
    expect(await countTestExecutions(entityId)).toBe(0);

    const ok = await request(app).post(`/admin/approvals/${id}/approve`).set({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }).send({});
    expect(ok.status).toBe(200);
    expect(await countTestExecutions(entityId)).toBe(1);
    expect(alerts()).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
    expect(alerts()[0].body).toContain("Amount: 250.00");

    const second = await request(app).post("/admin/approvals").set(maker.headers).send({ entityType, action, entityId: randomUUID() });
    const reject = await request(app).post(`/admin/approvals/${second.body.approvalRequest.id}/reject`).set(sup.headers).send({ remarks: "Not this one" });
    expect(reject.status).toBe(200);
  });

  it("nothing changes for the other roles: no code, no alert", async () => {
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["admin"], approverRoles: ["admin"], movesMoney: true });
    const raised = await request(app).post("/admin/approvals").set(maker.headers).send({ entityType, action, entityId: randomUUID() });
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/approve`).set(checker.headers).send({})).status).toBe(200);
    expect(alerts()).toHaveLength(0);
  });
});

describe("an action that does not move money", () => {
  it("is taken directly with no code and no alert", async () => {
    const sup = await superAdmin();
    const { entityType, action } = registerTestApprovalAction({ raiserRoles: ["super_admin"], approverRoles: ["admin"], movesMoney: false });
    const res = await raiseGeneric(sup.headers, entityType, action, randomUUID());
    expect(res.status).toBe(201);
    expect(alerts()).toHaveLength(0);
  });

  it("registration refuses an action that does not say", async () => {
    const { registerApprovalAction } = await import("../../src/approvals/registry");
    expect(() =>
      registerApprovalAction({
        entityType: "ledger_adjustment",
        action: `undeclared_${randomUUID()}`,
        raiserRoles: ["admin"],
        approverRoles: ["admin"],
        resolveSubjects: async () => new Map(),
        execute: async () => undefined,
      } as never),
    ).toThrow(/movesMoney/);
  });
});

describe("a real refund", () => {
  it("raised directly by the super admin needs the code, and its alert carries no bank number", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const sup = await superAdmin();
    const body = investmentRefundBody(funded.investment.id);
    const bare = await request(app).post("/admin/refunds").set(sup.headers).send(body);
    expect(bare.status).toBe(403);
    expect(bare.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await prisma.refund.count()).toBe(0);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");

    const ok = await request(app).post("/admin/refunds").set({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }).send(body);
    expect(ok.status).toBe(201);
    const [alert] = alerts();
    expect(alert.body).toContain("refund");
    expect(alert.body).toContain("50000.00 USD");
    expect(alert.body).toContain(funded.investment.internalRef);
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: funded.investment.investorId } });
    const details = JSON.stringify(account.bankDetails);
    for (const secret of [account.bankDetails && (account.bankDetails as Record<string, string>).iban, (account.bankDetails as Record<string, string>)?.accountNumber, details].filter(Boolean) as string[]) {
      expect(alert.body).not.toContain(secret);
    }
    expect(alert.body).not.toMatch(/iban|account number|sort code/i);
  });

  it("raised by finance and approved by the super admin: the approve step needs the code", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const sup = await superAdmin();
    const raised = await request(app).post("/admin/refunds").set(finance.headers).send(investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);
    const requestId = raised.body.approvalRequestId;
    const bare = await request(app).post(`/admin/approvals/${requestId}/approve`).set(sup.headers).send({});
    expect(bare.body.error?.code).toBe("STEP_UP_REQUIRED");
    const ok = await request(app).post(`/admin/approvals/${requestId}/approve`).set({ ...sup.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) }).send({});
    expect(ok.status).toBe(200);
    expect(alerts()).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
  });

  it("an ordinary admin approving needs nothing (raiseAndApprove from the existing factory)", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    await raiseAndApprove(finance, admin, investmentRefundBody(funded.investment.id));
    expect(alerts()).toHaveLength(0);
  });
});

describe("outside an HTTP request, and the daily ceiling", () => {
  it("code that is not serving a request (a job, a script) has nobody to ask and is not asked", async () => {
    const sup = await superAdmin();
    expect(await authoriseDirectAction(sup.user.id, new Prisma.Decimal("5.00"))).toBeNull();
  });

  it("the ceiling is OFF by default and enforced when given: today's direct approvals plus this one", async () => {
    const sup = await superAdmin();
    const amount = (v: string) => new Prisma.Decimal(v);
    // Off: any amount passes.
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("999999999.00"))).resolves.toBeUndefined();
    // On, with nothing moved yet today.
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("100.00"), "100.00")).resolves.toBeUndefined();
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("100.01"), "100.00")).rejects.toMatchObject({ statusCode: 403 });
    // After 60 was approved directly today, 50 no longer fits under 100 but 40 does.
    await prisma.approvalRequest.create({
      data: { entityType: "ledger_adjustment", entityId: randomUUID(), action: "x", maker: sup.user.id, checker: sup.user.id, status: "approved", requestedAmount: "60.00", requiredApprovals: 1, approverRoles: [], directBySuperAdmin: true, executedAt: new Date(), decidedAt: new Date(), createdAt: new Date() },
    });
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("50.00"), "100.00")).rejects.toMatchObject({ statusCode: 403 });
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("40.00"), "100.00")).resolves.toBeUndefined();
    // A request with no amount is not counted.
    await expect(assertWithinDirectDailyCap(sup.user.id, null, "1.00")).resolves.toBeUndefined();
  });
});
