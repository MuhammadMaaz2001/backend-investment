import { Prisma } from "../../generated/prisma/client";
import type { LedgerDirection, LedgerSourceType } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { PLATFORM_CURRENCY } from "../../config/constants";
import { addDays, isoDay } from "../../payouts/cadence";
import { longDate, usd } from "../../statements/document";
import { balancesAsOf, lockedByInvestment, money } from "../ledgerAsOf";
import { plainWords } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Category allocation report: the capital deployed in each category (vertical) from its category_allocation account: the balance at the end of the
 * day before the period, every movement in it by ledger transaction type, and the balance at its end, with each category's SPV. Per package and
 * category: the package's CURRENT target weight (package_allocations keeps no history, so the column says so), the capital locked in the package at
 * the period's end, and what that capital deploys into the category by each investment's own frozen weights. No investor is named anywhere.
 */

const ZERO = new Prisma.Decimal(0);

interface MovementRow {
  owner_id: string;
  type: string;
  reference: string | null;
  source_type: LedgerSourceType | null;
  source_id: string | null;
  transaction_date: Date;
  direction: LedgerDirection;
  amount: Prisma.Decimal;
}

export async function generateCategoryAllocation(period: ReportPeriod): Promise<GeneratedReport> {
  const endCutoff = addDays(period.end, 1);
  const [categories, opening, closing, movements, packages, locked] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true, payoutCadence: true, active: true, displayOrder: true, spv: { select: { name: true, jurisdiction: true } } }, orderBy: [{ displayOrder: "asc" }, { name: "asc" }] }),
    balancesAsOf(addDays(period.start, -1)),
    balancesAsOf(period.end),
    prisma.$queryRaw<MovementRow[]>`
      SELECT la.owner_id, lt.type, lt.reference, lt.source_type, lt.source_id, lt.transaction_date, lp.direction, lp.amount
      FROM ledger_postings lp
      JOIN ledger_accounts la ON la.id = lp.account_id
      JOIN ledger_transactions lt ON lt.id = lp.transaction_id
      WHERE la.owner_type = 'category' AND la.account_type = 'category_allocation' AND la.currency = ${PLATFORM_CURRENCY}
        AND lt.transaction_date >= ${period.start} AND lt.transaction_date < ${endCutoff}
      ORDER BY lt.transaction_date, lt.id, lp.id`,
    prisma.package.findMany({ select: { id: true, name: true, packageAllocations: { select: { categoryId: true, weight: true } } }, orderBy: { name: "asc" } }),
    lockedByInvestment(endCutoff),
  ]);

  const balanceOf = (rows: typeof opening, categoryId: string) => rows.find((b) => b.ownerType === "category" && b.ownerId === categoryId && b.accountType === "category_allocation")?.balance ?? ZERO;
  // Debit-normal: a debit deploys capital into the category, a credit takes it out.
  const net = (m: MovementRow) => (m.direction === "debit" ? new Prisma.Decimal(m.amount) : new Prisma.Decimal(m.amount).neg());
  const closingTotal = categories.reduce((t, c) => t.plus(balanceOf(closing, c.id)), ZERO);
  const share = (amount: Prisma.Decimal) => (closingTotal.isZero() ? null : Number(amount.div(closingTotal).times(100).toFixed(2)));

  const byCategory = categories.map((c) => {
    const mine = movements.filter((m) => m.owner_id === c.id);
    return {
      c,
      opening: balanceOf(opening, c.id),
      closing: balanceOf(closing, c.id),
      increases: mine.filter((m) => m.direction === "debit").reduce((t, m) => t.plus(m.amount), ZERO),
      decreases: mine.filter((m) => m.direction === "credit").reduce((t, m) => t.plus(m.amount), ZERO),
    };
  });

  const byType = new Map<string, { categoryId: string; type: string; increases: Prisma.Decimal; decreases: Prisma.Decimal }>();
  for (const m of movements) {
    const key = `${m.owner_id}|${m.type}`;
    const e = byType.get(key) ?? { categoryId: m.owner_id, type: m.type, increases: ZERO, decreases: ZERO };
    if (m.direction === "debit") e.increases = e.increases.plus(m.amount);
    else e.decreases = e.decreases.plus(m.amount);
    byType.set(key, e);
  }
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));

  // What the locked capital deploys into each category, by each investment's own frozen weights.
  const weights = await prisma.investmentAllocation.findMany({ where: { investmentId: { in: locked.map((l) => l.investmentId) } }, select: { investmentId: true, categoryId: true, weight: true } });
  const deployedBySnapshot = new Map<string, Prisma.Decimal>();
  const lockedInPackage = new Map<string, Prisma.Decimal>();
  for (const l of locked) {
    lockedInPackage.set(l.packageId, (lockedInPackage.get(l.packageId) ?? ZERO).plus(l.amount));
    for (const w of weights.filter((x) => x.investmentId === l.investmentId)) {
      const key = `${l.packageId}|${w.categoryId}`;
      deployedBySnapshot.set(key, (deployedBySnapshot.get(key) ?? ZERO).plus(l.amount.times(w.weight).toDecimalPlaces(2)));
    }
  }
  const packageRows = packages.flatMap((p) => {
    const categoryIds = new Set([...p.packageAllocations.map((a) => a.categoryId), ...[...deployedBySnapshot.keys()].filter((k) => k.startsWith(`${p.id}|`)).map((k) => k.split("|")[1])]);
    const lockedHere = lockedInPackage.get(p.id) ?? ZERO;
    return [...categoryIds].map((categoryId) => {
      const deployed = deployedBySnapshot.get(`${p.id}|${categoryId}`) ?? ZERO;
      const target = p.packageAllocations.find((a) => a.categoryId === categoryId)?.weight;
      return {
        package: p.name,
        category: categoryName.get(categoryId) ?? "Unknown category",
        target: target === undefined ? null : Number(target.times(100).toFixed(2)),
        locked: money(lockedHere),
        deployed: money(deployed),
        actual: lockedHere.isZero() ? null : Number(deployed.div(lockedHere).times(100).toFixed(2)),
      };
    });
  });

  const spvTotals = new Map<string, Prisma.Decimal>();
  for (const r of byCategory) spvTotals.set(r.c.spv.name, (spvTotals.get(r.c.spv.name) ?? ZERO).plus(r.closing));
  const openingTotal = byCategory.reduce((t, r) => t.plus(r.opening), ZERO);
  const sourceRefs = new Map((await prisma.investment.findMany({ where: { id: { in: [...new Set(movements.filter((m) => m.source_type === "investment" && m.source_id).map((m) => m.source_id!))] } }, select: { id: true, internalRef: true } })).map((i) => [i.id, i.internalRef]));

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, amount: null },
          { measure: "Capital deployed at the start of the period", amount: money(openingTotal) },
          { measure: "Deployed into categories in the period", amount: money(byCategory.reduce((t, r) => t.plus(r.increases), ZERO)) },
          { measure: "Taken out of categories in the period", amount: money(byCategory.reduce((t, r) => t.plus(r.decreases), ZERO)) },
          { measure: "Capital deployed at the end of the period", amount: money(closingTotal) },
        ],
      },
      {
        name: "By category",
        columns: [
          { header: "Category", key: "name", kind: "text", width: 30 },
          { header: "SPV", key: "spv", kind: "text", width: 26 },
          { header: "Jurisdiction", key: "jurisdiction", kind: "text", width: 12 },
          { header: "Payout cadence", key: "cadence", kind: "text", width: 14 },
          { header: "Active now", key: "active", kind: "text", width: 10 },
          { header: "Deployed at the start", key: "opening", kind: "money" },
          { header: "Deployed in the period", key: "increases", kind: "money" },
          { header: "Taken out in the period", key: "decreases", kind: "money" },
          { header: "Deployed at the end", key: "closing", kind: "money" },
          { header: "Share of the total at the end %", key: "share", kind: "percent" },
        ],
        rows: byCategory.map((r) => ({
          name: r.c.name,
          spv: r.c.spv.name,
          jurisdiction: r.c.spv.jurisdiction,
          cadence: plainWords(r.c.payoutCadence),
          active: r.c.active ? "Yes" : "No",
          opening: money(r.opening),
          increases: money(r.increases),
          decreases: money(r.decreases),
          closing: money(r.closing),
          share: share(r.closing),
        })),
      },
      {
        name: "By type",
        columns: [
          { header: "Category", key: "category", kind: "text", width: 30 },
          { header: "Transaction type", key: "type", kind: "text", width: 30 },
          { header: "Deployed", key: "increases", kind: "money" },
          { header: "Taken out", key: "decreases", kind: "money" },
          { header: "Net", key: "net", kind: "money" },
        ],
        rows: [...byType.values()]
          .sort((a, b) => (categoryName.get(a.categoryId) ?? "").localeCompare(categoryName.get(b.categoryId) ?? "") || a.type.localeCompare(b.type))
          .map((e) => ({ category: categoryName.get(e.categoryId) ?? "Unknown category", type: plainWords(e.type), increases: money(e.increases), decreases: money(e.decreases), net: money(e.increases.minus(e.decreases)) })),
      },
      {
        name: "By package",
        columns: [
          { header: "Package", key: "package", kind: "text", width: 30 },
          { header: "Category", key: "category", kind: "text", width: 30 },
          { header: "Current target weight %", key: "target", kind: "percent" },
          { header: "Capital locked in the package at the end", key: "locked", kind: "money" },
          { header: "Deployed into the category by the investments' own weights", key: "deployed", kind: "money" },
          { header: "Actual weight at the end %", key: "actual", kind: "percent" },
        ],
        rows: packageRows,
      },
      {
        name: "Movements",
        detail: true,
        columns: [
          { header: "Transaction date", key: "date", kind: "datetime" },
          { header: "Category", key: "category", kind: "text", width: 30 },
          { header: "Transaction type", key: "type", kind: "text", width: 28 },
          { header: "Reference", key: "reference", kind: "text", width: 22 },
          { header: "Source", key: "source", kind: "text", width: 24 },
          { header: "Deployed", key: "increase", kind: "money" },
          { header: "Taken out", key: "decrease", kind: "money" },
        ],
        rows: movements.map((m) => ({
          date: m.transaction_date,
          category: categoryName.get(m.owner_id) ?? "Unknown category",
          type: plainWords(m.type),
          reference: m.reference ?? "",
          source: m.source_type ? `${plainWords(m.source_type)} ${m.source_id ? (sourceRefs.get(m.source_id) ?? m.source_id.slice(0, 8).toUpperCase()) : ""}`.trim() : "",
          increase: net(m).isPositive() ? money(net(m)) : null,
          decrease: net(m).isNegative() ? money(net(m).neg()) : null,
        })),
      },
    ],
    pdf: {
      title: "Category Allocation Report",
      subject: `Category allocation report ${isoDay(period.start)} to ${isoDay(period.end)}`,
      intro: `Capital deployed in each category from ${longDate(period.start)} to ${longDate(period.end)} (UTC), read from the ledger. All amounts are in USD.`,
      details: [
        { label: "Period", value: `${longDate(period.start)} to ${longDate(period.end)}` },
        { label: "Deployed at the start", value: usd(openingTotal) },
        { label: "Deployed at the end", value: usd(closingTotal), bold: true },
      ],
      sections: [
        {
          kind: "table",
          heading: "By category",
          columns: [{ title: "Category", width: 30 }, { title: "SPV", width: 22 }, { title: "At the start", width: 18, align: "right" }, { title: "At the end", width: 18, align: "right" }, { title: "Share", width: 12, align: "right" }],
          rows: byCategory.map((r) => ({ cells: [r.c.name, r.c.spv.name, usd(r.opening), usd(r.closing), share(r.closing) === null ? "" : `${share(r.closing)!.toFixed(2)}%`] })),
          emptyText: "There are no categories yet.",
        },
        {
          kind: "table",
          heading: "By SPV at the end",
          columns: [{ title: "SPV", width: 60 }, { title: "Deployed", width: 40, align: "right" }],
          rows: [...spvTotals].map(([name, amount]) => ({ cells: [name, usd(amount)] })),
          emptyText: "There are no SPVs with categories yet.",
        },
      ],
      notes: ["Each package's target weights are as they are now; each investment keeps the weights it was activated with. The Excel file holds every movement."],
      supportEmail: env.SUPPORT_EMAIL,
    },
  };
}
