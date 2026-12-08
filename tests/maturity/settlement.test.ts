import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { checkReturnBalances } from "../../src/returns/reads";
import { expectLedgerConsistent } from "../helpers/ledger";
import { bareAuthHeaderFor } from "../helpers/auth";
import { approveRequest, createAdminWith, rejectRequest } from "../factories/refunds";
import { Q1, periodApi, periodBody } from "../factories/returns";
import { categoryBalance, investorBalance, maturedInvestment, platformBalance, returnFigures, settle, settlementApi } from "../factories/maturity";

// Settling an investment at maturity: what stands in the way, the three ledger movements and who may approve them.

const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);
const sumCategories = async (ids: string[]) => (await Promise.all(ids.map(categoryBalance))).reduce((t, v) => t.plus(v), money("0"));

async function everythingStillAddsUp() {
  await expectLedgerConsistent();
  expect(await checkReturnBalances()).toMatchObject({ consistent: true, mismatches: [] });
  const aum = await computeAum();
  expect(aum).toMatchObject({ reconciled: true, difference: "0.00" });
  return aum;
}

describe("the preview: what stands in the way", () => {
  it("is not ready before the profit periods are in, says which days are missing, and is ready once they are", async () => {
    const m = await maturedInvestment({ skipAccrual: true });
    const preview = await settlementApi.preview(m.maker, m.investment.id);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ ready: false, principal: "100000.00", bufferToBricketX: "0.00", advanceOutstanding: "0.00" });
    expect(preview.body.blockers.map((b: { code: string }) => b.code)).toEqual(["period_missing"]);
    expect(preview.body.blockers[0].message).toBe("No profit period has been published for the days from 2026-01-01 to 2026-06-30 yet.");
    const refused = await settlementApi.raise(m.maker, m.investment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe(preview.body.blockers[0].message);
    expect(await prisma.maturitySettlement.count()).toBe(0);
  });

  it("an investment that has not matured cannot be settled", async () => {
    const running = await maturedInvestment({ skipMaturing: true });
    const notYet = await settlementApi.raise(running.maker, running.investment.id);
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.message).toBe("This investment has not matured yet, so it cannot be settled.");
  });

  it("a profit period that is only a draft blocks it until that period is published and accrued", async () => {
    const m = await maturedInvestment({ skipAccrual: true });
    const draft = await periodApi.create(m.maker, periodBody(m.pkg.id, Q1, "22"));
    expect(draft.status).toBe(201);
    const preview = await settlementApi.preview(m.maker, m.investment.id);
    expect(preview.body.ready).toBe(false);
    expect(preview.body.blockers.map((b: { code: string }) => b.code)).toEqual(["period_not_ready"]);
    expect(preview.body.blockers[0].message).toBe("The profit period 2026-01-01 to 2026-03-31 has not been published and fully accrued yet.");
    expect((await settlementApi.raise(m.maker, m.investment.id)).status).toBe(409);
  });

  it("reports the figures: the principal, the buffer that stays with the company and the advance still outstanding", async () => {
    const buffered = await maturedInvestment({ scenario: "buffer" });
    const p1 = (await settlementApi.preview(buffered.maker, buffered.investment.id)).body;
    expect(p1).toMatchObject({ ready: true, blockers: [], advanceOutstanding: "0.00", maxAdvanceDeduction: "0.00" });
    expect(Number(p1.bufferToBricketX)).toBeGreaterThan(0);
    expect(p1.bufferToBricketX).toBe((await returnFigures(buffered.investment.id)).buffer);

    const advanced = await maturedInvestment({ scenario: "advance" });
    const p2 = (await settlementApi.preview(advanced.maker, advanced.investment.id)).body;
    expect(p2).toMatchObject({ ready: true, bufferToBricketX: "0.00" });
    expect(Number(p2.advanceOutstanding)).toBeGreaterThan(0);
    expect(p2.maxAdvanceDeduction).toBe(p2.advanceOutstanding);
  });
});

describe("settling with a buffer: it goes to the company, never to the investor", () => {
  it("unlocks the principal for the investor, moves the buffer to the company's share, and everything still adds up", async () => {
    const m = await maturedInvestment({ scenario: "buffer", weights: ["0.6", "0.4"] });
    const investorId = m.investorProfile.id;
    const buffer = (await returnFigures(m.investment.id)).buffer;
    const shareBefore = await platformBalance("bricketx_share");
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));
    expect(await investorBalance(investorId, "locked_principal")).toBe("100000.00");
    expect(await investorBalance(investorId, "profit_buffer")).toBe(buffer);

    const settlement = await settle(m.maker, m.checker, m.investment.id);

    expect(settlement).toMatchObject({ kind: "maturity", status: "settled" });
    expect([settlement.principalUnlocked, settlement.bufferReleased, settlement.advanceOutstanding, settlement.advanceDeducted, settlement.advanceWrittenOff, settlement.amountDue].map((v) => v.toFixed(2))).toEqual(["100000.00", buffer, "0.00", "0.00", "0.00", "100000.00"]);
    expect(settlement.settledAt).not.toBeNull();
    expect(settlement.unlockLedgerTransactionId).not.toBeNull();
    expect(settlement.bufferLedgerTransactionId).not.toBeNull();
    expect(settlement.advanceLedgerTransactionId).toBeNull();

    expect(await investorBalance(investorId, "locked_principal")).toBe("0.00");
    expect(await investorBalance(investorId, "withdrawable")).toBe("100000.00");
    expect(await investorBalance(investorId, "profit_buffer")).toBe("0.00");
    expect(await platformBalance("bricketx_share")).toBe(money(shareBefore).plus(buffer).toFixed(2));
    // Nothing leaves the pool at settlement: the money only changes whose it is.
    expect((await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(poolBefore.toFixed(2));

    const types = (await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: settlement.id }, orderBy: { createdAt: "asc" } })).map((t) => t.type).sort();
    expect(types).toEqual(["buffer_released", "principal_unlock"]);
    const aum = await everythingStillAddsUp();
    expect(aum.identity.right.withdrawable).toBe("100000.00");
    // The unlock is attributed to the investment's package, so the package figure and the locked total still agree.
    expect(aum.unattributed).toBe("0.00");
    expect(aum.byPackage.find((p) => p.packageId === m.pkg.id)).toBeUndefined();
  });

  it("the investor's balances never held the buffer: nothing in what they can withdraw includes it", async () => {
    const m = await maturedInvestment({ scenario: "buffer" });
    await settle(m.maker, m.checker, m.investment.id);
    const investorId = m.investorProfile.id;
    expect(await investorBalance(investorId, "withdrawable")).toBe("100000.00");
    expect(await investorBalance(investorId, "profit_buffer")).toBe("0.00");
  });
});

describe("settling with an advance outstanding: the admin chooses how much comes out of the principal", () => {
  it("a partial deduction: that part leaves the principal and repays the company from the pool, the rest is written off", async () => {
    const m = await maturedInvestment({ scenario: "advance", weights: ["0.6", "0.4"] });
    const investorId = m.investorProfile.id;
    const advance = money((await returnFigures(m.investment.id)).advance);
    const deduction = advance.div(2).toDecimalPlaces(2);
    const fundingBefore = await platformBalance("bricketx_funding");
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));
    const perCategoryBefore = await Promise.all(m.categories.map((c) => categoryBalance(c.id)));

    const settlement = await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: deduction.toFixed(2), reason: "Part of the shortfall is recoverable from this investor under the agreement" });

    expect([settlement.advanceOutstanding, settlement.advanceDeducted, settlement.advanceWrittenOff].map((v) => v.toFixed(2))).toEqual([advance.toFixed(2), deduction.toFixed(2), advance.minus(deduction).toFixed(2)]);
    expect(settlement.amountDue.toFixed(2)).toBe(money("100000").minus(deduction).toFixed(2));
    expect(settlement.advanceReason).toBe("Part of the shortfall is recoverable from this investor under the agreement");

    expect(await investorBalance(investorId, "withdrawable")).toBe(money("100000").minus(deduction).toFixed(2));
    expect(await investorBalance(investorId, "payout_advance")).toBe("0.00");
    expect(await platformBalance("bricketx_funding")).toBe(money(fundingBefore).minus(advance).toFixed(2));
    // The pool pays the company back the deducted part, split by the investment's weights (to the cent, the remainder to the largest share).
    expect(poolBefore.minus(await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(deduction.toFixed(2));
    const perCategoryAfter = await Promise.all(m.categories.map((c) => categoryBalance(c.id)));
    const taken = perCategoryBefore.map((b, i) => money(b).minus(perCategoryAfter[i]));
    expect(taken[0].gt(taken[1])).toBe(true);
    expect(taken[0].minus(deduction.mul("0.6")).abs().lte("0.01")).toBe(true);

    expect((await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: settlement.id } })).map((t) => t.type).sort()).toEqual(["advance_recovered", "principal_unlock"]);
    await everythingStillAddsUp();
  });

  it("no deduction writes the whole advance off against the company's funding and leaves the investor's principal whole", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const advance = (await returnFigures(m.investment.id)).advance;
    const poolBefore = await sumCategories(m.categories.map((c) => c.id));
    const fundingBefore = await platformBalance("bricketx_funding");

    const settlement = await settle(m.maker, m.checker, m.investment.id);
    expect([settlement.advanceDeducted, settlement.advanceWrittenOff, settlement.amountDue].map((v) => v.toFixed(2))).toEqual(["0.00", advance, "100000.00"]);
    expect(settlement.advanceReason).toBeNull();
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("100000.00");
    expect(await investorBalance(m.investorProfile.id, "payout_advance")).toBe("0.00");
    expect(await platformBalance("bricketx_funding")).toBe(money(fundingBefore).minus(advance).toFixed(2));
    expect((await sumCategories(m.categories.map((c) => c.id))).toFixed(2)).toBe(poolBefore.toFixed(2));
    await everythingStillAddsUp();
  });

  it("deducting the whole advance leaves nothing to write off", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const advance = (await returnFigures(m.investment.id)).advance;
    const settlement = await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: advance, reason: "Recovering all of it as the agreement allows" });
    expect([settlement.advanceDeducted, settlement.advanceWrittenOff].map((v) => v.toFixed(2))).toEqual([advance, "0.00"]);
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe(money("100000").minus(advance).toFixed(2));
    await everythingStillAddsUp();
  });

  it("refuses a deduction above what is outstanding, one with no reason, and one on an investment with no advance; nothing is written", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const advance = money((await returnFigures(m.investment.id)).advance);
    const tooMuch = await settlementApi.raise(m.maker, m.investment.id, { advanceDeduction: advance.plus("0.01").toFixed(2), reason: "More than was ever advanced" });
    expect(tooMuch.status).toBe(422);
    expect(JSON.stringify(tooMuch.body.error.details)).toContain("unrecovered");
    const noReason = await settlementApi.raise(m.maker, m.investment.id, { advanceDeduction: "10.00" });
    expect(noReason.status).toBe(422);
    expect((await settlementApi.raise(m.maker, m.investment.id, { advanceDeduction: "ten", reason: "x" })).status).toBe(422);
    expect((await settlementApi.raise(m.maker, m.investment.id, { advanceDeduction: "10.00", reason: "ok", surprise: true })).status).toBe(422);
    expect(await prisma.maturitySettlement.count()).toBe(0);

    const clean = await maturedInvestment({ scenario: "none" });
    const none = await settlementApi.raise(clean.maker, clean.investment.id, { advanceDeduction: "1.00", reason: "There is no advance to recover" });
    expect(none.status).toBe(422);
  });
});

describe("with neither a buffer nor an advance", () => {
  it("only the principal moves, in one ledger transaction", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const settlement = await settle(m.maker, m.checker, m.investment.id);
    expect([settlement.bufferReleased, settlement.advanceOutstanding].map((v) => v.toFixed(2))).toEqual(["0.00", "0.00"]);
    expect(settlement.bufferLedgerTransactionId).toBeNull();
    expect(settlement.advanceLedgerTransactionId).toBeNull();
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("100000.00");
    await everythingStillAddsUp();
  });
});

describe("who may raise and approve it, and how often", () => {
  it("the maker never approves their own, even holding an approver role; a finance admin cannot approve; the second admin can", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const both = await createAdminWith(["admin"]);
    const raised = await settlementApi.raise(both, m.investment.id);
    expect(raised.status).toBe(201);
    expect(raised.body.settlement.status).toBe("pending_approval");
    expect((await approveRequest(both, raised.body.approvalRequestId)).status).toBe(403);
    expect((await approveRequest(m.maker, raised.body.approvalRequestId)).status).toBe(403);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: raised.body.settlement.id } })).status).toBe("pending_approval");
    expect(await investorBalance(m.investorProfile.id, "locked_principal")).toBe("100000.00");
    expect((await approveRequest(m.checker, raised.body.approvalRequestId)).status).toBe(200);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: raised.body.settlement.id } })).status).toBe("settled");
  });

  it("raising is for the payments roles only; reading too; an investor gets nothing", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await settlementApi.raise(compliance, m.investment.id)).status).toBe(403);
    expect((await settlementApi.preview(compliance, m.investment.id)).status).toBe(403);
    const asInvestor = { Authorization: `Bearer ${(await import("../../src/lib/jwt")).signAccessToken({ sub: m.user.id, roles: ["investor"], permissions: [] })}` };
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/settlement`).set(asInvestor).send({})).status).toBe(403);
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/settlement`).send({})).status).toBe(401);
    expect((await settlementApi.raise(m.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await settlementApi.get(m.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect(await prisma.maturitySettlement.count()).toBe(0);
  });

  it("only one settlement can stand: a second raise while one waits, or after it was made, is refused; two at the same moment make one", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const other = await createAdminWith(["finance_admin"]);
    const [a, b] = await Promise.all([settlementApi.raise(m.maker, m.investment.id), settlementApi.raise(other, m.investment.id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await prisma.maturitySettlement.count()).toBe(1);
    const winner = a.status === 201 ? a : b;
    expect((await settlementApi.raise(m.maker, m.investment.id)).status).toBe(409);
    expect((await approveRequest(m.checker, winner.body.approvalRequestId)).status).toBe(200);
    const again = await settlementApi.raise(m.maker, m.investment.id);
    expect(again.status).toBe(409);
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("100000.00");
    // Approving twice posts once.
    expect((await approveRequest(m.checker, winner.body.approvalRequestId)).status).toBeGreaterThanOrEqual(400);
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("100000.00");
    expect(await prisma.ledgerTransaction.count({ where: { type: "principal_unlock" } })).toBe(1);
    // Every entry the settlement made names who raised it and who approved it.
    const settlementEntries = await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: winner.body.settlement.id } });
    expect(settlementEntries.length).toBeGreaterThan(0);
    for (const entry of settlementEntries) expect([entry.maker, entry.checker]).toEqual([m.maker.user.id, m.checker.user.id]);
  });

  it("a rejected settlement can be raised again; a withdrawn one too; neither moved any money", async () => {
    const m = await maturedInvestment({ scenario: "buffer" });
    const first = await settlementApi.raise(m.maker, m.investment.id);
    expect((await rejectRequest(m.checker, first.body.approvalRequestId, "The figures need another look")).status).toBe(200);
    expect(await investorBalance(m.investorProfile.id, "locked_principal")).toBe("100000.00");

    const second = await settlementApi.raise(m.maker, m.investment.id);
    expect(second.status).toBe(201);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: first.body.settlement.id } })).status).toBe("rejected");
    const withdrawn = await request(app).post(`/admin/approvals/${second.body.approvalRequestId}/withdraw`).set(m.maker.headers).send({});
    expect(withdrawn.status).toBe(200);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: second.body.settlement.id } })).status).toBe("cancelled");

    const third = await settlementApi.raise(m.maker, m.investment.id);
    expect(third.status).toBe(201);
    expect((await approveRequest(m.checker, third.body.approvalRequestId)).status).toBe(200);
    expect(await prisma.maturitySettlement.count({ where: { status: "settled" } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "principal_unlock" } })).toBe(1);
  });

  it("an approval is refused when the investment changed after the settlement was raised", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const raised = await settlementApi.raise(m.maker, m.investment.id);
    await prisma.investment.update({ where: { id: m.investment.id }, data: { principal: "99999.00" } });
    const refused = await approveRequest(m.checker, raised.body.approvalRequestId);
    expect(refused.status).toBe(409);
    expect((await prisma.maturitySettlement.findUniqueOrThrow({ where: { id: raised.body.settlement.id } })).status).toBe("pending_approval");
    expect(await investorBalance(m.investorProfile.id, "locked_principal")).toBe("100000.00");
  });
});

describe("the super admin acting alone", () => {
  it("needs a fresh authenticator code to raise it; with one it is settled at once", async () => {
    const m = await maturedInvestment({ scenario: "buffer" });
    const sup = await createAdminWith(["super_admin"]);
    const bare = { headers: bareAuthHeaderFor(sup.user.id, { roles: ["super_admin"] }) };
    const refused = await request(app).post(`/admin/maturity/investments/${m.investment.id}/settlement`).set(bare.headers).send({});
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await prisma.maturitySettlement.count()).toBe(0);

    const done = await settlementApi.raise(sup, m.investment.id);
    expect(done.status).toBe(201);
    expect(done.body.settlement.status).toBe("settled");
    expect(await investorBalance(m.investorProfile.id, "withdrawable")).toBe("100000.00");
    const request2 = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: done.body.approvalRequestId } });
    expect(request2).toMatchObject({ status: "approved", directBySuperAdmin: true, maker: sup.user.id });
    await everythingStillAddsUp();
  });
});

describe("what is recorded", () => {
  it("audits the raise and the settlement with ids and amounts, never the reason; the admin-only reason is on the settlement but not in the approval's remarks", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const reason = "private-reason-for-the-deduction-97531";
    const advance = (await returnFigures(m.investment.id)).advance;
    const settlement = await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: money(advance).div(4).toFixed(2), reason });
    const audits = await prisma.auditLog.findMany({ where: { entityId: settlement.id, action: { in: ["maturity_settled", "maturity_settlement_raised"] } } });
    expect(audits.map((a) => a.action).sort()).toEqual(["maturity_settled", "maturity_settlement_raised"]);
    for (const a of await prisma.auditLog.findMany({ where: { entityId: settlement.id } })) expect(String(a.details)).not.toContain(reason);
    expect(audits.every((a) => !String(a.details).includes(reason))).toBe(true);
    expect(audits.find((a) => a.action === "maturity_settled")!.actor).toBe(m.checker.user.id);
    expect(audits.find((a) => a.action === "maturity_settlement_raised")!.actor).toBe(m.maker.user.id);
    const approval = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "maturity_settlement", entityId: settlement.id } });
    expect(JSON.stringify(approval)).not.toContain(reason);
    const ledger = await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: settlement.id } });
    expect(JSON.stringify(ledger)).not.toContain(reason);
    // The approver, though, is shown it.
    const detail = await request(app).get(`/admin/approvals/${approval.id}`).set(m.checker.headers);
    expect(JSON.stringify(detail.body)).toContain(reason);
  });

  it("every ledger remark is plain words: no constant names or raw statuses", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const advance = money((await returnFigures(m.investment.id)).advance);
    const settlement = await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: advance.div(2).toFixed(2), reason: "Partly recoverable" });
    const remarks = (await prisma.ledgerTransaction.findMany({ where: { sourceType: "settlement", sourceId: settlement.id } })).map((t) => t.remarks ?? "");
    expect(remarks).toHaveLength(2);
    for (const text of remarks) {
      expect(text).not.toMatch(/locked_principal|profit_buffer|payout_advance|bricketx_|withdrawable|_/);
      expect(text.length).toBeGreaterThan(30);
    }
  });
});
