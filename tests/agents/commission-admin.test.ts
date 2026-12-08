import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdminWith } from "../factories/refunds";
import { agentInvestorScenario, batchApi, checker, createAgent, earlyExit, maker, payBatch, seedTiers } from "../factories/agents";
import { sendQueued, commissionSettlement, paymentsOf } from "../factories/commissionPayments";
import { addDaysUtc, isoDay, todayUtc } from "../../src/commissions/dates";

// The administrators' side of commission: who may read and change what, the settings and the tiers (audited, and never quiet), and the reads
// that explain a commission.

const get = (admin: { headers: object }, path: string) => request(app).get(`/admin/commissions${path}`).set(admin.headers);
const put = (admin: { headers: object }, path: string, body: Record<string, unknown>) => request(app).put(`/admin/commissions${path}`).set(admin.headers).send(body);

beforeEach(async () => {
  await seedTiers();
});

describe("who may call what", () => {
  it("the payments roles read everything; a compliance admin, an investor and an agent read none of it", async () => {
    for (const role of ["finance_admin", "admin"]) {
      const a = await createAdminWith([role]);
      for (const path of ["", "/settings", "/tiers", "/assessments", "/batches", "/payments", "/debts"]) expect((await get(a, path)).status, `${role} ${path}`).toBe(200);
    }
    const sa = await createAdminWith(["super_admin"]);
    expect((await get(sa, "/tiers")).status).toBe(200);
    const compliance = await createAdminWith(["compliance_admin"]);
    for (const path of ["", "/settings", "/tiers", "/batches", "/payments", "/debts", "/assessments"]) expect((await get(compliance, path)).status, `compliance ${path}`).toBe(403);
    const agent = await createAgent();
    expect((await request(app).get("/admin/commissions/tiers").set(agent.headers)).status).toBe(403);
  });

  it("settings, tiers and write-offs: the super admin alone changes them; an admin and a finance admin read the settings and the tiers and get 403 on every change", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const agent = await createAgent();
    const change = { minimumPayment: "10.00" };
    for (const who of [finance, admin, compliance]) expect((await put(who, "/settings", change)).status).toBe(403);
    expect((await request(app).put("/admin/commissions/settings").set(agent.headers).send(change)).status).toBe(403);
    expect((await request(app).put("/admin/commissions/settings").send(change)).status).toBe(401);
    expect((await get(admin, "/settings")).body.settings.minimumPayment).toBe("0.00"); // nothing moved
    expect(await prisma.auditLog.count({ where: { action: "commission_settings_changed" } })).toBe(0);
    const sa = await createAdminWith(["super_admin"]);
    expect((await put(sa, "/settings", change)).status).toBe(200);
    expect((await get(admin, "/settings")).body.settings.minimumPayment).toBe("10.00");
    const tiers = { tiers: [{ minAmount: "100000.00", rate: "2.0" }] };
    expect((await put(admin, "/tiers", tiers)).status).toBe(403);
    expect((await put(finance, "/tiers", tiers)).status).toBe(403);
    expect((await put(sa, "/tiers", tiers)).status).toBe(200);
    expect((await request(app).post("/admin/commissions/debts/00000000-0000-4000-8000-000000000000/write-off").set(admin.headers).send({ reason: "Not collectable" })).status).toBe(403);
    expect((await request(app).post("/admin/commissions/debts/00000000-0000-4000-8000-000000000000/write-off").set(sa.headers).send({ reason: "Not collectable" })).status).toBe(404);
  });
});

describe("the settings", () => {
  it("start as the defaults, change only the keys sent, put one back with null, are validated, and every change is audited and emailed to the payments admins naming who made it", async () => {
    const admin = await createAdminWith(["super_admin"]); // only the super admin changes them
    const finance = await createAdminWith(["finance_admin"]);
    const start = (await get(admin, "/settings")).body.settings;
    expect(start).toMatchObject({ floorAmount: "250000.00", payableAfterDays: 0, clawbackPeriodMonths: 12, minimumPayment: "0.00", holdPaymentWhileLapsed: true, taxWithholdingPct: "0.00", licenceAlertDays: 30 });
    expect(start.capability).toEqual({ minInvestors: null, minClearedCapital: null, reviewMonths: null });
    expect(start.isDefault.floorAmount).toBe(true);

    const res = await put(admin, "/settings", { floorAmount: "300000.00", clawbackPeriodMonths: 6 });
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ floorAmount: "300000.00", clawbackPeriodMonths: 6, payableAfterDays: 0 });
    expect(res.body.settings.isDefault).toMatchObject({ floorAmount: false, payableAfterDays: true });
    expect(res.body.settings.updatedBy).toMatchObject({ id: admin.user.id });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "commission_settings_changed" } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ changed: ["floorAmount", "clawbackPeriodMonths"], from: { floorAmount: "250000.00", clawbackPeriodMonths: 12 }, to: { floorAmount: "300000.00", clawbackPeriodMonths: 6 } });
    expect(await prisma.notification.count({ where: { userId: finance.user.id, type: "commissions.settings_changed", channel: "email" } })).toBe(1);

    expect((await put(admin, "/settings", { floorAmount: null })).body.settings.floorAmount).toBe("250000.00");
    // A change that changes nothing leaves no trace.
    const before = await prisma.auditLog.count({ where: { action: "commission_settings_changed" } });
    await put(admin, "/settings", { clawbackPeriodMonths: 6 });
    expect(await prisma.auditLog.count({ where: { action: "commission_settings_changed" } })).toBe(before);

    expect((await put(admin, "/settings", { taxWithholdingPct: 5 })).status).toBe(422); // 0% until the tax advisors confirm
    expect((await put(admin, "/settings", { floorAmount: "-1" })).status).toBe(422);
    expect((await put(admin, "/settings", { unknown: 1 })).status).toBe(422);
    expect((await put(admin, "/settings", { capabilityReviewMonths: 0 })).status).toBe(422);
    expect((await put(admin, "/settings", { capabilityMinInvestors: 3 })).status).toBe(422); // a target needs a review period
    expect((await put(admin, "/settings", { capabilityMinInvestors: 3, capabilityReviewMonths: 12 })).status).toBe(200);
  });

  it("the clawback period in force is the one a commission is recorded with; a later change does not move it", async () => {
    const admin = await createAdminWith(["super_admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const before = await s.activate("250000.00");
    await put(admin, "/settings", { clawbackPeriodMonths: 1 });
    const after = await s.activate("250000.00");
    const c1 = await prisma.commission.findUniqueOrThrow({ where: { investmentId: before.id } });
    const c2 = await prisma.commission.findUniqueOrThrow({ where: { investmentId: after.id } });
    expect(c1.clawbackUntil.getTime() - before.startDate!.getTime()).toBeGreaterThan(360 * 86_400_000);
    expect(c2.clawbackUntil.getTime() - after.startDate!.getTime()).toBeLessThan(32 * 86_400_000);
  });
});

describe("the tiers", () => {
  it("are replaced as a whole by the super admin: unchanged ones stay, changed ones are retired and kept for the commissions recorded with them; audited and emailed", async () => {
    const sa = await createAdminWith(["super_admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    const old = await prisma.commission.findUniqueOrThrow({ where: { investmentId: inv.id } });

    const current = (await get(sa, "/tiers")).body.tiers as { minAmount: string; maxAmount: string | null; rate: string }[];
    const next = current.map((t) => (t.minAmount === "250000.00" ? { ...t, rate: "2.75" } : t));
    const res = await put(sa, "/tiers", { tiers: next.map(({ minAmount, maxAmount, rate }) => ({ minAmount, maxAmount, rate })) });
    expect(res.status).toBe(200);
    expect(res.body.tiers.find((t: { minAmount: string }) => t.minAmount === "250000.00").rate).toBe("2.75");
    expect(await prisma.commissionTier.count({ where: { active: true } })).toBe(5);
    expect(await prisma.commissionTier.count()).toBe(6); // the retired 2.5% tier is kept
    expect((await prisma.commissionTier.findUniqueOrThrow({ where: { id: old.tierId! } })).active).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: "commission_tiers_changed", actor: sa.user.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: finance.user.id, type: "commissions.tiers_changed", channel: "email" } })).toBe(1);

    // The old commission is exactly what it was; the next one uses the new rate.
    expect((await prisma.commission.findUniqueOrThrow({ where: { id: old.id } })).rate.toFixed(2)).toBe("2.50");
    const s2 = await agentInvestorScenario(agent);
    const fresh = await s2.activate("250000.00");
    expect((await prisma.commission.findUniqueOrThrow({ where: { investmentId: fresh.id } })).rate.toFixed(2)).toBe("2.75");

    // Sending the same set again changes nothing.
    const again = await put(sa, "/tiers", { tiers: res.body.tiers.map(({ minAmount, maxAmount, rate }: Record<string, string>) => ({ minAmount, maxAmount, rate })) });
    expect(again.status).toBe(200);
    expect(await prisma.commissionTier.count()).toBe(6);
  });

  it("are validated: at least one, no two starting at the same amount, an upper amount above the start, a rate above 0", async () => {
    const sa = await createAdminWith(["super_admin"]);
    expect((await put(sa, "/tiers", { tiers: [] })).status).toBe(422);
    expect((await put(sa, "/tiers", { tiers: [{ minAmount: "1", rate: "2" }, { minAmount: "1.00", rate: "3" }] })).status).toBe(422);
    expect((await put(sa, "/tiers", { tiers: [{ minAmount: "100", maxAmount: "50", rate: "2" }] })).status).toBe(422);
    expect((await put(sa, "/tiers", { tiers: [{ minAmount: "100", rate: "0" }] })).status).toBe(422);
    expect((await put(sa, "/tiers", { tiers: [{ minAmount: "100", rate: "101" }] })).status).toBe(422);
    expect(await prisma.commissionTier.count({ where: { active: true } })).toBe(5);
  });
});

describe("the reads", () => {
  it("one commission is explained: its assessment, history and, when it was taken back after being paid, its debt", async () => {
    const admin = await createAdminWith(["admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    await payBatch(await maker(), await checker());
    await sendQueued();
    const [p] = await paymentsOf(agent.agent.id);
    await commissionSettlement(p.id, "payout.transfer.paid");
    await earlyExit(inv.id);
    const c = await prisma.commission.findUniqueOrThrow({ where: { investmentId: inv.id } });

    const detail = await get(admin, `/${c.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.commission).toMatchObject({ status: "clawed_back", rate: "2.50", amount: "6250.00", baseAmount: "250000.00", agent: { code: agent.agent.agentCode } });
    expect(detail.body.assessment).toMatchObject({ outcome: "commission", runningTotalBefore: "0.00", runningTotalAfter: "250000.00", floorAmount: "250000.00" });
    expect(detail.body.assessment.rules.tier).toMatchObject({ minAmount: "250000.00", rate: "2.50" });
    expect(detail.body.events.map((e: { type: string }) => e.type)).toEqual(["accrued", "batched", "approved", "paid", "clawed_back", "debt_opened"]);
    expect(detail.body.debt).toMatchObject({ amount: "6250.00", status: "open" });

    const list = await get(admin, `?agentId=${agent.agent.id}&status=clawed_back`);
    expect(list.body.total).toBe(1);
    expect((await get(admin, `/assessments?investmentId=${inv.id}`)).body.assessments).toHaveLength(1);
    const debts = await get(admin, `/debts?agentId=${agent.agent.id}&status=open`);
    expect(debts.body.debts[0]).toMatchObject({ outstanding: "6250.00", agent: { code: agent.agent.agentCode } });
    expect((await get(admin, "/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await get(admin, "/not-a-uuid")).status).toBe(422);
  });

  it("dueNow=true lists the accrued commissions payable on or before today (UTC): one payable today is in, one payable tomorrow is not", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const dueToday = await s.activate("250000.00");
    const dueTomorrow = await s.activate("250000.00");
    const today = todayUtc();
    await prisma.$executeRaw`ALTER TABLE commissions DISABLE TRIGGER commissions_frozen_trg`;
    await prisma.$executeRaw`UPDATE commissions SET payable_from = ${today}::date WHERE investment_id = ${dueToday.id}::uuid`;
    await prisma.$executeRaw`UPDATE commissions SET payable_from = ${addDaysUtc(today, 1)}::date WHERE investment_id = ${dueTomorrow.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE commissions ENABLE TRIGGER commissions_frozen_trg`;

    const due = await get(admin, "?dueNow=true");
    expect(due.status).toBe(200);
    expect(due.body.total).toBe(1);
    expect(due.body.commissions[0]).toMatchObject({ investment: { id: dueToday.id }, status: "accrued", payableFrom: isoDay(today) });
    expect((await get(admin, "?dueNow=true&status=accrued")).body.total).toBe(1);
    expect((await get(admin, "?dueNow=false")).body.total).toBe(2); // false is no filter
    expect((await get(admin, "?dueNow=")).body.total).toBe(2);
    expect((await get(admin, `?dueNow=true&agentId=${agent.agent.id}`)).body.total).toBe(1);

    // Never due now in another status: asking for both is refused, not answered with an empty list.
    const clash = await get(admin, "?dueNow=true&status=paid");
    expect(clash.status).toBe(422);
    expect((await get(admin, "?dueNow=yes")).status).toBe(422);

    // Raised in a batch: under decision, no longer due now.
    const m = await maker();
    const built = await batchApi.build(m);
    expect((await batchApi.raise(m, built.body.batchId)).status).toBe(201);
    expect((await get(admin, "?dueNow=true")).body.total).toBe(0);
  });

  it("a batch shows its payments, the destination masked, and its approval names no account", async () => {
    const admin = await createAdminWith(["admin"]);
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const m = await maker();
    const built = await batchApi.build(m);
    const batch = await get(admin, `/batches/${built.body.batchId}`);
    expect(batch.body.batch).toMatchObject({ status: "draft", payments: 1, commissionTotal: "6250.00", netTotal: "6250.00" });
    expect(batch.body.payments[0].destination).toMatchObject({ holder: "Test Agent", bankName: "West Bank", accountReference: "••••5432" });
    expect(JSON.stringify(batch.body)).not.toContain("GB82WEST12345698765432");

    const raised = await batchApi.raise(m, built.body.batchId);
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequest.id}`).set((await checker()).headers);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).not.toContain("GB82WEST12345698765432");
    expect(detail.body.approvalRequest.subject).toMatchObject({ internalRef: expect.stringMatching(/^CB-/), amount: "6250.00", currency: "USD" });
    expect(detail.body.description).toMatchObject({ payments: 1, payableTotal: "6250.00" });
  });
});
