import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { createMonthlyReports } from "../../src/reports/service";
import { expectNothingSensitive } from "../helpers/reportScan";
import { INVESTOR_BANK, createAdminWith, createUnmatchedDeposit, raiseAndApprove, reconciliationRefundBody, sendApprovedRefunds } from "../factories/refunds";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";
import { agentInvestorScenario, createAgent, earlyExit, seedTiers } from "../factories/agents";
import { approvedWithdrawal, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";
import { figure, madeReport, reportApi, sheetRows, thisMonth, today, workbookOf } from "../factories/reports";

// The ledger export (Slice 7.6): every posting of the period, the totals and a trial balance, all from postings; on demand only.

const SENDER_IBAN = "GB82WEST12345698765432";
const SENDER_ACCOUNT_NUMBER = "55566677";
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const LONG_NUMBER = /(?<![0-9A-Za-z-])\d{8,}(?![0-9A-Za-z])/;
// A whole UUID (also one prefixed like "dep_<uuid>") is an id, not an account number, though its first group is eight digits about 2% of the
// time. Only complete UUIDs are taken out before LONG_NUMBER looks; every other run of digits is still checked.
const UUID = /(?<![0-9A-Za-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9A-Za-z])/gi;
const withoutIds = (text: string) => text.replace(UUID, "<id>");
// The scenarios date some entries early in 2026 (a profit period, a maturity): a window of the longest period a report covers, ending today.
const FROM = new Date(Date.now() - 364 * 86_400_000).toISOString().slice(0, 10);

/** Money moved every way the platform moves it: deposits and activation, profit and a payout, a settlement and a withdrawal, a refund to an account an
 * admin typed in, a commission accrued and taken back. */
async function everyKindOfMoney() {
  const payout = await dueQuarterScenario({ principal: "100000.00" });
  const batch = await approvedBatch(payout);
  await sendApproved();
  await settlement(batch.lines[0].id, "payout.transfer.paid");

  const matured = await settledInvestment({ fullName: "Bola Adeyemi", principal: "60000.00" });
  const { withdrawal } = await approvedWithdrawal(matured);
  await sendQueued();
  await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");

  const { reconciliation } = await createUnmatchedDeposit({ payerName: "Jane Q Sender", amount: 4321.0 });
  const bankAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: SENDER_IBAN, accountNumber: SENDER_ACCOUNT_NUMBER, swiftBic: "BARCGB22" };
  await raiseAndApprove(await createAdminWith(["finance_admin"]), await createAdminWith(["admin"]), reconciliationRefundBody(reconciliation.id, { bankAccount }));
  await sendApprovedRefunds();

  await seedTiers();
  const agent = await createAgent({ name: "Ngozi Eze" });
  const s = await agentInvestorScenario(agent, { fullName: "Chika Obi" });
  const inv = await s.activate("300000.00");
  await earlyExit(inv.id);
  return { payout, matured, agent, s };
}

describe("the ledger export", () => {
  it("lists every posting of the period with its owner and source, balances, and its trial balance closes on the ledger's balances; nothing sensitive", async () => {
    const m = await everyKindOfMoney();
    const { id } = await madeReport({ kind: "ledger_export", from: FROM, to: today() });
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By type", "Trial balance", "Postings"]);
    expect((wb.getWorksheet("Postings")!.getRow(1).values as unknown[]).slice(1)).toEqual([
      "Transaction date", "Transaction", "Type", "Reference", "Source", "Made by", "Checked by", "Remarks", "Owner type", "Owner", "Account", "Debit", "Credit", "Posted at",
    ]);
    expect((wb.getWorksheet("Trial balance")!.getRow(1).values as unknown[]).slice(1)).toEqual(["Owner", "Account", "Opening balance", "Debits", "Credits", "Closing balance"]);

    const inMonth = await prisma.ledgerPosting.count({ where: { transaction: { transactionDate: { gte: new Date(`${FROM}T00:00:00Z`) } } } });
    expect(inMonth).toBe(await prisma.ledgerPosting.count()); // the window holds every posting there is
    const postings = sheetRows(wb, "Postings");
    expect(postings).toHaveLength(inMonth);
    expect(figure(wb, "Summary", "Postings", "Count")).toBe(inMonth);
    expect(figure(wb, "Summary", "Total debits")).toBe(figure(wb, "Summary", "Total credits"));
    expect(figure(wb, "Summary", "Difference (debits less credits)")).toBe(0);
    expect(figure(wb, "Summary", "Transactions that do not balance", "Count")).toBe(0);

    // Each investor posting names the investor with their RFID; an investment's posting names the investment.
    const rfid = (await prisma.investorProfile.findUniqueOrThrow({ where: { id: m.s.investor.investorProfile.id } })).investorRfid!;
    const chika = postings.find((p) => p.Owner === `Chika Obi (${rfid})`);
    expect(chika).toBeDefined();
    expect(postings.some((p) => p.Owner === "Company")).toBe(true);
    expect(postings.some((p) => p.Owner === `Ngozi Eze (${m.agent.agent.agentCode})`)).toBe(true);
    expect(postings.some((p) => String(p.Source).startsWith("Investment "))).toBe(true);

    // The trial balance's closing equals the ledger's stored balances (the window holds every posting there is).
    const aum = await computeAum();
    const locked = sheetRows(wb, "Trial balance").find((r) => r.Owner === "Investor" && r.Account === "Locked principal")!;
    expect(Number(locked["Closing balance"])).toBe(Number(aum.capitalLocked.amount));
    expect(Number(locked["Opening balance"])).toBe(0);

    const emails = (await prisma.user.findMany({ select: { email: true } })).map((u) => u.email);
    await expectNothingSensitive(id, [SENDER_IBAN, SENDER_ACCOUNT_NUMBER, INVESTOR_BANK.iban, ...emails]);
  });

  it("no ledger remark carries an email address or an account number, whichever way money moved", async () => {
    await everyKindOfMoney();
    const remarks = (await prisma.ledgerTransaction.findMany({ select: { type: true, remarks: true } })).filter((t) => t.remarks);
    expect(remarks.length).toBeGreaterThan(5);
    expect(new Set(remarks.map((r) => r.type)).size).toBeGreaterThan(5);
    const emails = (await prisma.user.findMany({ select: { email: true } })).map((u) => u.email);
    for (const { type, remarks: text } of remarks) {
      expect(text, type).not.toMatch(EMAIL);
      expect(text, type).not.toMatch(IBAN);
      expect(withoutIds(text!), type).not.toMatch(LONG_NUMBER);
      for (const secret of [SENDER_IBAN, SENDER_ACCOUNT_NUMBER, INVESTOR_BANK.iban, ...emails]) expect(text, type).not.toContain(secret);
    }
  });

  it("the remark check ignores only whole ids: an account number is still caught, an id whose first group is all digits is not", () => {
    const id = "73321873-e41a-4aba-90b4-cf2ac64895ce";
    expect(withoutIds(`Deposit dep_${id} held in suspense`)).not.toMatch(LONG_NUMBER);
    expect(withoutIds(`Payment ${id} sent`)).not.toMatch(LONG_NUMBER);
    for (const leak of [`Refund to account ${SENDER_ACCOUNT_NUMBER}`, `Refund to acct_${SENDER_ACCOUNT_NUMBER}`, `Deposit dep_${id} from ${SENDER_ACCOUNT_NUMBER}`, `ref 73321873-e41a`]) {
      expect(withoutIds(leak), leak).toMatch(LONG_NUMBER);
    }
  });

  it("is on demand only: the monthly job does not make it; a compliance admin may not ask for it", async () => {
    const ids = await createMonthlyReports(new Date());
    expect(await prisma.report.count({ where: { id: { in: ids }, kind: { in: ["ledger_export", "audit_log_export"] } } })).toBe(0);
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await reportApi.request(compliance, { kind: "ledger_export", month: thisMonth() })).status).toBe(403);
  });
});
