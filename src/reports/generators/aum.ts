import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../../config/constants";
import { addDays, isoDay } from "../../payouts/cadence";
import { longDate, usd } from "../../statements/document";
import { balancesAsOf, fmt, money, totalOf } from "../ledgerAsOf";
import type { GeneratedReport, Sheet } from "../types";
import { BRAND } from "../../config/brand";

/**
 * AUM report: assets under management AS OF the end of a day, summed from ledger postings up to that moment (so a past month can be reproduced, which
 * the stored balances cannot do). The same identity the dashboard tests, term by term:
 *
 *   pool + advance  =  locked + accrued + payable + buffer + the company share + the company funding + withdrawable + pending withdrawal + commission payable
 *
 * Excel: the summary and the identity, by category, by package (locked principal), by investor, and the suspense account. PDF: the summary on one page.
 */

const ZERO = new Prisma.Decimal(0);

export async function generateAum(asOf: Date): Promise<GeneratedReport> {
  const rows = await balancesAsOf(asOf);
  const t = (o: Parameters<typeof totalOf>[1], a: Parameters<typeof totalOf>[2]) => totalOf(rows, o, a);

  const locked = t("investor", "locked_principal");
  const deployed = t("category", "category_allocation");
  const advance = t("investor", "payout_advance");
  const accrued = t("investor", "profit_accrued");
  const payable = t("investor", "profit_payable");
  const buffer = t("investor", "profit_buffer");
  const share = t("platform", "bricketx_share");
  const funding = t("platform", "bricketx_funding");
  const withdrawable = t("investor", "withdrawable");
  const pendingWithdrawal = t("investor", "pending_withdrawal");
  const commission = t("agent", "commission_payable");
  const left = deployed.plus(advance);
  const right = locked.plus(accrued).plus(payable).plus(buffer).plus(share).plus(funding).plus(withdrawable).plus(pendingWithdrawal).plus(commission);
  const difference = left.minus(right);
  const suspense = rows.find((r) => r.ownerType === "platform" && r.ownerId === PLATFORM_LEDGER_OWNER_ID && r.accountType === "suspense")?.balance ?? ZERO;

  const cutoff = addDays(asOf, 1);
  const categories = await prisma.category.findMany({ where: { id: { in: rows.filter((r) => r.ownerType === "category" && r.accountType === "category_allocation").map((r) => r.ownerId) } }, select: { id: true, name: true } });
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const byCategory = rows
    .filter((r) => r.ownerType === "category" && r.accountType === "category_allocation")
    .map((r) => ({ name: categoryName.get(r.ownerId) ?? "Unknown category", amount: r.balance }))
    .sort((a, b) => b.amount.comparedTo(a.amount) || a.name.localeCompare(b.name));

  const packageRows = await prisma.$queryRaw<{ name: string; amount: Prisma.Decimal }[]>`
    SELECT p.name AS name, SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END) AS amount
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    LEFT JOIN maturity_settlements ms ON lt.source_type = 'settlement' AND ms.id = lt.source_id
    JOIN investments i ON i.id = CASE WHEN lt.source_type = 'investment' THEN lt.source_id ELSE ms.investment_id END
    JOIN packages p ON p.id = i.package_id
    WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.currency = ${PLATFORM_CURRENCY} AND lt.transaction_date < ${cutoff}
    GROUP BY p.name`;
  const byPackage = packageRows.map((r) => ({ name: r.name, amount: new Prisma.Decimal(r.amount) })).filter((r) => !r.amount.isZero()).sort((a, b) => b.amount.comparedTo(a.amount) || a.name.localeCompare(b.name));

  const investorIds = [...new Set(rows.filter((r) => r.ownerType === "investor").map((r) => r.ownerId))];
  const investors = await prisma.investorProfile.findMany({ where: { id: { in: investorIds } }, select: { id: true, fullName: true, investorRfid: true } });
  const investorOf = new Map(investors.map((i) => [i.id, i]));
  const perInvestor = investorIds
    .map((id) => {
      const of = (type: Parameters<typeof totalOf>[2]) => rows.filter((r) => r.ownerType === "investor" && r.ownerId === id && r.accountType === type).reduce((s, r) => s.plus(r.balance), ZERO);
      return { id, locked: of("locked_principal"), accrued: of("profit_accrued"), payable: of("profit_payable"), withdrawable: of("withdrawable"), pendingWithdrawal: of("pending_withdrawal") };
    })
    .filter((r) => [r.locked, r.accrued, r.payable, r.withdrawable, r.pendingWithdrawal].some((v) => !v.isZero()))
    .sort((a, b) => b.locked.comparedTo(a.locked) || a.id.localeCompare(b.id));

  const asOfLabel = isoDay(asOf);
  const sheets: Sheet[] = [
    {
      name: "Summary",
      columns: [
        { header: "Measure", key: "measure", kind: "text", width: 56 },
        { header: "Amount (USD)", key: "amount", kind: "money" },
        { header: "Ledger account", key: "source", kind: "text", width: 40 },
      ],
      rows: [
        { measure: `As of the end of ${asOfLabel} (UTC)`, amount: null, source: "" },
        { measure: "Capital locked (investors)", amount: money(locked), source: "locked_principal, investors" },
        { measure: "Capital deployed (categories)", amount: money(deployed), source: "category_allocation, categories" },
        { measure: `${BRAND.companyLabel} advance outstanding`, amount: money(advance), source: "payout_advance, investors" },
        { measure: "Money held in suspense", amount: money(suspense), source: "suspense, platform" },
        { measure: "Difference between the two sides of the identity", amount: money(difference), source: difference.isZero() ? "reconciled" : "NOT reconciled" },
      ],
    },
    {
      name: "Identity",
      columns: [
        { header: "Side", key: "side", kind: "text", width: 12 },
        { header: "Term", key: "term", kind: "text", width: 44 },
        { header: "Amount (USD)", key: "amount", kind: "money" },
      ],
      rows: [
        { side: "Pool", term: "Capital deployed", amount: money(deployed) },
        { side: "Pool", term: "Payout advance", amount: money(advance) },
        { side: "Owed", term: "Capital locked", amount: money(locked) },
        { side: "Owed", term: "Profit accrued", amount: money(accrued) },
        { side: "Owed", term: "Profit payable", amount: money(payable) },
        { side: "Owed", term: "Profit buffer", amount: money(buffer) },
        { side: "Owed", term: `${BRAND.companyLabel} share`, amount: money(share) },
        { side: "Owed", term: `${BRAND.companyLabel} funding`, amount: money(funding) },
        { side: "Owed", term: "Withdrawable", amount: money(withdrawable) },
        { side: "Owed", term: "Pending withdrawal", amount: money(pendingWithdrawal) },
        { side: "Owed", term: "Commission payable", amount: money(commission) },
        { side: "Pool", term: "Total", amount: money(left) },
        { side: "Owed", term: "Total", amount: money(right) },
      ],
    },
    {
      name: "By category",
      columns: [
        { header: "Category", key: "name", kind: "text", width: 40 },
        { header: "Capital deployed (USD)", key: "amount", kind: "money" },
      ],
      rows: byCategory.map((c) => ({ name: c.name, amount: money(c.amount) })),
    },
    {
      name: "By package",
      columns: [
        { header: "Package", key: "name", kind: "text", width: 40 },
        { header: "Capital locked (USD)", key: "amount", kind: "money" },
      ],
      rows: byPackage.map((p) => ({ name: p.name, amount: money(p.amount) })),
    },
    {
      name: "By investor",
      detail: true,
      columns: [
        { header: "Investor", key: "name", kind: "text", width: 34 },
        { header: "RFID", key: "rfid", kind: "text", width: 18 },
        { header: "Capital locked", key: "locked", kind: "money" },
        { header: "Profit accrued", key: "accrued", kind: "money" },
        { header: "Profit payable", key: "payable", kind: "money" },
        { header: "Withdrawable", key: "withdrawable", kind: "money" },
        { header: "Pending withdrawal", key: "pending", kind: "money" },
      ],
      rows: perInvestor.map((r) => ({
        name: investorOf.get(r.id)?.fullName ?? "Unknown investor",
        rfid: investorOf.get(r.id)?.investorRfid ?? "",
        locked: money(r.locked),
        accrued: money(r.accrued),
        payable: money(r.payable),
        withdrawable: money(r.withdrawable),
        pending: money(r.pendingWithdrawal),
      })),
    },
  ];

  const pdf = {
    title: "AUM Report",
    subject: `AUM report as of ${asOfLabel}`,
    intro: `Assets under management as of the end of ${longDate(asOf)} (UTC), read from the ledger. All amounts are in USD.`,
    details: [
      { label: "As of", value: longDate(asOf) },
      { label: "Capital locked", value: usd(locked) },
      { label: "Capital deployed", value: usd(deployed) },
      { label: `${BRAND.companyLabel} advance outstanding`, value: usd(advance) },
      { label: "Money held in suspense", value: usd(suspense) },
      { label: "Difference in the identity", value: usd(difference), bold: true },
    ],
    sections: [
      { kind: "table" as const, heading: "Capital deployed by category", columns: [{ title: "Category", width: 60 }, { title: "Amount", width: 40, align: "right" as const }], rows: byCategory.map((c) => ({ cells: [c.name, usd(c.amount)] })), emptyText: "Nothing is deployed yet." },
      { kind: "table" as const, heading: "Capital locked by package", columns: [{ title: "Package", width: 60 }, { title: "Amount", width: 40, align: "right" as const }], rows: byPackage.map((p) => ({ cells: [p.name, usd(p.amount)] })), emptyText: "Nothing is locked yet." },
    ],
    notes: ["The two sides of the identity add up to the same figure when the books are in balance; the difference above is zero then. The Excel file holds the full detail, including each investor."],
    supportEmail: env.SUPPORT_EMAIL,
  };

  return { sheets, pdf };
}
