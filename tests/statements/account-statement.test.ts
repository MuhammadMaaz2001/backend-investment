import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getObjectBytes } from "../../src/lib/s3";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { getRedis } from "../../src/lib/redis";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createApprovedInvestor } from "../factories/users";
import { createAdminWith, overpaymentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";

// The account statement: cash entries only, built from ledger postings, so what it totals is what the ledger holds for
// the same days. Every total is compared with a figure summed straight from ledger_postings by a separate query.

const asInvestor = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const today = () => new Date(`${iso(new Date())}T00:00:00Z`);
/** A window around "now", because the entries the real flows write are dated when they were written. */
const aroundNow = () => ({ from: iso(addDays(today(), -1)), to: iso(addDays(today(), 1)) });

function statement(userId: string, body: Record<string, unknown>) {
  return request(app).post("/statements").set(asInvestor(userId)).send(body);
}

/** What the ledger holds: the sum of one kind of posting on one account, for transactions of one type in the window. */
async function ledgerSum(args: { ownerType: "investor" | "platform"; ownerId: string; accountType: string; direction: "debit" | "credit"; txType: string; from: string; to: string; sourceIds?: string[] }) {
  const rows = await prisma.ledgerPosting.aggregate({
    _sum: { amount: true },
    where: {
      direction: args.direction,
      account: { ownerType: args.ownerType, ownerId: args.ownerId, accountType: args.accountType as never },
      transaction: {
        type: args.txType,
        transactionDate: { gte: new Date(`${args.from}T00:00:00Z`), lt: addDays(new Date(`${args.to}T00:00:00Z`), 1) },
        ...(args.sourceIds ? { sourceId: { in: args.sourceIds } } : {}),
      },
    },
  });
  return (rows._sum.amount ?? new Prisma.Decimal(0)).toFixed(2);
}

async function pdfOf(statementId: string) {
  const row = await prisma.statement.findUniqueOrThrow({ where: { id: statementId } });
  const bytes = await getObjectBytes(row.fileKey);
  return { row, bytes, text: (await extractPdfText(bytes)).join("\n") };
}

describe("an account statement for a date range", () => {
  it("deposit, activation and refund of an overpaid investment: the totals are the ledger's and they add up", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00", amount: 50500 });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, overpaymentRefundBody(a.investment.id));
    expect(await sendApprovedRefunds()).toBe(1);
    const window = aroundNow();
    const rfid = (await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id } })).investorRfid!;
    expect(rfid).toMatch(/^BX-RFID-\d{6}$/);

    const res = await statement(a.user.id, window);
    expect(res.status).toBe(201);
    expect(res.body.totals).toEqual({
      deposits: "50500.00",
      depositsReversed: "0.00",
      chargesCovered: "0.00",
      deployed: "50000.00",
      refunds: "500.00",
      refundsReturned: "0.00",
      payouts: "0.00",
      payoutsReturned: "0.00",
      capitalNet: "0.00", // 50,500 in, 50,000 deployed, 500 refunded
      payoutsNet: "0.00",
      withdrawals: "0.00",
      withdrawalsReturned: "0.00",
      withdrawalsNet: "0.00",
    });

    // each total equals a separate sum over the ledger's own postings for the same days
    const investorId = a.investorProfile.id;
    expect(res.body.totals.deposits).toBe(await ledgerSum({ ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", direction: "debit", txType: "deposit_received", ...window }));
    expect(res.body.totals.deployed).toBe(await ledgerSum({ ownerType: "investor", ownerId: investorId, accountType: "locked_principal", direction: "credit", txType: "investment_activation", ...window }));
    expect(res.body.totals.refunds).toBe(await ledgerSum({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "credit", txType: "refund_sent", sourceIds: [refundId], ...window }));
    await expectLedgerConsistent();

    // the PDF: the investor's RFID, the lines, and the same totals; stored privately and hashed
    const { row, bytes, text } = await pdfOf(res.body.statement.id);
    expect(row).toMatchObject({ kind: "transaction_ledger", investorId, investmentId: null, payoutId: null });
    expect(row.contentHash).toBe(sha256(bytes));
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    for (const id of [row.id, investorId, a.investment.id, a.user.id]) expect(row.fileKey).not.toContain(id);
    expect(await assertEmbeddedFontsAreIntact(bytes)).toBe(3);
    expect(text).toContain("Account Statement");
    expect(text).toContain(rfid);
    for (const line of ["Deposit received", "USD 50,500.00", "Capital deployed into your investment", "-USD 50,000.00", "Refund sent to you", "-USD 500.00", a.investment.internalRef]) expect(text).toContain(line);
    expect(text).not.toMatch(/profit period|buffer|the company's share|split/i);
  });

  it("shows the bank charges the company covered as their own line, so deposit, charges and activation add up", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00", amount: 49990 });
    const window = aroundNow();
    const res = await statement(a.user.id, window);
    expect(res.status).toBe(201);
    expect(res.body.totals).toMatchObject({ deposits: "49990.00", chargesCovered: "10.00", deployed: "50000.00", capitalNet: "0.00" });
    expect(res.body.totals.chargesCovered).toBe(await ledgerSum({ ownerType: "investor", ownerId: a.investorProfile.id, accountType: "pending_deposit", direction: "debit", txType: "shortfall_absorbed", ...window }));
    const { text } = await pdfOf(res.body.statement.id);
    expect(text).toContain("Bank charges covered by the company");
    expect(text).toContain("USD 10.00");
    // the line is the investor's own cash entry; the company's cost (the bank fee entry) is not on the statement
    expect(text).not.toMatch(/bank fee|expense/i);
  });

  it("lists payouts paid, and a return would net them off; the totals are the ledger's", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    const batch = await approvedBatch(s);
    expect(await sendApproved()).toBe(1);
    await settlement(batch.lines[0].id, "payout.transfer.paid");
    const window = aroundNow();
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).netAmount.toFixed(2);

    const res = await statement(s.investor.user.id, window);
    expect(res.body.totals).toMatchObject({ payouts: net, payoutsReturned: "0.00", payoutsNet: net, deposits: "0.00", capitalNet: "0.00" });
    expect(res.body.totals.payouts).toBe(await ledgerSum({ ownerType: "investor", ownerId: s.investor.investorProfile.id, accountType: "profit_payable", direction: "debit", txType: "payout_paid", ...window }));
    const { text } = await pdfOf(res.body.statement.id);
    expect(text).toContain("Payout paid to you");
    expect(text).toContain(s.investor.investment.internalRef);
    expect(text).not.toMatch(/accrued|buffer|floor|the company's share/i);
  });

  it("nets a payout the bank took back: the return is its own line and the net is zero", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    const batch = await approvedBatch(s);
    expect(await sendApproved()).toBe(1);
    await settlement(batch.lines[0].id, "payout.transfer.paid");
    await settlement(batch.lines[0].id, "payout.transfer.failed", { failureReason: "Account closed", eventId: "evt_return_1" });
    const window = aroundNow();
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).netAmount.toFixed(2);

    const res = await statement(s.investor.user.id, window);
    expect(res.body.totals).toMatchObject({ payouts: net, payoutsReturned: net, payoutsNet: "0.00" });
    expect(res.body.totals.payoutsReturned).toBe(await ledgerSum({ ownerType: "investor", ownerId: s.investor.investorProfile.id, accountType: "profit_payable", direction: "credit", txType: "payout_returned", ...window }));
    const { text } = await pdfOf(res.body.statement.id);
    expect(text).toContain("Payout returned by the bank");
    expect(text).toContain(`-USD ${Number(net).toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
  });

  it("covers only the days asked for, and only the investment asked for", async () => {
    const a = await createRealActivatedInvestment({ principal: "50000.00" });
    const past = await statement(a.user.id, { from: "2020-01-01", to: "2020-12-31" });
    expect(past.status).toBe(201);
    expect(past.body.totals).toMatchObject({ deposits: "0.00", deployed: "0.00", capitalNet: "0.00", payouts: "0.00" });
    expect((await pdfOf(past.body.statement.id)).text).toContain("There are no entries of this kind in this period.");

    // the same day, today only, finds the entries; the day after today finds none
    expect((await statement(a.user.id, { from: iso(today()), to: iso(today()) })).body.totals.deposits).toBe("50000.00");
    expect((await statement(a.user.id, { from: iso(addDays(today(), 1)), to: iso(addDays(today(), 2)) })).body.totals.deposits).toBe("0.00");

    // two investments: one asked for, one not
    const second = await createRealActivatedInvestment({ principal: "60000.00" });
    const both = await createApprovedInvestor({ fullName: "Unrelated Person" });
    expect(both.user.id).not.toBe(a.user.id);
    const one = await statement(a.user.id, { ...aroundNow(), investmentId: a.investment.id });
    expect(one.status).toBe(201);
    expect(one.body.statement).toMatchObject({ investmentId: a.investment.id, internalRef: a.investment.internalRef });
    expect(one.body.totals.deposits).toBe("50000.00");
    expect((await pdfOf(one.body.statement.id)).text).not.toContain(second.investment.internalRef);
  });
});

describe("limits", () => {
  it("refuses a range over five years, a range the wrong way round and a bad date, in plain words", async () => {
    const a = await createRealActivatedInvestment();
    const tooLong = await statement(a.user.id, { from: "2020-01-01", to: "2025-01-02" });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.error?.message ?? tooLong.body.message).toBe("A statement can cover at most 5 years. Please choose a shorter range.");
    expect((await statement(a.user.id, { from: "2020-01-01", to: "2025-01-01" })).status).toBe(201); // exactly five years is allowed

    const backwards = await statement(a.user.id, { from: "2026-02-01", to: "2026-01-01" });
    expect(backwards.status).toBe(422);
    expect(backwards.body.error?.message ?? backwards.body.message).toBe("The start date must be on or before the end date.");
    for (const bad of [{ from: "01/02/2026", to: "2026-03-01" }, { from: "2026-02-30", to: "2026-03-01" }, { to: "2026-03-01" }, { from: "2026-01-01", to: "2026-02-01", investmentId: "nope" }]) {
      expect((await statement(a.user.id, bad)).status).toBe(422);
    }
  });

  it("allows ten an hour per investor and answers the eleventh with a plain 429; refused requests cost nothing", async () => {
    const a = await createRealActivatedInvestment();
    const b = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    for (let i = 0; i < 5; i += 1) expect((await statement(a.user.id, { from: "2026-02-01", to: "2026-01-01" })).status).toBe(422); // not counted
    for (let i = 0; i < 10; i += 1) expect((await statement(a.user.id, aroundNow())).status).toBe(201);
    const eleventh = await statement(a.user.id, aroundNow());
    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers["retry-after"])).toBeGreaterThan(3500); // the rest of the hour
    expect(Number(eleventh.headers["retry-after"])).toBeLessThanOrEqual(3600);
    expect(eleventh.body.error?.message ?? eleventh.body.message).toBe("You have asked for statements too many times in the last hour. Please try again later.");
    expect(await prisma.statement.count({ where: { investorId: a.investorProfile.id } })).toBe(10);
    expect(await getRedis().ttl(`statement_requests:${a.investorProfile.id}`)).toBeGreaterThan(0);

    // the limit is the investor's own: someone else is unaffected
    expect((await statement(b.user.id, aroundNow())).status).toBe(201);
  }, 60_000);
});

describe("ownership", () => {
  it("another investor's investment is a 404 and uses no request; their statements are not listed or downloadable", async () => {
    const a = await createRealActivatedInvestment();
    const mine = await statement(a.user.id, aroundNow());
    const b = await createApprovedInvestor({ fullName: "Bola Adeyemi" });

    const foreign = await statement(b.user.id, { ...aroundNow(), investmentId: a.investment.id });
    const missing = await statement(b.user.id, { ...aroundNow(), investmentId: "00000000-0000-4000-8000-000000000000" });
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(await prisma.statement.count({ where: { investorId: b.investorProfile.id } })).toBe(0);
    expect(await getRedis().get(`statement_requests:${b.investorProfile.id}`)).toBeNull();

    // an investor with nothing of their own gets a statement of nothing - never someone else's entries
    const empty = await statement(b.user.id, aroundNow());
    expect(empty.status).toBe(201);
    expect(empty.body.totals).toMatchObject({ deposits: "0.00", deployed: "0.00" });

    expect((await request(app).get("/statements").set(asInvestor(b.user.id))).body.statements.map((s: { id: string }) => s.id)).toEqual([empty.body.statement.id]);
    for (const url of [`/statements/${mine.body.statement.id}/download`, `/documents/statement/${mine.body.statement.id}/download`]) {
      expect((await request(app).get(url).set(asInvestor(b.user.id))).status, url).toBe(404);
    }
    expect((await request(app).post("/statements").send(aroundNow())).status).toBe(401);
    expect((await request(app).get(`/statements/${mine.body.statement.id}/download`)).status).toBe(401);
  });

  it("the owner downloads it with a link that works for a minute", async () => {
    const a = await createRealActivatedInvestment();
    const made = await statement(a.user.id, aroundNow());
    const listed = await request(app).get("/statements").set(asInvestor(a.user.id));
    expect(listed.body.statements).toHaveLength(1);
    expect(listed.body.statements[0]).toMatchObject({ id: made.body.statement.id, kind: "statement", title: "Account statement" });

    for (const url of [`/statements/${made.body.statement.id}/download`, `/documents/statement/${made.body.statement.id}/download`]) {
      const res = await request(app).get(url).set(asInvestor(a.user.id));
      expect(res.status, url).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(new URL(res.body.url).searchParams.get("X-Amz-Expires")).toBe("60");
      const bytes = Buffer.from(await (await fetch(res.body.url)).arrayBuffer());
      expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
      expect(sha256(bytes)).toBe((await prisma.statement.findUniqueOrThrow({ where: { id: made.body.statement.id } })).contentHash);
    }
    const docs = await request(app).get("/documents").set(asInvestor(a.user.id));
    expect(docs.body.documents.map((d: { kind: string }) => d.kind)).toContain("statement");
  });
});
