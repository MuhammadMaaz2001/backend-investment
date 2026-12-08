import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { investorHoldText } from "../../src/lib/investorHoldReason";
import { agentApi, agentInvestorScenario, batchApi, checker, createAgent, maker, payBatch, seedTiers } from "../factories/agents";
import { commissionSettlement, paymentAdminApi, paymentsOf, sendQueued } from "../factories/commissionPayments";

// The agent's own commission payments (GET /agent/payments, /agent/payments/:id): what each paid, the commissions it covered, and - when an
// administrator held it - the plain reason picked for the agent from the fixed list. Never the note, who held it, a system hold's kind, a bank
// detail or a transfer id. Another agent's payment is a 404, the same as one that does not exist.

beforeEach(async () => {
  await seedTiers();
});

async function agentWith(principals: string[], fullName?: string) {
  const agent = await createAgent();
  const s = await agentInvestorScenario(agent, fullName ? { fullName } : {});
  const investments = [];
  for (const p of principals) investments.push(await s.activate(p));
  return { agent, s, investments };
}

const PAYMENT_KEYS = ["batchReference", "commissionAmount", "commissions", "createdAt", "grossAmount", "holdMessage", "id", "netAmount", "offsetAmount", "paidDate", "status", "taxWithheld"];

describe("the agent's payments", () => {
  it("lists a paid payment with its batch, paid date, amounts and the commissions it covered (id, investment, investor name), and nothing else", async () => {
    const { agent, investments } = await agentWith(["250000.00", "250000.00"], "Paula Payee");
    const batchId = await payBatch(await maker(), await checker());
    await sendQueued();
    const [payment] = await paymentsOf(agent.agent.id);
    expect((await commissionSettlement(payment.id, "payout.transfer.paid")).status).toBe(200);

    const list = await agentApi(agent).get("/payments");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ page: 1, pageSize: 20, total: 1 });
    const own = list.body.payments[0];
    expect(Object.keys(own).sort()).toEqual(PAYMENT_KEYS);
    const batch = await prisma.commissionBatch.findUniqueOrThrow({ where: { id: batchId } });
    const commissions = await prisma.commission.findMany({ where: { paymentId: payment.id }, include: { investment: true }, orderBy: { id: "asc" } });
    expect(own).toMatchObject({
      id: payment.id,
      batchReference: batch.reference,
      status: "paid",
      paidDate: new Date().toISOString().slice(0, 10),
      commissionAmount: "13750.00",
      offsetAmount: "0.00",
      grossAmount: "13750.00",
      taxWithheld: "0.00",
      netAmount: "13750.00",
      holdMessage: null,
    });
    expect(own.commissions).toEqual(commissions.map((c) => ({ id: c.id, investmentRef: c.investment.internalRef, investorName: "Paula Payee" })));
    expect(investments).toHaveLength(2);

    const detail = await agentApi(agent).get(`/payments/${payment.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.payment).toEqual(own);
  });

  it("another agent's payment is a 404, exactly like an id that does not exist; the list never shows it", async () => {
    const mine = await agentWith(["250000.00"]);
    const theirs = await agentWith(["250000.00"]);
    await batchApi.build(await maker());
    const [theirPayment] = await paymentsOf(theirs.agent.agent.id);

    const foreign = await agentApi(mine.agent).get(`/payments/${theirPayment.id}`);
    const missing = await agentApi(mine.agent).get("/payments/00000000-0000-4000-8000-000000000000");
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    const listed = (await agentApi(mine.agent).get("/payments")).body.payments as { id: string }[];
    expect(listed.map((p) => p.id)).not.toContain(theirPayment.id);
    expect(listed).toHaveLength(1);
  });

  it("an administrator's hold shows the agent the plain reason picked for them, never the note; released, the reason is gone", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const m = await maker();
    await batchApi.build(m);
    const [p] = await paymentsOf(agent.agent.id);
    const note = "Internal: waiting on the licence renewal paperwork from the agent";
    expect((await paymentAdminApi.hold(m, p.id, note, "documents_needed")).status).toBe(200);

    const held = (await agentApi(agent).get(`/payments/${p.id}`)).body.payment;
    expect(held).toMatchObject({ status: "held", holdMessage: investorHoldText("documents_needed") });
    const text = JSON.stringify((await agentApi(agent).get("/payments")).body);
    expect(text).not.toContain(note);
    expect(text).not.toMatch(/"(heldReason|heldNote|heldBy|admin_hold|paymentTransactionId|destination)"/);

    // The admin sees what the agent was told.
    const adminView = (await paymentAdminApi.get(m, p.id)).body.payment;
    expect(adminView).toMatchObject({ heldReason: "admin_hold", heldNote: note, agentReason: "documents_needed", agentMessage: investorHoldText("documents_needed") });

    expect((await paymentAdminApi.release(m, p.id)).status).toBe(200);
    expect(await prisma.commissionPayment.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "scheduled", heldAgentReason: null });
    expect((await agentApi(agent).get(`/payments/${p.id}`)).body.payment).toMatchObject({ status: "scheduled", holdMessage: null });
  });

  it("an administrator must pick the agent's reason from the fixed list to hold a payment", async () => {
    const { agent } = await agentWith(["250000.00"]);
    const m = await maker();
    await batchApi.build(m);
    const [p] = await paymentsOf(agent.agent.id);
    const { default: request } = await import("supertest");
    const { app } = await import("../../src/app");
    const hold = (body: Record<string, unknown>) => request(app).post(`/admin/commissions/payments/${p.id}/hold`).set(m.headers).send(body);
    expect((await hold({ note: "No reason for the agent given" })).status).toBe(422);
    expect((await hold({ note: "A reason not on the list", agentReason: "because" })).status).toBe(422);
    expect((await prisma.commissionPayment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("scheduled");
  });

  it("a hold the system places shows as held with no reason (it clears by itself)", async () => {
    const { agent } = await agentWith(["250000.00"]);
    await prisma.agentBankAccount.deleteMany({ where: { agentId: agent.agent.id } });
    await batchApi.build(await maker());
    const [p] = await paymentsOf(agent.agent.id);
    expect(p).toMatchObject({ status: "held", heldReason: "no_bank_account", heldAgentReason: null });
    expect((await agentApi(agent).get(`/payments/${p.id}`)).body.payment).toMatchObject({ status: "held", holdMessage: null });
  });

  it("the database refuses an agent's reason on a payment that is not held by a person", async () => {
    const { agent } = await agentWith(["250000.00"]);
    await batchApi.build(await maker());
    const [p] = await paymentsOf(agent.agent.id);
    await expect(prisma.commissionPayment.update({ where: { id: p.id }, data: { heldAgentReason: "other" } })).rejects.toThrow(/commission_payments_agent_reason_chk/);
    await expect(prisma.commissionPayment.update({ where: { id: p.id }, data: { status: "held", heldReason: "no_bank_account", heldAgentReason: "other" } })).rejects.toThrow(/commission_payments_agent_reason_chk/);
  });

  it("filters by status and pages like the other agent lists; a cancelled leftover is never listed", async () => {
    const { agent } = await agentWith(["250000.00"]);
    await batchApi.build(await maker());
    const [p] = await paymentsOf(agent.agent.id);
    // What a merge leaves behind: a cancelled payment in an earlier, withdrawn batch.
    const now = new Date();
    const old = await prisma.commissionBatch.create({ data: { reference: `CB-TEST-${now.getTime()}`, status: "withdrawn", asOfDate: new Date(now.toISOString().slice(0, 10)), minimumPayment: "0", createdAt: now, updatedAt: now } });
    const leftover = await prisma.commissionPayment.create({
      data: { batchId: old.id, agentId: agent.agent.id, status: "cancelled", commissionAmount: "0", grossAmount: "0", netAmount: "0", createdAt: now, updatedAt: now },
    });

    const api = agentApi(agent);
    expect((await api.get("/payments?status=scheduled")).body.total).toBe(1);
    expect((await api.get("/payments?status=paid")).body.total).toBe(0);
    expect((await api.get("/payments?status=cancelled")).status).toBe(422);
    expect((await api.get("/payments?pageSize=101")).status).toBe(422);
    expect((await api.get("/payments?page=2&pageSize=1")).body).toMatchObject({ page: 2, pageSize: 1, total: 1, payments: [] });
    expect((await api.get("/payments")).body.payments.map((x: { id: string }) => x.id)).toEqual([p.id]);
    expect((await api.get(`/payments/${leftover.id}`)).status).toBe(404);
  });
});
