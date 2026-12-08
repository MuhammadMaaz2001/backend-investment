import { prisma } from "../../src/lib/prisma";

// Reference data seeded once in global-setup.ts (prisma/seed.ts — roles + role_permissions,
// which user_roles/role_permissions FK against) and never touched by tests. Everything else
// is fair game to wipe between tests, including SPVs/categories/packages, which tests create
// fresh via factories as needed.
const PRESERVED_TABLES = new Set(["_prisma_migrations", "roles", "permissions", "role_permissions"]);

// Every test starts from a database with no rows in any non-reference table. Two ways to get there:
//
//  * "full": TRUNCATE every table. Always correct, but ~0.35-0.5 s on this project's 81 tables (every
//    table is rewritten, and the foreign keys make CASCADE reach nearly all of them whatever was
//    written) — half of the suite's run time when done before each of ~1,500 tests.
//  * "incremental": find the tables that actually hold rows (one query, ~8 ms) and DELETE from just
//    those, with foreign-key and trigger checks switched off for that one transaction
//    (`session_replication_role = replica`, which TRUNCATE bypasses in the same way: the append-only
//    triggers would otherwise refuse the delete). ~30 ms. Afterwards the same query is asked again;
//    anything left means a full TRUNCATE, and anything still left after that throws.
//
// Incremental is used only when nothing makes it unsure; otherwise it is the full truncate:
//  * another session is mid-statement or mid-transaction (a straggler from the previous test — a
//    TRUNCATE waits for it, a DELETE would not, and its late write would leak into this test),
//  * a table owns a sequence/identity column (TRUNCATE ... RESTART IDENTITY resets it; DELETE would not),
//  * the role may not switch the replication role, or
//  * enough dead rows have piled up since the last full truncate (which clears them).
// Dead rows outlive a test file, so a file's first reset reads how many there are from Postgres's own count
// (pg_stat_user_tables.n_dead_tup: every DELETE and UPDATE since the tables were last truncated, by every
// earlier file) and the file then adds the rows its own resets delete. That first reset used to be a full
// truncate every time, ~1.4 s in each of ~300 files.
// global-setup.ts turns autovacuum off on the test database's tables, so a delete never lets later
// inserts reuse a freed slot: rows come back in insertion order, exactly as in a truncated table.
export type ResetPath = "incremental" | "full";

const DEAD_ROW_LIMIT = 20_000;
let deadRowLimit = DEAD_ROW_LIMIT;

interface ResetPlan {
  tables: string[];
  rowCheckSql: string;
  fullTruncateSql: string;
  incrementalAllowed: boolean;
}

// Module state is per test file (vitest isolates modules per file).
let planPromise: Promise<ResetPlan> | null = null;
let deadRowsAtFileStart: Promise<number> | null = null;
let rowsDeletedSinceFullTruncate = 0;
let incrementalRefused = false;
let lastPath: ResetPath | null = null;

const quoted = (name: string) => `"public"."${name}"`;

async function loadPlan(): Promise<ResetPlan> {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `;
  const tables = rows.map((t) => t.tablename).filter((name) => !PRESERVED_TABLES.has(name));
  const ownedSequences = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n
    FROM pg_class s JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    WHERE s.relkind = 'S'
  `;
  return {
    tables,
    rowCheckSql: tables
      .map((name) => `SELECT '${name}' AS t WHERE EXISTS (SELECT 1 FROM ${quoted(name)})`)
      .join(" UNION ALL "),
    fullTruncateSql: `TRUNCATE TABLE ${tables.map(quoted).join(", ")} RESTART IDENTITY CASCADE;`,
    incrementalAllowed: tables.length > 0 && (ownedSequences[0]?.n ?? 1) === 0,
  };
}

async function tablesWithRows(plan: ResetPlan): Promise<string[]> {
  if (plan.tables.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<{ t: string }[]>(plan.rowCheckSql);
  return rows.map((r) => r.t);
}

// Postgres updates these counts when a session's transaction ends (at most once a second, and always when it
// disconnects), so an earlier file's last deletes are in by the time a new file has started.
async function deadRowsNow(): Promise<number> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COALESCE(sum(n_dead_tup), 0)::int AS n FROM pg_stat_user_tables WHERE schemaname = 'public'
  `;
  return rows[0]?.n ?? Number.MAX_SAFE_INTEGER;
}

async function otherSessionsBusy(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND backend_type = 'client backend' AND state IS DISTINCT FROM 'idle'
  `;
  return (rows[0]?.n ?? 1) > 0;
}

async function truncateEverything(plan: ResetPlan): Promise<void> {
  await prisma.$executeRawUnsafe(plan.fullTruncateSql);
  deadRowsAtFileStart = Promise.resolve(0);
  rowsDeletedSinceFullTruncate = 0;
  lastPath = "full";
}

async function deleteFrom(plan: ResetPlan, dirty: string[]): Promise<boolean> {
  try {
    const results = await prisma.$transaction([
      prisma.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      ...dirty.map((name) => prisma.$executeRawUnsafe(`DELETE FROM ${quoted(name)}`)),
    ]);
    rowsDeletedSinceFullTruncate += results.slice(1).reduce<number>((sum, n) => sum + Number(n), 0);
    lastPath = "incremental";
    return true;
  } catch {
    // Most likely the role is not allowed to switch the replication role: never try again.
    incrementalRefused = true;
    return false;
  }
}

export async function resetDatabase(): Promise<void> {
  planPromise ??= loadPlan();
  const plan = await planPromise;
  if (plan.tables.length === 0) return;
  deadRowsAtFileStart ??= deadRowsNow();

  const mayDelete =
    plan.incrementalAllowed &&
    !incrementalRefused &&
    (await deadRowsAtFileStart) + rowsDeletedSinceFullTruncate < deadRowLimit &&
    !(await otherSessionsBusy());

  if (mayDelete) {
    const dirty = await tablesWithRows(plan);
    if (dirty.length === 0) {
      lastPath = "incremental";
      return;
    }
    if ((await deleteFrom(plan, dirty)) && (await tablesWithRows(plan)).length === 0) return;
  }

  await truncateEverything(plan);
  const left = await tablesWithRows(plan);
  if (left.length > 0) {
    throw new Error(`[test-db] Reset left rows in: ${left.join(", ")} — a test would see another test's data.`);
  }
}

// For the reset's own test: which of the two ways the last reset used.
export function lastResetPath(): ResetPath | null {
  return lastPath;
}

// For the reset's own test: how many dead rows force the full truncate (undefined: the usual limit).
export function setDeadRowLimitForTests(limit: number | undefined): void {
  deadRowLimit = limit ?? DEAD_ROW_LIMIT;
}

// For the reset's own test: forget what this file has done, as a new test file would start.
export function startAsNewFileForTests(): void {
  deadRowsAtFileStart = null;
  rowsDeletedSinceFullTruncate = 0;
  lastPath = null;
}
