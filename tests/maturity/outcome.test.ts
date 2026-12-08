import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { maturityOutcomeOf, type OutcomeRow } from "../../src/maturity/outcome";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { approvedWithdrawal, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";

// What became of the money of an investment that reached its maturity date: withdrawn, reinvested or partial; null otherwise (and for an early exit,
// which maturityKind says). Reinvested and partial are proved with the real reinvestment flow in reinvestment.test.ts; an early exit's null in earlyExit.test.ts.

const D = (v: string) => new Prisma.Decimal(v);
const row = (overrides: Partial<OutcomeRow> = {}): OutcomeRow => ({
  status: "matured",
  originalMaturityDate: null,
  settlements: [{ amountDue: D("100000"), withdrawals: [] }],
  maturityRequests: [],
  ...overrides,
});

describe("maturityOutcomeOf: the rule", () => {
  it("is the whole amount due paid, reinvested, or made up of both - and nothing before that", () => {
    expect(maturityOutcomeOf(row({ settlements: [{ amountDue: D("100000"), withdrawals: [{ amount: D("100000") }] }] }))).toBe("withdrawn");
    expect(maturityOutcomeOf(row({ maturityRequests: [{ planAmount: D("100000") }] }))).toBe("reinvested");
    expect(maturityOutcomeOf(row({ settlements: [{ amountDue: D("100000"), withdrawals: [{ amount: D("40000") }] }], maturityRequests: [{ planAmount: D("60000") }] }))).toBe("partial");
    // Only part dealt with, or nothing yet.
    expect(maturityOutcomeOf(row({ settlements: [{ amountDue: D("100000"), withdrawals: [{ amount: D("40000") }] }] }))).toBeNull();
    expect(maturityOutcomeOf(row({ maturityRequests: [{ planAmount: D("60000") }] }))).toBeNull();
    expect(maturityOutcomeOf(row())).toBeNull();
  });

  it("is null while running, when nothing was settled, and for an early exit", () => {
    const paid = { settlements: [{ amountDue: D("100000"), withdrawals: [{ amount: D("100000") }] }] };
    expect(maturityOutcomeOf(row({ ...paid, status: "active" }))).toBeNull();
    expect(maturityOutcomeOf(row({ ...paid, settlements: [] }))).toBeNull();
    expect(maturityOutcomeOf(row({ ...paid, originalMaturityDate: new Date("2029-01-01T00:00:00Z") }))).toBeNull();
    expect(maturityOutcomeOf(row({ ...paid, status: "withdrawn" }))).toBe("withdrawn"); // closed out: still the outcome
  });
});

describe("the outcome on the investor's investment and portfolio row", () => {
  const headers = (userId: string) => authHeaderFor(userId);
  const outcomes = async (userId: string, investmentId: string) => {
    const one = (await request(app).get(`/investments/${investmentId}`).set(headers(userId))).body.investment;
    const listed = (await request(app).get("/investments").set(headers(userId))).body.investments.find((i: { id: string }) => i.id === investmentId);
    const portfolio = (await request(app).get("/portfolio").set(headers(userId))).body.investments.find((i: { id: string }) => i.id === investmentId);
    return { one: one.maturityOutcome, listed: listed.maturityOutcome, portfolio: portfolio.maturityOutcome, into: [one.reinvestedIntoInvestmentId, portfolio.reinvestedIntoInvestmentId] };
  };

  it("is null while it is running or settling, withdrawn once all of it is paid, and null again if the bank sends the payment back", async () => {
    const m = await settledInvestment({ scenario: "none" });
    expect(await outcomes(m.user.id, m.investment.id)).toEqual({ one: null, listed: null, portfolio: null, into: [null, null] });

    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    expect((await outcomes(m.user.id, m.investment.id)).one).toBeNull(); // on its way is not paid

    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect(await outcomes(m.user.id, m.investment.id)).toEqual({ one: "withdrawn", listed: "withdrawn", portfolio: "withdrawn", into: [null, null] });

    await withdrawalSettlement(withdrawal.id, "payout.transfer.failed", "Account closed");
    expect((await outcomes(m.user.id, m.investment.id)).one).toBeNull();
  });

  it("is the owner's alone: someone else cannot read the investment, and their portfolio does not contain it", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");

    const stranger = await createUser();
    expect((await request(app).get(`/investments/${m.investment.id}`).set(headers(stranger.user.id))).status).toBe(404);
    const theirs = (await request(app).get("/portfolio").set(headers(stranger.user.id))).body;
    expect(theirs.investments).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain(m.investment.id);
  });

  it("names no amount, account or admin: only the one word", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    const body = (await request(app).get(`/investments/${m.investment.id}`).set(headers(m.user.id))).body.investment;
    expect(Object.keys(body)).toContain("maturityOutcome");
    expect(body.maturityOutcome).toBe("withdrawn");
    expect(JSON.stringify(body)).not.toMatch(/withdrawal|paidOut|planAmount|settlement/i);
  });
});

describe("totals.counts counts every investment past draft in exactly one bucket", () => {
  it("active, matured, in progress and closed (withdrawn, cancelled, funding reversed) add up to the rows", async () => {
    const m = await settledInvestment({ scenario: "none" }); // matured
    const investorId = m.investorProfile.id;
    const category = await createCategory();
    const other = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const make = (status: string, principal: string) => createTestInvestment({ investorId, packageId: other.package.id, principal, status: status as never });
    await make("active", "10000.00");
    await make("pending_funding", "11000.00");
    await make("docs_signed", "12000.00");
    await make("withdrawn", "13000.00");
    await make("cancelled", "14000.00");
    await make("funding_reversed", "15000.00");
    await make("draft", "16000.00"); // a draft is not part of the portfolio

    const body = (await request(app).get("/portfolio").set(authHeaderFor(m.user.id))).body;
    expect(body.totals.counts).toEqual({ active: 1, matured: 1, inProgress: 2, closed: 3 });
    const { active, matured, inProgress, closed } = body.totals.counts;
    expect(active + matured + inProgress + closed).toBe(body.investments.length);
    expect(body.investments).toHaveLength(7);
  });
});
