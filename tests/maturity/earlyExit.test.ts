import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { checkReturnBalances } from "../../src/returns/reads";
import { finishEarlyExitSettlements } from "../../src/maturity/earlyExit";
import { runMaturityPass } from "../../src/maturity/job";
import { expectLedgerConsistent } from "../helpers/ledger";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { createUser } from "../factories/users";
import { createActiveFor, distributionsOf, publishAndAccrue, publishPeriod, Q1, Q2, Q3 } from "../factories/returns";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { followLink, listSize } from "../factories/dashboard";
import { RATES, approvedWithdrawal, investorBalance, payFinalPayout, platformBalance, sendQueued, withdrawalSettlement } from "../factories/maturity";
import { getPortfolio } from "../../src/portfolio/service";
import { generateMaturityStatement } from "../../src/statements/maturity";
import { getObjectBytes } from "../../src/lib/s3";
import { extractPdfText } from "../helpers/pdfText";

// Early exit (Clause 12): the investor's written request, the company's decision, the deductions and the second admin, the exit taking
// effect, and the settlement completed once the last profit period is in.

const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);
const DAY = 24 * 60 * 60 * 1000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const today = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");

const askApi = (userId: string, investmentId: string, message = "Please let me exit early; my circumstances have changed.") => request(app).post(`/investments/${investmentId}/early-exit`).set(authHeaderFor(userId)).send({ message });
const ownApi = (userId: string, investmentId: string) => request(app).get(`/investments/${investmentId}/early-exit`).set(authHeaderFor(userId));
const cancelApi = (userId: string, investmentId: string) => request(app).post(`/investments/${investmentId}/early-exit/cancel`).set(authHeaderFor(userId)).send({});
const decideApi = (admin: TestAdmin, id: string, body: Record<string, unknown>) => request(app).post(`/admin/early-exits/${id}/decision`).set(admin.headers).send(body);
const raiseApi = (admin: TestAdmin, id: string, body: Record<string, unknown> = { deductions: [] }) => request(app).post(`/admin/early-exits/${id}/settlement`).set(admin.headers).send(body);
const getApi = (admin: TestAdmin, id: string) => request(app).get(`/admin/early-exits/${id}`).set(admin.headers);
const listApi = (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/early-exits").query(query).set(admin.headers);

const DEDUCTIONS = [
  { category: "administrative_costs", amount: "500.00", note: "Handling the redemption" },
  { category: "liquidity_discount", amount: "1000.00", note: "Selling inventory early" },
];

/** A real activated investment dated 1 Jan 2026 to 1 Jan 2029, accrued through Q3 2026 at the scenario's rate, with another running investment in its package. */
async function running(options: { scenario?: keyof typeof RATES; weights?: string[] } = {}) {
  const base = await createRealActivatedInvestment({ weights: options.weights ?? ["0.6", "0.4"], principal: "100000.00" });
  const investment = await prisma.investment.update({ where: { id: base.investment.id }, data: { startDate: new Date("2026-01-01T00:00:00Z"), maturityDate: new Date("2029-01-01T00:00:00Z"), lockInEnd: new Date("2029-01-01T00:00:00Z") } });
  await createActiveFor(base.pkg.id, { start: "2026-01-01", maturity: "2030-01-01" }); // keeps later periods raisable
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const decider = await createAdminWith(["admin"]);
  const rate = RATES[options.scenario ?? "none"];
  for (const window of [Q1, Q2, Q3]) await publishAndAccrue(maker, checker, base.pkg.id, window, rate);
  return { ...base, investment, maker, checker, decider, rate };
}
type Running = Awaited<ReturnType<typeof running>>;

/** The last profit period an exit today waits for: 1 Oct to yesterday. */
async function publishStub(r: Running, rate = r.rate) {
  const window = { periodStart: "2026-10-01", periodEnd: isoDay(new Date(today().getTime() - DAY)) };
  return publishAndAccrue(r.maker, r.checker, r.pkg.id, window, rate);
}

async function approvedExit(r: Running) {
  const asked = await askApi(r.user.id, r.investment.id);
  expect(asked.status).toBe(201);
  const id = asked.body.request.id as string;
  expect((await decideApi(r.decider, id, { decision: "approve" })).status).toBe(200);
  return id;
}

/** Deductions raised by the finance admin and approved by the admin: the exit is in effect. */
async function inEffect(r: Running, body: Record<string, unknown> = { deductions: DEDUCTIONS }) {
  const id = await approvedExit(r);
  const raised = await raiseApi(r.maker, id, body);
  if (raised.status !== 201) throw new Error(`raising failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(r.checker, raised.body.approvalRequestId);
  if (approved.status !== 200) throw new Error(`approving failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  return { id, approvalRequestId: raised.body.approvalRequestId as string, settlementId: raised.body.request.settlement.id as string };
}

async function books() {
  await expectLedgerConsistent();
  expect(await checkReturnBalances()).toMatchObject({ consistent: true });
  expect(await computeAum()).toMatchObject({ reconciled: true, difference: "0.00" });
}

describe("the investor's request", () => {
  it("is allowed only while the investment is running; it records their words, tells every admin and super admin, and audits ids only", async () => {
    const r = await running();
    const superAdmin = await createAdminWith(["super_admin"]);
    await prisma.notification.deleteMany({});
    const expected = (await prisma.userRole.findMany({ where: { roleKey: { in: ["admin", "super_admin"] } }, select: { userId: true } })).map((x) => x.userId);
    expect(expected).toContain(superAdmin.user.id);

    const words = "private-words-about-my-situation-24680";
    const res = await askApi(r.user.id, r.investment.id, words);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ alreadyOpen: false, request: { status: "requested", message: words, decisionNote: null, conditions: null } });
    const rows = await prisma.notification.findMany({ where: { type: "early_exit.requested" } });
    expect(rows.map((x) => [x.userId, x.channel]).sort()).toEqual(expected.flatMap((id) => [[id, "email"], [id, "in_app"]]).sort());
    expect(rows.every((x) => JSON.stringify(x.payload) === JSON.stringify({ investmentId: r.investment.id }))).toBe(true);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "early_exit_requested", entityId: res.body.request.id } });
    expect(String(audit.details)).not.toContain(words);
    expect(JSON.stringify(rows)).not.toContain(words);

    // A matured investment, a draft and another investor's investment have nothing to exit.
    const matured = await running();
    await prisma.investment.update({ where: { id: matured.investment.id }, data: { status: "matured" } });
    expect((await askApi(matured.user.id, matured.investment.id)).status).toBe(409);
    const stranger = await createUser();
    expect((await askApi(stranger.user.id, r.investment.id)).status).toBe(404);
    expect((await ownApi(stranger.user.id, r.investment.id)).status).toBe(404);
    expect((await request(app).post(`/investments/${r.investment.id}/early-exit`).set(authHeaderFor(r.user.id)).send({ message: "   " })).status).toBe(422);
    expect((await request(app).post(`/investments/${r.investment.id}/early-exit`).set(authHeaderFor(r.user.id)).send({ message: "x".repeat(5001) })).status).toBe(422);
    expect((await request(app).post(`/investments/${r.investment.id}/early-exit`).set(authHeaderFor(r.user.id)).send({ message: "ok", surprise: 1 })).status).toBe(422);
    expect((await request(app).post(`/investments/${r.investment.id}/early-exit`).send({ message: "x" })).status).toBe(401);
  });

  it("a repeat returns the open request; two at once make one; it can be withdrawn before approval and asked again", async () => {
    const r = await running();
    const [a, b] = await Promise.all([askApi(r.user.id, r.investment.id), askApi(r.user.id, r.investment.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.request.id).toBe(b.body.request.id);
    expect(await prisma.earlyExitRequest.count()).toBe(1);
    const cancelled = await cancelApi(r.user.id, r.investment.id);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.request.status).toBe("cancelled");
    expect((await cancelApi(r.user.id, r.investment.id)).status).toBe(409);
    const again = await askApi(r.user.id, r.investment.id);
    expect(again.status).toBe(201);
    expect(again.body.request.id).not.toBe(a.body.request.id);
    expect((await ownApi(r.user.id, r.investment.id)).body.request.id).toBe(again.body.request.id);
  });
});

describe("the company's decision", () => {
  it("is for admin and super admin; reject, defer and condition need a note the investor can read; the investor is told (bell and email)", async () => {
    const r = await running();
    const asked = await askApi(r.user.id, r.investment.id);
    const id = asked.body.request.id as string;
    expect((await decideApi(r.maker, id, { decision: "approve" })).status).toBe(403);
    expect((await decideApi(await createAdminWith(["compliance_admin"]), id, { decision: "approve" })).status).toBe(403);
    expect((await request(app).post(`/admin/early-exits/${id}/decision`).set(authHeaderFor(r.user.id)).send({ decision: "approve" })).status).toBe(403);
    expect((await decideApi(r.decider, id, { decision: "reject" })).status).toBe(422);
    expect((await decideApi(r.decider, id, { decision: "defer" })).status).toBe(422);
    expect((await decideApi(r.decider, id, { decision: "condition", noteToInvestor: "Subject to a notice period" })).status).toBe(422);
    expect((await decideApi(r.decider, id, { decision: "maybe" })).status).toBe(422);
    expect((await decideApi(r.decider, "00000000-0000-4000-8000-000000000000", { decision: "approve" })).status).toBe(404);
    expect(await prisma.earlyExitRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "requested", decidedAt: null });

    await prisma.notification.deleteMany({});
    const note = "We cannot release capital before the quarter closes.";
    const deferred = await decideApi(r.decider, id, { decision: "defer", noteToInvestor: note, deferredUntil: "2027-01-15" });
    expect(deferred.status).toBe(200);
    expect(deferred.body.request).toMatchObject({ status: "deferred", decisionNote: note, deferredUntil: "2027-01-15", decidedBy: { id: r.decider.user.id } });
    const own = (await ownApi(r.user.id, r.investment.id)).body.request;
    expect(own).toMatchObject({ status: "deferred", decisionNote: note, deferredUntil: "2027-01-15" });
    expect(JSON.stringify(own)).not.toMatch(/decidedBy|email|admin/i);
    const told = await prisma.notification.findMany({ where: { type: "investor.early_exit_decided" }, orderBy: { channel: "asc" } });
    expect(told.map((x) => [x.userId, x.channel])).toEqual([[r.user.id, "email"], [r.user.id, "in_app"]]);
    expect(JSON.stringify(told[0].payload)).toBe(JSON.stringify({ investmentId: r.investment.id }));
    expect(sentEmailsAbout(r.user.email)).toBe(false);
    const audit = await prisma.auditLog.findMany({ where: { action: "early_exit_decided", entityId: id } });
    expect(JSON.stringify(audit)).not.toContain(note);

    const conditioned = await decideApi(r.decider, id, { decision: "condition", noteToInvestor: "We could agree if you give notice.", conditions: "Ninety days' written notice" });
    expect(conditioned.body.request).toMatchObject({ status: "conditions_attached", conditions: "Ninety days' written notice" });
    // The investor can still withdraw their request before approval.
    expect((await cancelApi(r.user.id, r.investment.id)).body.request.status).toBe("cancelled");
    expect((await decideApi(r.decider, id, { decision: "approve" })).status).toBe(409);
  });

  it("can be changed from deferred to approved; approval is refused for an investment that is no longer running; a rejection is final", async () => {
    const r = await running();
    const id = (await askApi(r.user.id, r.investment.id)).body.request.id as string;
    await decideApi(r.decider, id, { decision: "defer", noteToInvestor: "Not this quarter" });
    expect((await decideApi(r.decider, id, { decision: "approve" })).body.request.status).toBe("approved");
    expect((await cancelApi(r.user.id, r.investment.id)).status).toBe(409);

    const r2 = await running();
    const id2 = (await askApi(r2.user.id, r2.investment.id)).body.request.id as string;
    await prisma.investment.update({ where: { id: r2.investment.id }, data: { maturityDate: today() } });
    const refused = await decideApi(r2.decider, id2, { decision: "approve" });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("This investment is no longer running, so an early exit cannot be approved. It is settled at maturity.");
    expect((await decideApi(r2.decider, id2, { decision: "reject", noteToInvestor: "It matures tomorrow anyway" })).status).toBe(200);
    expect((await decideApi(r2.decider, id2, { decision: "approve" })).status).toBe(409);
  });

  it("the list and the dashboard count the requests awaiting a decision", async () => {
    const r = await running();
    const second = await running();
    await askApi(r.user.id, r.investment.id);
    const id2 = (await askApi(second.user.id, second.investment.id)).body.request.id as string;
    await decideApi(second.decider, id2, { decision: "reject", noteToInvestor: "Not possible now" });
    const finance = await createAdminWith(["finance_admin"]);
    const board = (await request(app).get("/admin/dashboard").set(finance.headers)).body;
    const item = board.workQueue.find((i: { key: string }) => i.key === "early_exits_awaiting_decision");
    expect(item.count).toBe(1);
    expect(listSize((await followLink(finance, item.link)).body)).toBe(1);
    expect((await listApi(finance, { status: "all" })).body.total).toBe(2);
    expect((await listApi(finance, { status: "rejected" })).body.total).toBe(1);
    expect((await listApi(await createAdminWith(["compliance_admin"]))).status).toBe(403);
    expect((await getApi(finance, id2)).body.request).toMatchObject({ status: "rejected", investment: { id: second.investment.id } });
  });
});

describe("searching the list", () => {
  it("finds a request by the investment reference (BX-..., any case, any part), the investor's name, email or RFID, and narrows whatever the status", async () => {
    const a = await running();
    const b = await running();
    const idA = (await askApi(a.user.id, a.investment.id)).body.request.id as string;
    const idB = (await askApi(b.user.id, b.investment.id)).body.request.id as string;
    await decideApi(b.decider, idB, { decision: "reject", noteToInvestor: "Not possible now" });
    const finance = await createAdminWith(["finance_admin"]);
    const found = async (search: string, status = "all") => ((await listApi(finance, { status, search })).body.requests as { id: string }[]).map((r) => r.id);

    expect(a.investment.internalRef).toMatch(/^BX-/);
    // The reference as printed, in lower case, and only its number.
    expect(await found(a.investment.internalRef)).toEqual([idA]);
    expect(await found(a.investment.internalRef.toLowerCase())).toEqual([idA]);
    expect(await found(a.investment.internalRef.replace(/^BX-/, ""))).toEqual([idA]);
    expect(await found(b.investment.internalRef)).toEqual([idB]);
    // The investor: name, email, RFID with and without its prefix.
    const profileA = await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id }, include: { user: true } });
    expect(await found(profileA.fullName.toUpperCase())).toContain(idA);
    expect(await found(profileA.user.email)).toEqual([idA]);
    expect(profileA.investorRfid).toMatch(/^BX-RFID-\d{6}$/);
    expect(await found(profileA.investorRfid!)).toEqual([idA]);
    expect(await found(profileA.investorRfid!.replace("BX-RFID-", ""))).toEqual([idA]);
    // It narrows the list the status picked, and says how many matched.
    expect(await found(b.investment.internalRef, "awaiting_decision")).toEqual([]);
    expect(await found(b.investment.internalRef, "rejected")).toEqual([idB]);
    expect((await listApi(finance, { status: "all", search: a.investment.internalRef })).body).toMatchObject({ total: 1, page: 1 });
    // No match is an empty list, not an error; a blank search is the whole list.
    expect(await found("BX-999999")).toEqual([]);
    // `%`, `_` and a backslash are ordinary characters, not wildcards: they match only text that really holds them.
    for (const wildcard of ["%", "_", "\\", "BX-%", "BX_1", "%100", "1_0"]) expect({ wildcard, ids: await found(wildcard) }).toEqual({ wildcard, ids: [] });
    await prisma.investorProfile.update({ where: { id: a.investorProfile.id }, data: { fullName: "Under_Score 100%" } });
    expect(await found("_")).toEqual([idA]);
    expect(await found("100%")).toEqual([idA]);
    expect(await found("under_score")).toEqual([idA]);
    expect(await found("%")).toEqual([idA]);
    expect(await found("er_s")).toEqual([idA]);
    expect(await found("erXs")).toEqual([]);
    expect((await listApi(finance, { status: "all", search: "" })).body.total).toBe(2);
    expect((await listApi(finance, { status: "all", search: "x".repeat(101) })).status).toBe(422);
  });
});

describe("raising the deductions", () => {
  it("needs the company's approval first, and checks each line, the amounts and the roles", async () => {
    const r = await running({ scenario: "advance" });
    const id = (await askApi(r.user.id, r.investment.id)).body.request.id as string;
    const early = await raiseApi(r.maker, id);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe("The company has not approved this early exit yet, so its deductions cannot be raised.");
    await decideApi(r.decider, id, { decision: "approve" });

    const bad: [string, Record<string, unknown>][] = [
      ["no deductions field", {}],
      ["an unknown category", { deductions: [{ category: "bonus", amount: "10.00", note: "x" }] }],
      ["a zero amount", { deductions: [{ category: "other", amount: "0.00", note: "x" }] }],
      ["a line with no note", { deductions: [{ category: "other", amount: "10.00", note: "  " }] }],
      ["deductions that take everything", { deductions: [{ category: "other", amount: "100000.00", note: "all of it" }] }],
      ["an advance deduction with no reason", { deductions: [], advanceDeduction: "10.00" }],
      ["an advance deduction above what is outstanding", { deductions: [], advanceDeduction: "999999.00", reason: "too much" }],
      ["a stray field", { deductions: [], surprise: 1 }],
    ];
    for (const [label, body] of bad) expect({ label, status: (await raiseApi(r.maker, id, body)).status }).toEqual({ label, status: 422 });
    expect((await raiseApi(await createAdminWith(["compliance_admin"]), id, { deductions: [] })).status).toBe(403);
    expect((await raiseApi(r.maker, "00000000-0000-4000-8000-000000000000", { deductions: [] })).status).toBe(404);
    expect(await prisma.maturitySettlement.count()).toBe(0);

    const ok = await raiseApi(r.maker, id, { deductions: DEDUCTIONS });
    expect(ok.status).toBe(201);
    expect(ok.body.request.settlement).toMatchObject({ kind: "early_exit", status: "pending_approval", principalUnlocked: "100000.00", exitDeductionsTotal: "1500.00", amountDue: "98500.00" });
    expect(ok.body.request.settlement.deductions).toEqual([
      { category: "administrative_costs", amount: "500.00", note: "Handling the redemption" },
      { category: "liquidity_discount", amount: "1000.00", note: "Selling inventory early" },
    ]);
    expect((await raiseApi(r.maker, id)).status).toBe(409);
    // Nothing has moved, and the investment still earns.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: r.investment.id } })).status).toBe("active");
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "settlement" } })).toBe(0);
  });

  it("all eight Clause 12 categories are accepted, each with its note", async () => {
    const r = await running();
    const id = await approvedExit(r);
    const categories = ["administrative_costs", "valuation_adjustment", "liquidity_discount", "bank_charges", "legal_costs", "audit_costs", "early_withdrawal_deduction", "other"];
    const res = await raiseApi(r.maker, id, { deductions: categories.map((category, i) => ({ category, amount: `${10 + i}.00`, note: `Note for ${category}` })) });
    expect(res.status).toBe(201);
    expect(res.body.request.settlement.deductions.map((d: { category: string }) => d.category)).toEqual(categories);
    expect(res.body.request.settlement.exitDeductionsTotal).toBe("108.00");
  });

  it("the maker never approves their own; a rejected one can be raised again; a withdrawn one too; the table keeps the lines in step with the total", async () => {
    const r = await running();
    const id = await approvedExit(r);
    const first = await raiseApi(r.decider, id, { deductions: DEDUCTIONS });
    expect((await approveRequest(r.decider, first.body.approvalRequestId)).status).toBe(403);
    expect((await rejectRequest(r.checker, first.body.approvalRequestId, "The figures need another look")).status).toBe(200);
    const second = await raiseApi(r.maker, id, { deductions: DEDUCTIONS });
    expect(second.status).toBe(201);
    expect(await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: first.body.request.settlement.id } })).toMatchObject({ status: "rejected" });
    expect((await request(app).post(`/admin/approvals/${second.body.approvalRequestId}/withdraw`).set(r.maker.headers).send({})).status).toBe(200);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: second.body.request.settlement.id } })).status).toBe("cancelled");
    expect((await raiseApi(r.maker, id, { deductions: DEDUCTIONS })).status).toBe(201);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: r.investment.id } })).status).toBe("active");

    // The deferred check: a settlement whose total does not equal its lines cannot be committed.
    await expect(
      prisma.$transaction(async (tx) => {
        const s = await tx.maturitySettlement.findFirstOrThrow({ where: { status: "pending_approval" } });
        await tx.$executeRaw`UPDATE maturity_settlements SET exit_deductions_total = exit_deductions_total + 1, amount_due = amount_due - 1 WHERE id = ${s.id}::uuid`;
      }),
    ).rejects.toThrow(/deductions total does not equal/);
  });
});

describe("the exit takes effect", () => {
  it("on the second admin's approval: the date moves (the signed one is kept), accrual stops, the investor is not yet unlocked", async () => {
    const r = await running();
    const e = await inEffect(r);
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: r.investment.id } });
    expect(inv.status).toBe("matured");
    expect(isoDay(inv.maturityDate!)).toBe(isoDay(today()));
    expect(isoDay(inv.originalMaturityDate!)).toBe("2029-01-01");
    expect(await prisma.investmentEvent.findFirstOrThrow({ where: { investmentId: r.investment.id, type: "early_exit_effective" } })).toMatchObject({ fromStatus: "active", toStatus: "matured", actorKind: "admin", actorId: r.checker.user.id });
    expect(await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } })).toMatchObject({ status: "pending_approval", kind: "early_exit" });
    expect(await investorBalance(r.investorProfile.id, "locked_principal")).toBe("100000.00");
    expect(await investorBalance(r.investorProfile.id, "withdrawable")).toBe("0.00");
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "settlement", sourceId: e.settlementId } })).toBe(0);
    expect((await prisma.earlyExitRequest.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("approved");
    // It is waiting only for its last profit period: the completion finds nothing it can do yet.
    expect(await finishEarlyExitSettlements()).toBe(0);
    const preview = await request(app).get(`/admin/maturity/investments/${r.investment.id}/settlement/preview`).set(r.maker.headers);
    expect(preview.body.blockers.map((b: { code: string }) => b.code)).toContain("period_missing");
    // A normal settlement cannot be raised beside it.
    expect((await request(app).post(`/admin/maturity/investments/${r.investment.id}/settlement`).set(r.maker.headers).send({})).status).toBe(409);
    await books();
  });

  it("once the last profit period is in, the settlement completes: principal unlocked, deductions taken, the exit's own days accrued and no more", async () => {
    const r = await running();
    const e = await inEffect(r);
    await publishStub(r);
    const days = (await distributionsOf(r.investment.id)).find((d) => isoDay(d.profitPeriod.periodStart) === "2026-10-01")!.daysActive;
    expect(days).toBe(Math.round((today().getTime() - new Date("2026-10-01T00:00:00Z").getTime()) / DAY)); // 1 Oct to yesterday: the exit day itself does not earn
    const shareBefore = await platformBalance("bricketx_share");

    expect(await finishEarlyExitSettlements()).toBe(1);
    expect(await finishEarlyExitSettlements()).toBe(0); // once

    const s = await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } });
    expect(s).toMatchObject({ status: "settled", kind: "early_exit" });
    expect([s.principalUnlocked, s.exitDeductionsTotal, s.amountDue].map((v) => v.toFixed(2))).toEqual(["100000.00", "1500.00", "98500.00"]);
    expect(s.deductionsLedgerTransactionId).not.toBeNull();
    expect(await investorBalance(r.investorProfile.id, "locked_principal")).toBe("0.00");
    expect(await investorBalance(r.investorProfile.id, "withdrawable")).toBe("98500.00");
    expect(await platformBalance("bricketx_share")).toBe(money(shareBefore).plus("1500.00").toFixed(2));
    expect((await prisma.earlyExitRequest.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("settled");
    expect((await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: s.id } })).map((t) => t.type).sort()).toEqual(["early_exit_deductions", "principal_unlock"]);
    for (const t of await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: s.id } })) {
      expect(t.remarks).toContain("was exited early");
      expect(t.remarks).not.toMatch(/_/);
      // Completed later by the daily pass, but still under the approval that made the exit effective: its raiser and its approver.
      expect([t.maker, t.checker]).toEqual([r.maker.user.id, r.checker.user.id]);
    }
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "maturity_settled", entityId: s.id } });
    expect(audit.actor).toBe(r.checker.user.id);
    expect(JSON.parse(audit.details as string)).toMatchObject({ kind: "early_exit", amountDue: "98500.00" });
    await books();

    // The investor is shown the amount due and nothing of the deductions.
    const view = await request(app).get(`/investments/${r.investment.id}/maturity`).set(authHeaderFor(r.user.id));
    expect(view.body.maturity).toMatchObject({ state: "settled", amountDue: "98500.00" });
    expect(JSON.stringify(view.body)).not.toMatch(/Handling the redemption|liquidity|1500|1000\.00|administrative/i);
  });

  it("the daily maturity pass completes it too, and the investor then withdraws the amount due, which closes the investment", async () => {
    const r = await running({ weights: ["0.6", "0.4"] });
    const e = await inEffect(r);
    await publishStub(r);
    expect(await runMaturityPass()).toMatchObject({ settled: 1 });
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } })).status).toBe("settled");

    const m = { ...r, settlement: await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } }), categories: r.categories };
    await payFinalPayout(r, new Date(today().getTime() + DAY)); // built the day after the exit
    const { withdrawal } = await approvedWithdrawal(m as never);
    expect(withdrawal.amount.toFixed(2)).toBe("98500.00");
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: r.investment.id } })).status).toBe("withdrawn");
    // How it ended is maturityKind's to say: an early exit has no maturityOutcome, though all of it was paid out.
    const closedOut = (await request(app).get(`/investments/${r.investment.id}`).set(authHeaderFor(r.user.id))).body.investment;
    expect(closedOut).toMatchObject({ status: "withdrawn", maturityKind: "early_exit", maturityOutcome: null });
    expect((await request(app).get("/portfolio").set(authHeaderFor(r.user.id))).body.investments.find((i: { id: string }) => i.id === r.investment.id)).toMatchObject({ maturityKind: "early_exit", maturityOutcome: null });
    await books();

    // Its maturity statement says it ended early, and the deductions are ONE total (the lines and their reasons are not shown).
    expect(await generateMaturityStatement(r.investment.id)).toBe("created");
    const row = await prisma.statement.findFirstOrThrow({ where: { kind: "maturity", investmentId: r.investment.id } });
    const text = (await extractPdfText(await getObjectBytes(row.fileKey))).join(" | ");
    expect(text).toContain("Ended early on");
    // Both dates: the one the signed agreement named (1 January 2029) and the day the exit took effect.
    expect(text).toContain("Original maturity date");
    expect(text).toContain("1 January 2029");
    expect(text).toContain(new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }));
    expect(text.indexOf("Original maturity date")).toBeLessThan(text.indexOf("Ended early on"));
    expect(text).not.toContain("Matured on");
    expect(text).toContain("USD 1,500.00");
    expect(text).toContain("USD 98,500.00");
    expect(text).not.toMatch(/Handling the redemption|Selling inventory|liquidity|administrative/i);
  });

  it("an advance outstanding is recovered up to what the approver allowed, and never more than is outstanding when it completes", async () => {
    const r = await running({ scenario: "advance" });
    const latest = async () => (await distributionsOf(r.investment.id)).at(-1)!.advanceAfter;
    const before = await latest();
    expect(before.gt(0)).toBe(true);
    const allowed = before.toFixed(2);
    const e = await inEffect(r, { deductions: [], advanceDeduction: allowed, reason: "Recovering the advance as the agreement allows" });
    // The last period is a strong one: it repays most of the advance before the exit settles.
    await publishStub(r, "40");
    const finalAdvance = await latest();
    expect(finalAdvance.lt(before)).toBe(true);
    expect(await finishEarlyExitSettlements()).toBe(1);

    const s = await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } });
    expect(s.advanceOutstanding.toFixed(2)).toBe(finalAdvance.toFixed(2));
    expect(s.advanceDeducted.toFixed(2)).toBe(finalAdvance.toFixed(2)); // the lesser of the two
    expect(s.advanceWrittenOff.toFixed(2)).toBe("0.00");
    expect(s.amountDue.toFixed(2)).toBe(money("100000").minus(finalAdvance).toFixed(2));
    expect(await investorBalance(r.investorProfile.id, "payout_advance")).toBe("0.00");
    await books();
  });

  it("a buffer built up before the exit stays with the company", async () => {
    const r = await running({ scenario: "buffer" });
    const buffer = (await distributionsOf(r.investment.id)).at(-1)!.bufferAfter;
    expect(buffer.gt(0)).toBe(true);
    const e = await inEffect(r, { deductions: [] });
    await publishStub(r);
    const finalBuffer = (await distributionsOf(r.investment.id)).at(-1)!.bufferAfter;
    const shareBefore = await platformBalance("bricketx_share");
    await finishEarlyExitSettlements();
    const s = await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } });
    expect(s.bufferReleased.toFixed(2)).toBe(finalBuffer.toFixed(2));
    expect(await platformBalance("bricketx_share")).toBe(money(shareBefore).plus(finalBuffer).toFixed(2));
    expect(await investorBalance(r.investorProfile.id, "profit_buffer")).toBe("0.00");
    expect(await investorBalance(r.investorProfile.id, "withdrawable")).toBe("100000.00");
    await books();
  });
});

describe("the super admin acting alone", () => {
  it("needs a fresh code; with one the exit takes effect at once, and completes when its periods are in", async () => {
    const r = await running();
    const id = await approvedExit(r);
    const sup = await createAdminWith(["super_admin"]);
    const done = await raiseApi(sup, id, { deductions: DEDUCTIONS });
    expect(done.status).toBe(201);
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: done.body.approvalRequestId } })).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: r.investment.id } })).status).toBe("matured");
    await publishStub(r);
    expect(await finishEarlyExitSettlements()).toBe(1);
    expect(await investorBalance(r.investorProfile.id, "withdrawable")).toBe("98500.00");
    await books();
  });

  it("without the code nothing is raised", async () => {
    const r = await running();
    const id = await approvedExit(r);
    const sup = await createAdminWith(["super_admin"]);
    const bare = { headers: bareAuthHeaderFor(sup.user.id, { roles: ["super_admin"] }) } as unknown as TestAdmin;
    const refused = await raiseApi(bare, id, { deductions: [] });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await prisma.maturitySettlement.count()).toBe(0);
  });
});

function sentEmailsAbout(address: string): boolean {
  // The investor is never emailed about a decision: it is an in-app update.
  return sentEmails.some((e) => e.to === address && /early exit/i.test(e.subject));
}

describe("an approved early exit that is waiting for its last profit period", () => {
  const yesterday = () => isoDay(new Date(today().getTime() - DAY));
  const quarterEnd = (day: string) => {
    const d = new Date(`${day}T00:00:00Z`);
    return isoDay(new Date(Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3 + 3, 0)));
  };
  const settlementOf = async (admin: TestAdmin, id: string) => (await getApi(admin, id)).body.request.settlement;
  const detail = (admin: TestAdmin, investmentId: string) => request(app).get(`/admin/maturity/investments/${investmentId}`).set(admin.headers);
  const maturityView = (userId: string, investmentId: string) => request(app).get(`/investments/${investmentId}/maturity`).set(authHeaderFor(userId));

  it("admins: the settlement says it is awaiting the profit period, names the days, and the investment is marked as an early exit; it clears when the period is in", async () => {
    const r = await running();
    const id = await approvedExit(r);
    const raised = await raiseApi(r.maker, id, { deductions: DEDUCTIONS });
    expect(raised.status).toBe(201);
    // Waiting for the second admin: still just pending approval, and the investment is still running.
    expect(raised.body.request.settlement).toMatchObject({ status: "pending_approval", phase: "pending_approval", awaitingProfitPeriod: null });
    expect((await detail(r.maker, r.investment.id)).body.investment).toMatchObject({ status: "active", state: "upcoming", maturityKind: null });

    expect((await approveRequest(r.checker, raised.body.approvalRequestId)).status).toBe(200);
    const waiting = await settlementOf(r.maker, id);
    // No period for those days exists yet, so the one that will cover them is the calendar quarter they fall in.
    expect(waiting).toMatchObject({ status: "pending_approval", phase: "awaiting_profit_period", awaitingProfitPeriod: { from: "2026-10-01", to: yesterday(), periodEnd: quarterEnd(yesterday()) } });
    expect(waiting.awaitingProfitPeriod.message).toBe(`Waiting for the profit period ending ${quarterEnd(yesterday())}, which covers 2026-10-01 to ${yesterday()}, to be published and applied. The settlement then completes by itself.`);

    // The investment is marked as an early exit, in the row, the detail, the early exit and the investment payloads; its state is its own.
    const view = (await detail(r.maker, r.investment.id)).body;
    expect(view.investment).toMatchObject({ status: "matured", state: "awaiting_profit_period", maturityKind: "early_exit" });
    expect(view.settlement).toMatchObject({ phase: "awaiting_profit_period", awaitingProfitPeriod: { from: "2026-10-01" } });
    const listed = async (state: string) => ((await request(app).get("/admin/maturity/investments").query({ state }).set(r.maker.headers)).body.investments as { id: string }[]).map((i) => i.id);
    expect(await listed("awaiting_profit_period")).toEqual([r.investment.id]);
    expect(await listed("settling")).toEqual([]);
    expect(await listed("awaiting_settlement")).toEqual([]);
    expect((await request(app).get(`/admin/investments/${r.investment.id}`).set(r.maker.headers)).body.investment).toMatchObject({ status: "matured", maturityKind: "early_exit" });

    // Not the same as a normal maturity that is merely waiting for its settlement to be approved.
    const normal = await running();
    await prisma.investment.update({ where: { id: normal.investment.id }, data: { status: "matured" } });
    expect((await detail(r.maker, normal.investment.id)).body.investment).toMatchObject({ state: "awaiting_settlement", maturityKind: "maturity" });

    // Once the period is in, the settlement completes and the wait is gone.
    await publishStub(r);
    expect((await settlementOf(r.maker, id)).phase).toBe("completing");
    expect(await finishEarlyExitSettlements()).toBe(1);
    expect(await settlementOf(r.maker, id)).toMatchObject({ status: "settled", phase: "settled", awaitingProfitPeriod: null });
    expect((await detail(r.maker, r.investment.id)).body.investment).toMatchObject({ state: "settled", maturityKind: "early_exit" });
  });

  it("the investor: approved, the amount due, and the date it is released after - nothing of why - and the same payloads mark the early exit", async () => {
    const r = await running();
    // Before the exit is in effect the investment is simply running.
    expect((await maturityView(r.user.id, r.investment.id)).body.maturity).toMatchObject({ state: "running", maturityKind: null, amountDue: null, amountDueIsEstimate: false, releasedAfter: null });
    const e = await inEffect(r);

    const view = await maturityView(r.user.id, r.investment.id);
    expect(view.status).toBe(200);
    expect(view.body.maturity).toMatchObject({ state: "exit_approved", maturityKind: "early_exit", amountDue: "98500.00", amountDueIsEstimate: true, releasedAfter: quarterEnd(yesterday()) });
    // A release date an investor reads is the end of the quarter, never the (past) last awaited day.
    expect(view.body.maturity.releasedAfter >= isoDay(today())).toBe(true);
    // Nothing internal: no period, deduction, advance, buffer, reason or phase.
    expect(JSON.stringify(view.body)).not.toMatch(/period|deduct|advance|buffer|phase|awaiting|1500|settle/i);
    expect(JSON.stringify(view.body.maturity)).not.toContain("2026-10-01");

    // The date the agreement named is kept beside the exit date, for both audiences (read only).
    const own = (await request(app).get(`/investments/${r.investment.id}`).set(authHeaderFor(r.user.id))).body.investment;
    expect(own).toMatchObject({ status: "matured", maturityKind: "early_exit", maturityDate: `${isoDay(today())}T00:00:00.000Z`, originalMaturityDate: "2029-01-01T00:00:00.000Z" });
    const admin = (await request(app).get(`/admin/investments/${r.investment.id}`).set(r.maker.headers)).body.investment;
    expect(admin).toMatchObject({ maturityDate: `${isoDay(today())}T00:00:00.000Z`, originalMaturityDate: "2029-01-01T00:00:00.000Z" });
    expect((await request(app).get("/investments").set(authHeaderFor(r.user.id))).body.investments.find((i: { id: string }) => i.id === r.investment.id).originalMaturityDate).toBe("2029-01-01T00:00:00.000Z");
    const portfolio = (await request(app).get("/portfolio").set(authHeaderFor(r.user.id))).body.investments[0];
    expect(portfolio).toMatchObject({ status: "matured", maturityKind: "early_exit" });

    // Another investor sees none of it.
    const stranger = await createUser();
    expect((await maturityView(stranger.user.id, r.investment.id)).status).toBe(404);

    // Released: the settled view, with the amount and no date to wait for.
    await publishStub(r);
    await finishEarlyExitSettlements();
    expect((await maturityView(r.user.id, r.investment.id)).body.maturity).toMatchObject({ state: "settled", maturityKind: "early_exit", amountDue: "98500.00", amountDueIsEstimate: false, releasedAfter: null });
    void e;
  });

  it("when the period that covers the awaited days already exists but is not applied yet, its own end date is the release date, for the investor and the admin alike", async () => {
    const r = await running();
    const e = await inEffect(r);
    const window = { periodStart: "2026-10-01", periodEnd: yesterday() };
    await publishPeriod(r.maker, r.checker, r.pkg.id, window, r.rate); // published, accrual not done
    const progress = (await settlementOf(r.maker, e.id)).awaitingProfitPeriod;
    expect(progress).toMatchObject({ periodEnd: window.periodEnd });
    expect(progress.message).toContain(`profit period ending ${window.periodEnd}`);
    expect((await maturityView(r.user.id, r.investment.id)).body.maturity).toMatchObject({ state: "exit_approved", releasedAfter: window.periodEnd });
  });

  const INVESTOR_VIEW_KEYS =["amountDue", "amountDueIsEstimate", "canRequest", "internalRef", "investmentId", "maturityDate", "maturityKind", "minimumReinvestment", "noticeSentAt", "packageName", "releasedAfter", "request", "state", "withdrawal"];

  it("the investor's amount is an estimate while the last profit period is still to come, final once it is in, and never says why", async () => {
    const r = await running();
    await inEffect(r);
    const waiting = (await maturityView(r.user.id, r.investment.id)).body.maturity;
    expect(waiting).toMatchObject({ state: "exit_approved", amountDue: "98500.00", amountDueIsEstimate: true });
    expect(Object.keys(waiting).sort()).toEqual(INVESTOR_VIEW_KEYS);

    // The period is in but the settlement has not completed yet: nothing is left to wait for, so the figure is the final one.
    await publishStub(r);
    const completing = (await maturityView(r.user.id, r.investment.id)).body.maturity;
    expect(completing).toMatchObject({ state: "exit_approved", amountDue: "98500.00", amountDueIsEstimate: false });

    await finishEarlyExitSettlements();
    expect((await maturityView(r.user.id, r.investment.id)).body.maturity).toMatchObject({ state: "settled", amountDue: "98500.00", amountDueIsEstimate: false });
  });

  it("an advance deduction that the last period shrinks: the estimate shows the approved figure, the final one the figure the settlement will post, and neither shows the deduction", async () => {
    const r = await running({ scenario: "advance" });
    const before = (await distributionsOf(r.investment.id)).at(-1)!.advanceAfter;
    expect(before.gt(0)).toBe(true);
    const e = await inEffect(r, { deductions: [], advanceDeduction: before.toFixed(2), reason: "Recovering the advance as the agreement allows" });

    const waiting = (await maturityView(r.user.id, r.investment.id)).body.maturity;
    expect(waiting).toMatchObject({ state: "exit_approved", amountDue: money("100000").minus(before).toFixed(2), amountDueIsEstimate: true });

    await publishStub(r, "40"); // a strong last period repays part of the advance
    const finalAdvance = (await distributionsOf(r.investment.id)).at(-1)!.advanceAfter;
    expect(finalAdvance.lt(before)).toBe(true);
    const completing = (await maturityView(r.user.id, r.investment.id)).body.maturity;
    expect(completing).toMatchObject({ amountDue: money("100000").minus(finalAdvance).toFixed(2), amountDueIsEstimate: false });
    // What was stored for the approval is untouched until the settlement completes.
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: e.settlementId } })).amountDue.toFixed(2)).toBe(money("100000").minus(before).toFixed(2));

    await finishEarlyExitSettlements();
    const settled = (await maturityView(r.user.id, r.investment.id)).body.maturity;
    expect(settled).toMatchObject({ state: "settled", amountDue: completing.amountDue, amountDueIsEstimate: false });

    // No view along the way carries a key beyond the investor's list, or an advance, deduction or reason.
    for (const view of [waiting, completing, settled]) {
      expect(Object.keys(view).sort()).toEqual(INVESTOR_VIEW_KEYS);
      expect(JSON.stringify(view)).not.toMatch(/period|deduct|advance|buffer|phase|awaiting|Recovering the advance/i);
      for (const figure of [before, finalAdvance]) expect(JSON.stringify(view)).not.toContain(`"${figure.toFixed(2)}"`);
    }
  });

  it("an early exit with no advance deduction reads the same as one with, while it waits", async () => {
    const plain = await running();
    await inEffect(plain);
    const withAdvance = await running({ scenario: "advance" });
    const owed = (await distributionsOf(withAdvance.investment.id)).at(-1)!.advanceAfter;
    await inEffect(withAdvance, { deductions: [], advanceDeduction: owed.toFixed(2), reason: "Recovering the advance as the agreement allows" });
    const a = (await maturityView(plain.user.id, plain.investment.id)).body.maturity;
    const b = (await maturityView(withAdvance.user.id, withAdvance.investment.id)).body.maturity;
    expect([a.state, a.amountDueIsEstimate]).toEqual([b.state, b.amountDueIsEstimate]);
  });

  it("the portfolio and the dashboard treat an exited investment like a matured one, on the exit date: only the payout still owed, never past-dated, and nothing projected", async () => {
    const r = await running();
    const auth = authHeaderFor(r.user.id);
    const runningRow = (await request(app).get("/portfolio").set(auth)).body.investments.find((i: { id: string }) => i.id === r.investment.id);
    expect(runningRow).toMatchObject({ status: "active", maturityKind: null });
    expect(runningRow.nextPayout).not.toBeNull();
    expect((await request(app).get("/dashboard/stats").set(auth)).body.projectedAtMaturity.investments.map((p: { investmentId: string }) => p.investmentId)).toContain(r.investment.id);

    await inEffect(r);
    const row = async (day?: Date) => {
      if (day) return (await getPortfolio(r.user.id, day)).investments.find((i) => i.id === r.investment.id)!;
      return (await request(app).get("/portfolio").set(auth)).body.investments.find((i: { id: string }) => i.id === r.investment.id);
    };

    // The exit date is today: one payout is owed, for every unpaid day up to yesterday, being prepared. It waits for the profit period that closes those
    // days (none is published yet), so it is expected the day after that period ends - not today.
    const releaseDay = isoDay(new Date(new Date(`${quarterEnd(yesterday())}T00:00:00Z`).getTime() + DAY));
    const exited = await row();
    expect(exited).toMatchObject({ status: "matured", maturityKind: "early_exit", maturityDate: isoDay(today()), nextPayout: { state: "being_prepared", expectedDate: releaseDay, periodEnd: yesterday(), amount: null } });
    expect(exited.remaining.range).toEqual(exited.nextPayout.range);
    expect(Number(exited.nextPayout.range.max)).toBeGreaterThan(0);

    // Once that date has passed it is still owed, never dated before the day it is looked at.
    const later = new Date(new Date(`${releaseDay}T00:00:00Z`).getTime() + 9 * DAY);
    expect((await row(later)).nextPayout).toMatchObject({ state: "being_prepared", expectedDate: isoDay(later) });

    // On the dashboard it is the one payout owed, and nothing is projected to a maturity it will not reach.
    const stats = (await request(app).get("/dashboard/stats").set(auth)).body;
    expect(stats.upcomingPayouts.map((u: { investmentId: string }) => u.investmentId)).toEqual([r.investment.id]);
    expect(stats.upcomingPayouts[0]).toMatchObject({ expectedDate: releaseDay, state: "being_prepared" });
    expect(stats.projectedAtMaturity.investments.map((p: { investmentId: string }) => p.investmentId)).not.toContain(r.investment.id);

    // The period that covers those days is published and applied: nothing is awaited any more, so it is due today, as for a matured investment.
    await publishStub(r);
    expect((await row()).nextPayout).toMatchObject({ state: "being_prepared", expectedDate: isoDay(today()) });
    expect((await request(app).get("/dashboard/stats").set(auth)).body.upcomingPayouts[0]).toMatchObject({ expectedDate: isoDay(today()) });

    // Once its last earning day is paid there is nothing to come.
    await finishEarlyExitSettlements();
    await payFinalPayout(r, new Date(today().getTime() + DAY));
    const done = await row();
    expect(done.nextPayout).toBeNull();
    expect(done.remaining.range).toEqual({ min: "0.00", max: "0.00" });
    expect((await request(app).get("/dashboard/stats").set(auth)).body.upcomingPayouts).toEqual([]);
  });

  it("an investment that simply reached its date is a maturity, not an early exit", async () => {
    const r = await running();
    await prisma.investment.update({ where: { id: r.investment.id }, data: { status: "matured" } });
    expect((await maturityView(r.user.id, r.investment.id)).body.maturity).toMatchObject({ state: "matured", maturityKind: "maturity", releasedAfter: null });
    const own = (await request(app).get(`/investments/${r.investment.id}`).set(authHeaderFor(r.user.id))).body.investment;
    expect(own.maturityKind).toBe("maturity");
    expect(own.originalMaturityDate).toBeNull(); // its date never moved
    expect((await request(app).get(`/admin/investments/${r.investment.id}`).set(r.maker.headers)).body.investment.originalMaturityDate).toBeNull();
  });
});
