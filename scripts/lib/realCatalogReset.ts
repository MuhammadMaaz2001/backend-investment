/**
 * Reduces a development database to the real catalog: keeps the named packages, categories and SPVs, and removes every other one with
 * everything that depends on it (investments, their money trail, agreements, statements, payouts, commissions, pools, tickets, projects,
 * approvals, notifications). Users, KYC, agreement templates and the audit log are never touched.
 *
 * ONE-OFF EXCEPTIONS, deliberate and local to this dev tool (the CLI refuses anything but the local dev database):
 *   - The ledger, statement, distribution, commission and other history tables are append-only (triggers), and unlike KYC history they have no
 *     transaction-scoped allowance. This runs `SET LOCAL session_replication_role = replica` inside the ONE transaction, which lasts until
 *     commit or rollback, drops nothing and also switches off the foreign-key triggers. So the deletes are done in dependency order here, and
 *     before COMMIT every foreign key is re-checked, every transaction must balance, every stored balance must equal its postings, the AUM
 *     identity must hold and nothing may still name a removed record. Any failure rolls the whole thing back.
 *   - The stored balance of an account that lost postings is recomputed with raw SQL (the single-writer rule is for the application; this is
 *     the same signed sum `recomputeAccountBalanceFromPostings` uses).
 * A dry run executes exactly the same transaction and rolls it back, so its counts are the counts of an apply.
 */
import { Prisma, LedgerAccountType } from "../../src/generated/prisma/client";
import type { prisma as appPrisma } from "../../src/lib/prisma";
import { isCreditNormal } from "../../src/ledger/accounts";
import { readAumDifference } from "../../src/dashboard/aum";
import { auditLog } from "../../src/lib/auditLog";
import { updateCategory } from "../../src/categories/service";
import { assertLocalDatabaseUrl } from "./localDbGuard";

type Db = typeof appPrisma;
type Tx = Prisma.TransactionClient;

export interface RealCatalogSpec {
  /** Packages to keep, by name. A name matching an archived package and a live one keeps the live one only. */
  packages: string[];
  categories: string[];
  spvs: string[];
  /** A package whose investments must survive: one of them being removed is a refusal, not a deletion. */
  protectedPackage: string | null;
  /** Kept packages whose existing investments are all test data and all go (a draft or unfunded one has no frozen allocation to give it away). */
  clearInvestmentsOf: string[];
  /** A category to move to another SPV (through the audited update path) before anything is removed. */
  move: { category: string; toSpv: string } | null;
}

export const REAL_CATALOG: RealCatalogSpec = {
  packages: ["Premium", "Silver", "Platinum", "Gold", "Bronze", "Multi-Asset Fund"],
  categories: ["Gold Trading", "Gold Mining", "Real Estate Development & Contracting", "Commodities Trading", "E-commerce Trading"],
  spvs: [
    "Alpha Holdings Ltd",
    "Alpha Holdings Ltd - Dubai Branch",
    "Beta Contracting L.L.C",
    "Beta Foodstuff Trading L.L.C",
    "Beta Mining · Beta Limited",
    "Gamma (Private) Limited",
    "Delta Project Management L.L.C-FZ",
  ],
  protectedPackage: "Premium",
  // Was ["Multi-Asset Fund"] for the one run that cleared that package's old test investments; it must stay empty now, or a rerun would
  // clear the demo investments the demo seed has since made in it.
  clearInvestmentsOf: [],
  move: { category: "E-commerce Trading", toSpv: "Beta Foodstuff Trading L.L.C" },
};

/** Case, repeated spaces and the spaces around a hyphen do not matter ("Ltd - Dubai" and "Ltd -Dubai" are one name). */
export function normName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").replace(/\s*-\s*/g, "-").trim();
}

/** The reset runs only against the local development database, in development, never in staging or production. Never prints the connection string. */
export function assertResetAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string; APP_ENV?: string }): void {
  if (env.NODE_ENV !== "development") throw new Error("[catalog-reset] NODE_ENV must be exactly \"development\". Refusing to run.");
  if (["staging", "production"].includes((env.APP_ENV ?? "").toLowerCase())) throw new Error("[catalog-reset] Refusing to run in staging or production.");
  if (!env.DATABASE_URL) throw new Error("[catalog-reset] DATABASE_URL is not set. Refusing to run.");
  try {
    new URL(env.DATABASE_URL);
  } catch {
    throw new Error("[catalog-reset] DATABASE_URL is not a valid connection string. Refusing to run.");
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

export interface CatalogRows {
  packages: { id: string; name: string; status: string }[];
  categories: { id: string; name: string; spvId: string }[];
  spvs: { id: string; name: string }[];
}

export interface Selection {
  keepPackages: string[];
  keepCategories: string[];
  keepSpvs: string[];
  protectedPackageId: string | null;
  clearInvestmentsPackageIds: string[];
  moveCategoryId: string | null;
  moveToSpvId: string | null;
  problems: string[];
}

/** Which rows the names keep. Pure: a name that matches nothing, or two live rows, is a problem and nothing is guessed. */
export function selectCatalog(rows: CatalogRows, spec: RealCatalogSpec): Selection {
  const problems: string[] = [];
  const pick = <T extends { id: string; name: string }>(kind: string, wanted: string[], pool: T[], live: (r: T) => boolean = () => true): string[] => {
    const ids: string[] = [];
    for (const name of wanted) {
      const matches = pool.filter((r) => normName(r.name) === normName(name) && live(r));
      if (matches.length === 0) problems.push(`No ${kind} is named "${name}".`);
      else if (matches.length > 1) problems.push(`${matches.length} live ${kind}s are named "${name}"; say which one to keep.`);
      else ids.push(matches[0].id);
    }
    return ids;
  };
  const keepPackages = pick("package", spec.packages, rows.packages, (p) => p.status !== "archived");
  const keepCategories = pick("category", spec.categories, rows.categories);
  const keepSpvs = pick("SPV", spec.spvs, rows.spvs);
  const protectedPackageId = spec.protectedPackage ? (rows.packages.find((p) => normName(p.name) === normName(spec.protectedPackage!) && p.status !== "archived")?.id ?? null) : null;
  if (spec.protectedPackage && !protectedPackageId) problems.push(`The protected package "${spec.protectedPackage}" was not found.`);
  const clearInvestmentsPackageIds = spec.clearInvestmentsOf.flatMap((name) => {
    const hit = rows.packages.find((p) => normName(p.name) === normName(name) && p.status !== "archived");
    if (!hit) problems.push(`The package "${name}", whose investments are to be cleared, was not found.`);
    else if (!keepPackages.includes(hit.id)) problems.push(`The package "${name}", whose investments are to be cleared, is not on the list of packages to keep.`);
    return hit ? [hit.id] : [];
  });
  let moveCategoryId: string | null = null;
  let moveToSpvId: string | null = null;
  if (spec.move) {
    moveCategoryId = rows.categories.find((c) => normName(c.name) === normName(spec.move!.category))?.id ?? null;
    moveToSpvId = rows.spvs.find((s) => normName(s.name) === normName(spec.move!.toSpv))?.id ?? null;
    if (!moveCategoryId) problems.push(`The category to move, "${spec.move.category}", was not found.`);
    if (!moveToSpvId) problems.push(`The SPV to move it to, "${spec.move.toSpv}", was not found.`);
    else if (!keepSpvs.includes(moveToSpvId)) problems.push(`The SPV to move "${spec.move.category}" to is not on the list of SPVs to keep.`);
  }
  return { keepPackages, keepCategories, keepSpvs, protectedPackageId, clearInvestmentsPackageIds, moveCategoryId, moveToSpvId, problems };
}

export class ResetRefused extends Error {
  constructor(public readonly problems: string[]) {
    super(`The reset was refused:\n - ${problems.join("\n - ")}`);
    this.name = "ResetRefused";
  }
}

export class ResetVerificationFailed extends Error {
  constructor(public readonly failures: string[]) {
    super(`The reset was rolled back because a check failed:\n - ${failures.join("\n - ")}`);
    this.name = "ResetVerificationFailed";
  }
}

export interface StoredFiles {
  keys: string[];
  prefixes: string[];
}

export interface ResetReport {
  applied: boolean;
  keptPackages: string[];
  keptCategories: string[];
  keptSpvs: string[];
  removedPackages: string[];
  removedCategories: string[];
  removedSpvs: string[];
  /** Rows removed or changed, by table (an apply does exactly these). */
  rows: Record<string, number>;
  /** The size of each set of removed records. */
  sets: Record<string, number>;
  aumDifference: { before: string; after: string };
  checks: { name: string; ok: boolean; detail?: string }[];
  files: StoredFiles;
}

class DryRunRollback extends Error {
  constructor(public readonly report: ResetReport) {
    super("dry run");
  }
}

const SET_QUERIES: { name: string; sql: string }[] = [
  { name: "packages", sql: "SELECT id FROM packages WHERE id NOT IN (SELECT id FROM _k_pkg)" },
  { name: "categories", sql: "SELECT id FROM categories WHERE id NOT IN (SELECT id FROM _k_cat)" },
  { name: "spvs", sql: "SELECT id FROM spvs WHERE id NOT IN (SELECT id FROM _k_spv)" },
  { name: "sites", sql: "SELECT id FROM sites WHERE category_id IN (SELECT id FROM _r_categories)" },
  {
    name: "investments",
    sql: `SELECT id FROM investments WHERE package_id IN (SELECT id FROM _r_packages) OR package_id IN (SELECT id FROM _c_pkg)
          OR id IN (SELECT investment_id FROM investment_allocations WHERE category_id IN (SELECT id FROM _r_categories))`,
  },
  {
    name: "pools",
    sql: `SELECT id FROM investment_pools WHERE package_id IN (SELECT id FROM _r_packages)
          OR id IN (SELECT pool_id FROM investments WHERE pool_id IS NOT NULL AND id IN (SELECT id FROM _r_investments))`,
  },
  { name: "envelopes", sql: "SELECT id FROM esign_envelopes WHERE investment_id IN (SELECT id FROM _r_investments)" },
  {
    name: "profit_periods",
    sql: `SELECT pp.id FROM profit_periods pp WHERE pp.package_id IN (SELECT id FROM _r_packages)
          OR (EXISTS (SELECT 1 FROM distributions d WHERE d.profit_period_id = pp.id)
              AND NOT EXISTS (SELECT 1 FROM distributions d WHERE d.profit_period_id = pp.id AND d.investment_id NOT IN (SELECT id FROM _r_investments)))`,
  },
  {
    name: "distributions",
    sql: "SELECT id FROM distributions WHERE investment_id IN (SELECT id FROM _r_investments) OR profit_period_id IN (SELECT id FROM _r_profit_periods)",
  },
  { name: "payouts", sql: "SELECT id FROM payouts WHERE investment_id IN (SELECT id FROM _r_investments)" },
  { name: "payout_batches", sql: "SELECT DISTINCT batch_id AS id FROM payouts WHERE id IN (SELECT id FROM _r_payouts) AND batch_id IS NOT NULL" },
  { name: "withdrawals", sql: "SELECT id FROM withdrawals WHERE investment_id IN (SELECT id FROM _r_investments)" },
  { name: "settlements", sql: "SELECT id FROM maturity_settlements WHERE investment_id IN (SELECT id FROM _r_investments)" },
  { name: "early_exits", sql: "SELECT id FROM early_exit_requests WHERE investment_id IN (SELECT id FROM _r_investments)" },
  {
    name: "maturity_requests",
    sql: `SELECT id FROM maturity_requests WHERE investment_id IN (SELECT id FROM _r_investments)
          OR reinvestment_investment_id IN (SELECT id FROM _r_investments)
          OR requested_package_id IN (SELECT id FROM _r_packages) OR plan_package_id IN (SELECT id FROM _r_packages)`,
  },
  { name: "reconciliations", sql: "SELECT id FROM reconciliations WHERE investment_id IN (SELECT id FROM _r_investments)" },
  {
    name: "refunds",
    sql: "SELECT id FROM refunds WHERE investment_id IN (SELECT id FROM _r_investments) OR reconciliation_id IN (SELECT id FROM _r_reconciliations)",
  },
  { name: "commissions", sql: "SELECT id FROM commissions WHERE investment_id IN (SELECT id FROM _r_investments)" },
  { name: "commission_assessments", sql: "SELECT id FROM commission_assessments WHERE investment_id IN (SELECT id FROM _r_investments)" },
  { name: "commission_payments", sql: "SELECT DISTINCT payment_id AS id FROM commissions WHERE id IN (SELECT id FROM _r_commissions) AND payment_id IS NOT NULL" },
  { name: "commission_batches", sql: "SELECT DISTINCT batch_id AS id FROM commission_payments WHERE id IN (SELECT id FROM _r_commission_payments) AND batch_id IS NOT NULL" },
  { name: "statements", sql: "SELECT id FROM statements WHERE investment_id IN (SELECT id FROM _r_investments)" },
  {
    name: "statement_batches",
    sql: `SELECT b.id FROM statement_batches b
          WHERE (b.id IN (SELECT batch_id FROM statements WHERE id IN (SELECT id FROM _r_statements) AND batch_id IS NOT NULL)
                 OR b.id IN (SELECT batch_id FROM statement_batch_items WHERE investment_id IN (SELECT id FROM _r_investments)))
            AND NOT EXISTS (SELECT 1 FROM statements s WHERE s.batch_id = b.id AND s.id NOT IN (SELECT id FROM _r_statements))
            AND NOT EXISTS (SELECT 1 FROM statement_batch_items i WHERE i.batch_id = b.id AND i.investment_id NOT IN (SELECT id FROM _r_investments))`,
  },
  { name: "tickets", sql: "SELECT id FROM support_tickets WHERE investment_id IN (SELECT id FROM _r_investments) OR package_id IN (SELECT id FROM _r_packages)" },
  {
    name: "payment_transactions",
    sql: `SELECT id FROM payment_transactions WHERE
          id IN (SELECT payment_transaction_id FROM reconciliations WHERE id IN (SELECT id FROM _r_reconciliations))
          OR id IN (SELECT payment_transaction_id FROM refunds WHERE id IN (SELECT id FROM _r_refunds))
          OR id IN (SELECT payment_transaction_id FROM payouts WHERE id IN (SELECT id FROM _r_payouts))
          OR id IN (SELECT payment_transaction_id FROM withdrawals WHERE id IN (SELECT id FROM _r_withdrawals))
          OR id IN (SELECT payment_transaction_id FROM commission_payments WHERE id IN (SELECT id FROM _r_commission_payments))
          OR id IN (SELECT payment_transaction_id FROM statements WHERE id IN (SELECT id FROM _r_statements))
          OR (settles_type = 'investment' AND settles_id IN (SELECT id FROM _r_investments))
          OR (settles_type = 'refund' AND settles_id IN (SELECT id FROM _r_refunds))
          OR (settles_type = 'payout' AND settles_id IN (SELECT id FROM _r_payouts))
          OR (settles_type = 'withdrawal' AND settles_id IN (SELECT id FROM _r_withdrawals))
          OR (settles_type = 'commission' AND settles_id IN (SELECT id FROM _r_commission_payments))`,
  },
  {
    name: "ledger_transactions",
    sql: `SELECT id FROM ledger_transactions WHERE
          (source_type = 'investment' AND source_id IN (SELECT id FROM _r_investments))
          OR (source_type = 'distribution' AND source_id IN (SELECT id FROM _r_distributions))
          OR (source_type = 'payout' AND source_id IN (SELECT id FROM _r_payouts))
          OR (source_type = 'withdrawal' AND source_id IN (SELECT id FROM _r_withdrawals))
          OR (source_type = 'settlement' AND source_id IN (SELECT id FROM _r_settlements))
          OR (source_type = 'reconciliation' AND source_id IN (SELECT id FROM _r_reconciliations))
          OR (source_type = 'refund' AND source_id IN (SELECT id FROM _r_refunds))
          OR (source_type = 'commission' AND source_id IN (SELECT id FROM _r_commissions UNION SELECT id FROM _r_commission_payments))
          OR id IN (SELECT ledger_transaction_id FROM distributions WHERE id IN (SELECT id FROM _r_distributions) UNION
                    SELECT reversal_ledger_transaction_id FROM distributions WHERE id IN (SELECT id FROM _r_distributions) UNION
                    SELECT ledger_transaction_id FROM payouts WHERE id IN (SELECT id FROM _r_payouts) UNION
                    SELECT ledger_transaction_id FROM withdrawals WHERE id IN (SELECT id FROM _r_withdrawals) UNION
                    SELECT ledger_transaction_id FROM commissions WHERE id IN (SELECT id FROM _r_commissions) UNION
                    SELECT paid_ledger_transaction_id FROM commissions WHERE id IN (SELECT id FROM _r_commissions) UNION
                    SELECT clawback_ledger_transaction_id FROM commissions WHERE id IN (SELECT id FROM _r_commissions) UNION
                    SELECT ledger_transaction_id FROM commission_payments WHERE id IN (SELECT id FROM _r_commission_payments))`,
  },
  { name: "ledger_accounts_touched", sql: "SELECT DISTINCT account_id AS id FROM ledger_postings WHERE transaction_id IN (SELECT id FROM _r_ledger_transactions)" },
];

/** Every set whose members an approval request or a notification may name. */
const NAMEABLE_SETS = [
  "packages", "categories", "spvs", "sites", "investments", "pools", "envelopes", "profit_periods", "distributions", "payouts", "payout_batches",
  "withdrawals", "settlements", "early_exits", "maturity_requests", "reconciliations", "refunds", "commissions", "commission_assessments",
  "commission_payments", "commission_batches", "statements", "statement_batches", "tickets", "payment_transactions", "ledger_transactions",
];

const setTable = (name: string) => `_r_${name}`;
const IN = (name: string) => `IN (SELECT id FROM ${setTable(name)})`;

async function verifiedForeignKeys(tx: Tx): Promise<string[]> {
  const fks = await tx.$queryRawUnsafe<{ conname: string; child: string; parent: string; child_cols: string[]; parent_cols: string[] }[]>(`
    SELECT con.conname, cl.relname AS child, pl.relname AS parent,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS child_cols,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS parent_cols
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid
    JOIN pg_class pl ON pl.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public'`);
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const broken: string[] = [];
  for (const fk of fks) {
    const present = fk.child_cols.map((c) => `c.${q(c)} IS NOT NULL`).join(" AND ");
    const match = fk.child_cols.map((c, i) => `p.${q(fk.parent_cols[i])} = c.${q(c)}`).join(" AND ");
    const [{ n }] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${q(fk.child)} c WHERE ${present} AND NOT EXISTS (SELECT 1 FROM ${q(fk.parent)} p WHERE ${match})`);
    if (n > 0) broken.push(`${fk.child} has ${n} row(s) whose ${fk.conname} points at a ${fk.parent} row that no longer exists`);
  }
  return broken;
}

const creditNormalTypes = (): string[] => Object.values(LedgerAccountType).filter((t) => isCreditNormal(t));

async function ledgerChecks(tx: Tx): Promise<{ name: string; ok: boolean; detail?: string }[]> {
  const out: { name: string; ok: boolean; detail?: string }[] = [];
  const [{ n: unbalanced }] = await tx.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM (SELECT transaction_id FROM ledger_postings GROUP BY transaction_id HAVING SUM(CASE WHEN direction::text = 'debit' THEN amount ELSE -amount END) <> 0) x`,
  );
  out.push({ name: "every remaining ledger transaction balances", ok: unbalanced === 0, detail: unbalanced ? `${unbalanced} unbalanced` : undefined });
  const [{ d, c }] = await tx.$queryRawUnsafe<{ d: string; c: string }[]>(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE direction::text = 'debit'), 0)::text AS d, COALESCE(SUM(amount) FILTER (WHERE direction::text = 'credit'), 0)::text AS c FROM ledger_postings`,
  );
  out.push({ name: "trial balance: total debits equal total credits", ok: new Prisma.Decimal(d).equals(c), detail: `${d} / ${c}` });
  const [{ n: drift }] = await tx.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ledger_accounts a LEFT JOIN (
       SELECT p.account_id, SUM(CASE WHEN (a2.account_type::text = ANY($1::text[])) = (p.direction::text = 'credit') THEN p.amount ELSE -p.amount END) AS v
       FROM ledger_postings p JOIN ledger_accounts a2 ON a2.id = p.account_id GROUP BY p.account_id) s ON s.account_id = a.id
     WHERE a.balance <> COALESCE(s.v, 0)`,
    creditNormalTypes(),
  );
  out.push({ name: "every stored balance equals the sum of its postings", ok: drift === 0, detail: drift ? `${drift} account(s) differ` : undefined });
  const [{ n: empty }] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ledger_transactions t WHERE NOT EXISTS (SELECT 1 FROM ledger_postings p WHERE p.transaction_id = t.id)`);
  out.push({ name: "no ledger transaction is left without postings", ok: empty === 0, detail: empty ? `${empty} empty` : undefined });
  return out;
}

export interface ResetOptions {
  apply: boolean;
  /** The user the category move is audited as (a super admin). Needed only when a move is still to be done. */
  actorId?: string;
  /** current_database() values this may run against. */
  allowedDatabases?: string[];
}

/** Everything that decides whether the reset may go ahead, read-only. Returns the problems found (none = clear). */
async function preflight(tx: Tx, sel: Selection, spec: RealCatalogSpec, simulateMove: boolean): Promise<string[]> {
  const problems: string[] = [];
  const count = async (sql: string, ...params: unknown[]) => (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM (${sql}) x`, ...params))[0].n;
  const names = async (sql: string) => (await tx.$queryRawUnsafe<{ name: string }[]>(sql)).map((r) => r.name);

  const linked = await names("SELECT c.name FROM categories c WHERE c.id IN (SELECT id FROM _k_cat) AND c.spv_id IN (SELECT id FROM _r_spvs)");
  if (linked.length) problems.push(`A category to keep still belongs to an SPV to remove: ${linked.join(", ")}.`);
  const spvRefs = await tx.$queryRawUnsafe<{ child: string }[]>(
    `SELECT cl.relname AS child FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid WHERE con.contype = 'f' AND con.confrelid = 'spvs'::regclass AND cl.relname <> 'categories'`,
  );
  if (spvRefs.length) problems.push(`Something other than a category now links to SPVs: ${spvRefs.map((r) => r.child).join(", ")}.`);
  if (spec.move && !simulateMove && sel.moveCategoryId && sel.moveToSpvId && (await count(`SELECT 1 FROM categories WHERE id = '${sel.moveCategoryId}' AND spv_id <> '${sel.moveToSpvId}'`))) {
    problems.push(`"${spec.move.category}" has not been moved to "${spec.move.toSpv}" yet.`);
  }

  const toRemovedCategory = await count("SELECT 1 FROM package_allocations WHERE package_id IN (SELECT id FROM _k_pkg) AND category_id IN (SELECT id FROM _r_categories)");
  if (toRemovedCategory) problems.push(`${toRemovedCategory} allocation(s) of a package to keep name a category to remove.`);
  if (sel.protectedPackageId) {
    const hit = await count(`SELECT 1 FROM investments WHERE package_id = '${sel.protectedPackageId}' AND id ${IN("investments")}`);
    if (hit) problems.push(`${hit} investment(s) of the protected package depend on something to remove.`);
  }
  const cross: [string, string][] = [
    ["an investment to keep reinvests one to remove, or the other way round", `SELECT 1 FROM investments a JOIN investments b ON b.id = a.reinvested_from_investment_id WHERE (a.id ${IN("investments")}) <> (b.id ${IN("investments")})`],
    ["a pool holds investments both to keep and to remove", `SELECT 1 FROM investments WHERE pool_id ${IN("pools")} AND id NOT ${IN("investments")}`],
    ["a maturity request links an investment to keep with one to remove", `SELECT 1 FROM maturity_requests WHERE id ${IN("maturity_requests")} AND investment_id NOT ${IN("investments")}`],
    ["a profit period to remove holds a distribution of an investment to keep", `SELECT 1 FROM distributions WHERE profit_period_id ${IN("profit_periods")} AND investment_id NOT ${IN("investments")}`],
    ["a payout batch holds lines both to keep and to remove", `SELECT 1 FROM payouts WHERE batch_id ${IN("payout_batches")} AND id NOT ${IN("payouts")}`],
    ["a commission payment holds commissions both to keep and to remove", `SELECT 1 FROM commissions WHERE payment_id ${IN("commission_payments")} AND id NOT ${IN("commissions")}`],
    ["a payment to remove is still used by a record to keep", `SELECT 1 FROM reconciliations WHERE payment_transaction_id ${IN("payment_transactions")} AND id NOT ${IN("reconciliations")}`],
    ["a site to remove sits under a category to keep", `SELECT 1 FROM sites WHERE id ${IN("sites")} AND category_id NOT ${IN("categories")}`],
    ["an asset is recorded under a category to remove", `SELECT 1 FROM assets WHERE category_id ${IN("categories")}`],
    ["a manual ledger correction names a category to remove", `SELECT 1 FROM ledger_corrections WHERE (debit_owner_type::text = 'category' AND debit_owner_id ${IN("categories")}) OR (credit_owner_type::text = 'category' AND credit_owner_id ${IN("categories")})`],
    [
      "a ledger transaction to keep posts to a category or package account to remove",
      `SELECT 1 FROM ledger_postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE p.transaction_id NOT ${IN("ledger_transactions")} AND ((a.owner_type::text = 'category' AND a.owner_id ${IN("categories")}) OR (a.owner_type::text = 'package' AND a.owner_id ${IN("packages")}))`,
    ],
  ];
  for (const [what, sql] of cross) {
    const n = await count(sql);
    if (n) problems.push(`${n} case(s) where ${what}.`);
  }
  return problems;
}

async function collectFiles(tx: Tx): Promise<StoredFiles> {
  const keys = new Set<string>();
  const add = async (sql: string) => (await tx.$queryRawUnsafe<{ k: string | null }[]>(sql)).forEach((r) => r.k && keys.add(r.k));
  await add(`SELECT file_key AS k FROM statements WHERE id ${IN("statements")}`);
  await add(`SELECT final_pdf_url AS k FROM esign_envelopes WHERE id ${IN("envelopes")}`);
  await add(`SELECT object_key AS k FROM ticket_attachments WHERE ticket_id ${IN("tickets")}`);
  await add(`SELECT object_key AS k FROM site_media WHERE site_id ${IN("sites")}`);
  await add(`SELECT object_key AS k FROM site_update_images WHERE update_id IN (SELECT id FROM site_updates WHERE site_id ${IN("sites")})`);
  await add(`SELECT cover_image_key AS k FROM categories WHERE id ${IN("categories")}`);
  const prefixes: string[] = [];
  for (const r of await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM ${setTable("envelopes")}`)) prefixes.push(`esign/signatures/${r.id}/`, `esign/envelopes/${r.id}/`);
  for (const r of await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM ${setTable("packages")}`)) prefixes.push(`packages/${r.id}/`);
  for (const r of await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM ${setTable("categories")}`)) prefixes.push(`categories/${r.id}/`);
  return { keys: [...keys].sort(), prefixes };
}

async function run(tx: Tx, sel: Selection, spec: RealCatalogSpec, opts: ResetOptions, simulateMove: boolean): Promise<ResetReport> {
  const allowed = opts.allowedDatabases ?? ["bricketx_portal_dev"];
  const [{ db, superuser }] = await tx.$queryRawUnsafe<{ db: string; superuser: boolean }[]>(`SELECT current_database() AS db, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`);
  if (!allowed.includes(db)) throw new ResetRefused([`The database "${db}" is not one this tool may run against.`]);
  if (!superuser) throw new ResetRefused(["The database role is not a superuser, so the append-only triggers cannot be set aside for this transaction."]);
  await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");

  const rows: Record<string, number> = {};
  const exec = async (label: string, sql: string, ...params: unknown[]) => {
    const n = await tx.$executeRawUnsafe(sql, ...params);
    rows[label] = (rows[label] ?? 0) + n;
    return n;
  };
  const del = (table: string, where: string, label = table) => exec(label, `DELETE FROM ${table} WHERE ${where}`);

  // What the names keep, then everything that follows from what they do not.
  for (const [t, ids] of [["_k_pkg", sel.keepPackages], ["_k_cat", sel.keepCategories], ["_k_spv", sel.keepSpvs], ["_c_pkg", sel.clearInvestmentsPackageIds]] as const) {
    await tx.$executeRawUnsafe(`CREATE TEMP TABLE ${t} (id uuid PRIMARY KEY) ON COMMIT DROP`);
    await tx.$executeRawUnsafe(`INSERT INTO ${t} SELECT unnest($1::uuid[])`, ids);
  }
  if (simulateMove && sel.moveCategoryId && sel.moveToSpvId) await exec("categories (moved to another SPV, simulated)", "UPDATE categories SET spv_id = $1::uuid WHERE id = $2::uuid AND spv_id <> $1::uuid", sel.moveToSpvId, sel.moveCategoryId);

  const names = (sql: string) => tx.$queryRawUnsafe<{ name: string }[]>(sql).then((r) => r.map((x) => x.name).sort());
  const kept = {
    packages: await names("SELECT name FROM packages WHERE id IN (SELECT id FROM _k_pkg)"),
    categories: await names("SELECT name FROM categories WHERE id IN (SELECT id FROM _k_cat)"),
    spvs: await names("SELECT name FROM spvs WHERE id IN (SELECT id FROM _k_spv)"),
  };
  const sets: Record<string, number> = {};
  for (const s of SET_QUERIES) {
    await tx.$executeRawUnsafe(`CREATE TEMP TABLE ${setTable(s.name)} ON COMMIT DROP AS ${s.sql}`);
    sets[s.name] = (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${setTable(s.name)}`))[0].n;
  }
  const removed = {
    packages: await names(`SELECT name FROM packages WHERE id ${IN("packages")}`),
    categories: await names(`SELECT name FROM categories WHERE id ${IN("categories")}`),
    spvs: await names(`SELECT name FROM spvs WHERE id ${IN("spvs")}`),
  };

  const problems = await preflight(tx, sel, spec, simulateMove);
  if (problems.length) throw new ResetRefused(problems);

  await tx.$executeRawUnsafe(`CREATE TEMP TABLE _r_ids (id uuid) ON COMMIT DROP`);
  for (const s of NAMEABLE_SETS) await tx.$executeRawUnsafe(`INSERT INTO _r_ids SELECT id FROM ${setTable(s)}`);

  const files = await collectFiles(tx);
  const aumBefore = await readAumDifference(tx);

  // Statements, then the agreements they came from.
  await del("documents", `investment_id ${IN("investments")}`);
  await del("statement_batch_items", `investment_id ${IN("investments")}`);
  await del("statements", `id ${IN("statements")}`);
  await del("statement_batches", `id ${IN("statement_batches")}`);
  await del("esign_field_values", `envelope_id ${IN("envelopes")}`);
  await del("esign_recipients", `envelope_id ${IN("envelopes")}`);
  await del("esign_envelopes", `id ${IN("envelopes")}`);

  // Maturity, early exit, withdrawals.
  await del("settlement_deductions", `settlement_id ${IN("settlements")}`);
  await del("withdrawals", `id ${IN("withdrawals")}`);
  await del("maturity_settlements", `id ${IN("settlements")}`);
  await del("early_exit_requests", `id ${IN("early_exits")}`);
  await del("maturity_requests", `id ${IN("maturity_requests")}`);

  // Commissions.
  await del("commission_debt_offsets", `debt_id IN (SELECT id FROM commission_debts WHERE commission_id ${IN("commissions")}) OR payment_id ${IN("commission_payments")}`);
  await del("commission_debts", `commission_id ${IN("commissions")}`);
  await del("commission_events", `commission_id ${IN("commissions")}`);
  await del("commissions", `id ${IN("commissions")}`);
  await del("commission_assessments", `id ${IN("commission_assessments")}`);
  await del("commission_payments", `id ${IN("commission_payments")}`);
  await del("commission_batches", `id ${IN("commission_batches")} AND NOT EXISTS (SELECT 1 FROM commission_payments p WHERE p.batch_id = commission_batches.id)`);

  // Profit and payouts.
  await del("distributions", `id ${IN("distributions")}`);
  await del("payouts", `id ${IN("payouts")}`);
  await del("payout_batches", `id ${IN("payout_batches")} AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.batch_id = payout_batches.id)`);
  await del("refunds", `id ${IN("refunds")}`);
  await del("reconciliations", `id ${IN("reconciliations")}`);

  // The ledger: the postings, the transactions, then the stored balance of every account that lost postings.
  await del("ledger_postings", `transaction_id ${IN("ledger_transactions")}`);
  await del("ledger_transactions", `id ${IN("ledger_transactions")}`);
  await exec(
    "ledger_accounts (balance recomputed from postings)",
    `UPDATE ledger_accounts a SET balance = COALESCE(s.v, 0)
     FROM (SELECT a2.id, SUM(CASE WHEN (a2.account_type::text = ANY($1::text[])) = (p.direction::text = 'credit') THEN p.amount ELSE -p.amount END) AS v
           FROM ledger_accounts a2 LEFT JOIN ledger_postings p ON p.account_id = a2.id WHERE a2.id ${IN("ledger_accounts_touched")} GROUP BY a2.id) s
     WHERE s.id = a.id AND a.balance <> COALESCE(s.v, 0)`,
    creditNormalTypes(),
  );

  // Payments and what Airwallex told us about them.
  await del("airwallex_webhook_events", `payment_transaction_id ${IN("payment_transactions")}`);
  await del("reverse_reconciliation_findings", `payment_transaction_id ${IN("payment_transactions")}`);
  await del("payment_transactions", `id ${IN("payment_transactions")}`);

  // Support requests.
  await del("ticket_attachments", `ticket_id ${IN("tickets")}`);
  await del("ticket_internal_notes", `ticket_id ${IN("tickets")}`);
  await del("ticket_messages", `ticket_id ${IN("tickets")}`);
  await del("support_tickets", `id ${IN("tickets")}`);

  // The investments themselves, with their pools.
  await del("investment_pool_events", `investment_id ${IN("investments")} OR pool_id ${IN("pools")}`);
  await del("investment_events", `investment_id ${IN("investments")}`);
  await del("investment_allocations", `investment_id ${IN("investments")}`);
  await del("investments", `id ${IN("investments")}`);
  await del("investment_pools", `id ${IN("pools")}`);
  await del("profit_periods", `id ${IN("profit_periods")}`);
  await del("package_performance_years", `package_id ${IN("packages")}`);

  // Approvals and notifications that name anything removed.
  await del("approval_decisions", `approval_request_id IN (SELECT id FROM approval_requests WHERE entity_id IN (SELECT id FROM _r_ids))`);
  await del("approval_requests", `entity_id IN (SELECT id FROM _r_ids)`);
  await del("notifications", `EXISTS (SELECT 1 FROM _r_ids i WHERE position(i.id::text IN payload::text) > 0)`);
  await del("stuck_record_alerts", `record_id IN (SELECT id FROM _r_ids)`);

  // Packages.
  for (const t of ["asset_package_links", "package_agreement_templates", "package_bank_details", "package_documents", "package_faqs", "package_internal_notes", "package_key_info", "package_media", "package_preview_links", "package_resources", "package_roi_tiers", "package_sections", "package_versions"]) {
    await del(t, `package_id ${IN("packages")}`);
  }
  await del("package_update_images", `update_id IN (SELECT id FROM package_updates WHERE package_id ${IN("packages")})`);
  await del("package_updates", `package_id ${IN("packages")}`);
  await del("package_galleries", `package_id ${IN("packages")}`);
  await del("package_allocations", `package_id ${IN("packages")} OR category_id ${IN("categories")}`);
  await exec("package_galleries (group cleared)", `UPDATE package_galleries SET category_id = NULL WHERE category_id ${IN("categories")}`);
  await del("ledger_accounts", `(owner_type::text = 'package' AND owner_id ${IN("packages")}) OR (owner_type::text = 'category' AND owner_id ${IN("categories")})`, "ledger_accounts (of removed packages and categories)");
  await del("packages", `id ${IN("packages")}`);

  // Category projects, categories, SPVs.
  await exec("assets (project cleared)", `UPDATE assets SET current_site_id = NULL WHERE current_site_id ${IN("sites")}`);
  await del("site_media", `site_id ${IN("sites")}`);
  await del("site_update_images", `update_id IN (SELECT id FROM site_updates WHERE site_id ${IN("sites")})`);
  await del("site_updates", `site_id ${IN("sites")}`);
  await del("sites", `id ${IN("sites")}`);
  await del("categories", `id ${IN("categories")}`);
  await del("spvs", `id ${IN("spvs")}`);

  // Everything must still hold, or all of it is rolled back.
  const checks: { name: string; ok: boolean; detail?: string }[] = [];
  const broken = await verifiedForeignKeys(tx);
  checks.push({ name: "every foreign key still points at an existing row", ok: broken.length === 0, detail: broken.join("; ") || undefined });
  checks.push(...(await ledgerChecks(tx)));
  const aumAfter = await readAumDifference(tx);
  checks.push({ name: "AUM identity: the ledger reconciles to zero", ok: aumAfter.isZero(), detail: `before ${aumBefore.toFixed(2)}, after ${aumAfter.toFixed(2)}` });
  const remnant = async (sql: string) => (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM (${sql}) x`))[0].n;
  const left = {
    ledger: await remnant("SELECT 1 FROM ledger_transactions WHERE source_id IN (SELECT id FROM _r_ids)"),
    approvals: await remnant("SELECT 1 FROM approval_requests WHERE entity_id IN (SELECT id FROM _r_ids)"),
    notifications: await remnant("SELECT 1 FROM notifications n WHERE EXISTS (SELECT 1 FROM _r_ids i WHERE position(i.id::text IN n.payload::text) > 0)"),
  };
  checks.push({ name: "nothing left names a removed record (ledger sources, approvals, notifications)", ok: !left.ledger && !left.approvals && !left.notifications, detail: JSON.stringify(left) });
  const [{ p, c, s }] = await tx.$queryRawUnsafe<{ p: number; c: number; s: number }[]>(`SELECT (SELECT count(*) FROM packages)::int AS p, (SELECT count(*) FROM categories)::int AS c, (SELECT count(*) FROM spvs)::int AS s`);
  checks.push({
    name: "exactly the named packages, categories and SPVs remain",
    ok: p === sel.keepPackages.length && c === sel.keepCategories.length && s === sel.keepSpvs.length,
    detail: `${p}/${sel.keepPackages.length} packages, ${c}/${sel.keepCategories.length} categories, ${s}/${sel.keepSpvs.length} SPVs`,
  });
  const failures = checks.filter((x) => !x.ok).map((x) => `${x.name}${x.detail ? ` (${x.detail})` : ""}`);
  if (failures.length) throw new ResetVerificationFailed(failures);

  if (opts.apply) {
    await auditLog(tx, {
      actor: opts.actorId ?? null,
      action: "dev_catalog_reset",
      entity: "catalog",
      details: { removed: { packages: removed.packages.length, categories: removed.categories.length, spvs: removed.spvs.length, investments: sets.investments }, kept: { packages: kept.packages.length, categories: kept.categories.length, spvs: kept.spvs.length } },
    });
  }

  return {
    applied: opts.apply,
    keptPackages: kept.packages,
    keptCategories: kept.categories,
    keptSpvs: kept.spvs,
    removedPackages: removed.packages,
    removedCategories: removed.categories,
    removedSpvs: removed.spvs,
    rows,
    sets,
    aumDifference: { before: aumBefore.toFixed(2), after: aumAfter.toFixed(2) },
    checks,
    files,
  };
}

/**
 * The reset. A dry run (apply false) runs everything inside a transaction and rolls it back; an apply first moves the named category through
 * the audited update path, then commits the same transaction. Throws ResetRefused (a precondition does not hold: nothing was changed) or
 * ResetVerificationFailed (a check failed after the deletes: everything was rolled back).
 */
export async function resetToRealCatalog(db: Db, spec: RealCatalogSpec, opts: ResetOptions): Promise<ResetReport> {
  const [packages, categories, spvs] = await Promise.all([
    db.package.findMany({ select: { id: true, name: true, status: true } }),
    db.category.findMany({ select: { id: true, name: true, spvId: true } }),
    db.spv.findMany({ select: { id: true, name: true } }),
  ]);
  const sel = selectCatalog({ packages, categories, spvs }, spec);
  if (sel.problems.length) throw new ResetRefused(sel.problems);

  const needsMove = !!(spec.move && sel.moveCategoryId && sel.moveToSpvId && categories.find((c) => c.id === sel.moveCategoryId)?.spvId !== sel.moveToSpvId);
  if (opts.apply && needsMove) {
    if (!opts.actorId) throw new ResetRefused(["Moving a category to another SPV is audited, and no acting user was given."]);
    await updateCategory(sel.moveCategoryId!, { spvId: sel.moveToSpvId! }, { actorId: opts.actorId, ip: null });
  }

  try {
    return await db.$transaction((tx) => run(tx, sel, spec, opts, !opts.apply && needsMove).then((report) => (opts.apply ? report : Promise.reject(new DryRunRollback(report)))), { timeout: 10 * 60 * 1000, maxWait: 30_000 });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.report;
    throw err;
  }
}

export function formatReport(r: ResetReport): string {
  const lines: string[] = [];
  const list = (title: string, items: string[]) => lines.push(`${title} (${items.length}):`, ...items.map((i) => `  - ${i}`));
  lines.push(r.applied ? "APPLIED" : "DRY RUN (nothing changed)", "");
  list("Packages kept", r.keptPackages);
  list("Categories kept", r.keptCategories);
  list("SPVs kept", r.keptSpvs);
  lines.push("");
  list("Packages removed", r.removedPackages);
  list("Categories removed", r.removedCategories);
  list("SPVs removed", r.removedSpvs);
  lines.push("", "Rows removed or changed, by table:");
  for (const [table, n] of Object.entries(r.rows).filter(([, n]) => n > 0)) lines.push(`  ${table.padEnd(58)} ${String(n).padStart(6)}`);
  lines.push("", `AUM identity difference: ${r.aumDifference.before} before, ${r.aumDifference.after} after`, "", "Checks:");
  for (const c of r.checks) lines.push(`  [${c.ok ? "ok" : "FAILED"}] ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  lines.push("", `Stored files to delete after commit: ${r.files.keys.length} named objects, ${r.files.prefixes.length} folders`);
  return lines.join("\n");
}
