import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getObjectBytes } from "../../src/lib/s3";
import { getStatementsQueue, maturityStatementJobId, runStatementsSweep } from "../../src/jobs/statements";
import { findMaturityStatementsMissing, generateMaturityStatement } from "../../src/statements/maturity";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { createApprovedInvestor } from "../factories/users";
import { approvedWithdrawal, payFinalPayout, returnFigures, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";

// The maturity statement: what the investor put in, what they were paid, ONE total of deductions, and what was paid or reinvested, all read
// from the ledger, written once, when the investment is closed out and its payouts are paid, whichever comes last.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);
const fmt = (v: string | Prisma.Decimal) => {
  const [whole, fraction] = money(v).toFixed(2).split(".");
  return `USD ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
};

type Settled = Awaited<ReturnType<typeof settledInvestment>>;

async function withdrawAndPay(m: Settled) {
  const { withdrawal } = await approvedWithdrawal(m);
  await sendQueued();
  await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
  return prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } });
}

describe("when it is written", () => {
  it("not while a payout is still on its way, and then as soon as the last thing is done, whichever it is; the paying events queue it after they commit", async () => {
    const m = await settledInvestment({ scenario: "none" });
    // The withdrawal is paid first: the principal is dealt with, but the final payout has not been built or paid, so the investment is not closed.
    const withdrawal = await withdrawAndPay(m);
    expect(withdrawal.status).toBe("paid");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).status).toBe("matured");
    expect(await generateMaturityStatement(m.investment.id)).toBe("not_ready");
    expect(await prisma.statement.count({ where: { kind: "maturity" } })).toBe(0);

    // The final payout settles last: that closes the investment out and asks for the statement, after its own transaction has committed.
    const payout = await payFinalPayout(m);
    expect(payout.status).toBe("paid");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).status).toBe("withdrawn");
    expect((await getStatementsQueue().getJob(maturityStatementJobId(m.investment.id)))?.name).toBe("maturity");
    expect(await generateMaturityStatement(m.investment.id)).toBe("created");
    expect(await generateMaturityStatement(m.investment.id)).toBe("exists");
    expect(await prisma.statement.count({ where: { kind: "maturity", investmentId: m.investment.id } })).toBe(1);
  });

  it("nothing for an investment that is not closed out; the sweep finds a closed-out one that was missed and hands it to the job", async () => {
    const open = await settledInvestment({ scenario: "none" });
    expect(await generateMaturityStatement(open.investment.id)).toBe("not_ready");

    const m = await settledInvestment({ scenario: "none" });
    await payFinalPayout(m);
    await withdrawAndPay(m);
    expect((await findMaturityStatementsMissing()).map((r) => r.id)).toContain(m.investment.id);
    expect(await runStatementsSweep()).toBeGreaterThanOrEqual(1);
    expect((await getStatementsQueue().getJob(maturityStatementJobId(m.investment.id)))?.data).toEqual({ investmentId: m.investment.id });
    expect(await generateMaturityStatement(m.investment.id)).toBe("created");
    expect((await findMaturityStatementsMissing()).map((r) => r.id)).not.toContain(m.investment.id);
  });
});

describe("what it says", () => {
  it("is private and hashed, equals the ledger, shows deductions as one total, and names nothing of the returns engine or why", async () => {
    const reason = "private-reason-for-the-deduction-in-the-statement-70707";
    const m = await settledInvestment({ scenario: "advance", settlement: { advanceDeduction: "123.45", reason } });
    const advance = (await returnFigures(m.investment.id)).advance;
    const payout = await payFinalPayout(m);
    const withdrawal = await withdrawAndPay(m);
    const rfid = (await prisma.investorProfile.findUniqueOrThrow({ where: { id: m.investorProfile.id } })).investorRfid!;
    expect(await generateMaturityStatement(m.investment.id)).toBe("created");

    const row = await prisma.statement.findFirstOrThrow({ where: { kind: "maturity", investmentId: m.investment.id } });
    expect(row.investorId).toBe(m.investorProfile.id);
    expect(row.periodStart.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(row.periodEnd.toISOString().slice(0, 10)).toBe("2026-07-01");
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    for (const id of [m.investment.id, m.investorProfile.id, row.id]) expect(row.fileKey).not.toContain(id);
    const bytes = await getObjectBytes(row.fileKey);
    expect(row.contentHash).toBe(sha256(bytes));
    await assertEmbeddedFontsAreIntact(bytes);

    const text = (await extractPdfText(bytes)).join(" | ");
    const due = money("100000").minus("123.45");
    expect(text).toContain("Maturity Statement");
    expect(text).toContain("Matured on");
    expect(text).not.toContain("Original maturity date"); // only an early exit moved the date
    expect(text).toContain(m.investment.internalRef);
    expect(text).toContain(rfid);
    expect(text).toContain(fmt("100000")); // principal invested
    expect(text).toContain(fmt("123.45")); // deductions: one total
    expect(text).toContain(fmt(due)); // paid to the bank
    expect(text).toContain(fmt(payout.netAmount)); // payouts received
    expect(withdrawal.amount.toFixed(2)).toBe(due.toFixed(2));
    expect(text).not.toMatch(/buffer|advance|funding|company share|company's share|written off|split|floor|cap\b/i);
    expect(text).not.toContain(reason);
    expect(text).not.toContain(fmt(advance));

    // The notice is a bell entry that links to the document, with no amount and no email.
    const rows = await prisma.notification.findMany({ where: { userId: m.user.id, type: "investor.statement_ready", payload: { path: ["statementId"], equals: row.id } } });
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["in_app", "sent"]]);
  });
});

describe("who sees it", () => {
  it("is in the investor's documents and downloadable by them alone; anyone else gets a 404", async () => {
    const m = await settledInvestment({ scenario: "none" });
    await payFinalPayout(m);
    await withdrawAndPay(m);
    await generateMaturityStatement(m.investment.id);
    const row = await prisma.statement.findFirstOrThrow({ where: { kind: "maturity", investmentId: m.investment.id } });
    const mine = authHeaderFor(m.user.id);

    const list = await request(app).get("/documents").set(mine);
    expect(list.body.documents.find((d: { id: string }) => d.id === row.id)).toMatchObject({ kind: "maturity_statement", title: "Maturity statement", investmentId: m.investment.id, internalRef: m.investment.internalRef, periodStart: "2026-01-01", periodEnd: "2026-07-01" });
    expect(JSON.stringify(list.body)).not.toContain(row.fileKey);

    const link = await request(app).get(`/documents/maturity_statement/${row.id}/download`).set(mine);
    expect(link.status).toBe(200);
    expect(link.body.filename).toBe(`Investment-Portal-maturity-statement-${m.investment.internalRef}.pdf`);
    expect(link.body.expiresInSeconds).toBeLessThanOrEqual(60);
    expect((await fetch(link.body.url)).status).toBe(200);

    const stranger = await createApprovedInvestor();
    expect((await request(app).get(`/documents/maturity_statement/${row.id}/download`).set(authHeaderFor(stranger.user.id))).status).toBe(404);
    expect((await request(app).get("/documents").set(authHeaderFor(stranger.user.id))).body.documents).toEqual([]);
    expect((await request(app).get(`/documents/statement/${row.id}/download`).set(mine)).status).toBe(404); // not that kind
    expect((await request(app).get(`/documents/maturity_statement/${row.id}/download`)).status).toBe(401);
  });

  it("the account statement lists the principal withdrawn to the bank as cash out, and its total equals the ledger's", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const withdrawal = await withdrawAndPay(m);
    const todayIso = new Date().toISOString().slice(0, 10);
    const res = await request(app).post("/statements").set(authHeaderFor(m.user.id)).send({ from: todayIso, to: todayIso });
    expect(res.status).toBe(201);
    expect(res.body.totals).toMatchObject({ withdrawals: withdrawal.amount.toFixed(2), withdrawalsReturned: "0.00", withdrawalsNet: withdrawal.amount.toFixed(2) });
    const ledger = await prisma.ledgerPosting.aggregate({
      where: { direction: "debit", account: { ownerType: "investor", ownerId: m.investorProfile.id, accountType: "pending_withdrawal" }, transaction: { type: "withdrawal_paid", sourceId: withdrawal.id } },
      _sum: { amount: true },
    });
    expect(ledger._sum.amount!.toFixed(2)).toBe(res.body.totals.withdrawals);
    const row = await prisma.statement.findFirstOrThrow({ where: { kind: "transaction_ledger", investorId: m.investorProfile.id } });
    const text = (await extractPdfText(await getObjectBytes(row.fileKey))).join(" | ");
    expect(text).toContain("Principal withdrawn to your bank");
    expect(text).toContain(fmt(withdrawal.amount));
  });
});
