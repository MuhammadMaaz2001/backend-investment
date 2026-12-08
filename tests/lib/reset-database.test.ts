import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { lastResetPath, resetDatabase, setDeadRowLimitForTests, startAsNewFileForTests } from "../helpers/db";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createValidatedAccount } from "../factories/bank";
import { createActiveFor, createReturnsPackage } from "../factories/returns";

// The between-test reset (tests/helpers/db.ts) is what lets every test start from an empty database. It
// empties only the tables that hold rows, so these tests prove it never leaves one behind, never touches the
// reference data, and takes the slow full truncate whenever it cannot be sure. Dead rows carry over between
// files, so a file's first reset counts the ones earlier files left.

const PRESERVED = ["_prisma_migrations", "roles", "permissions", "role_permissions"];

async function tablesWithRows(): Promise<string[]> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const found: string[] = [];
  for (const { tablename } of tables) {
    if (PRESERVED.includes(tablename)) continue;
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "public"."${tablename}"`);
    if (rows[0].n > 0) found.push(tablename);
  }
  return found;
}

// A realistic mess: users, profiles, a package with categories, an active investment with allocations, an
// admin, and a row in an append-only table (its trigger refuses a plain DELETE).
async function makeMess() {
  const { pkg } = await createReturnsPackage({ weights: ["0.6000", "0.4000"] });
  const active = await createActiveFor(pkg.id, { start: "2026-01-01" });
  await createAdmin({ roles: ["admin"] });
  const account = await createValidatedAccount(active.investorProfile.id, "Amara Okafor");
  await prisma.investingAccountChange.create({
    data: { investingAccountId: account.id, investorId: active.investorProfile.id, kind: "first_entry", changedFields: ["bankDetails"], newMasked: {}, confirmedBy: active.user.id, createdAt: new Date() },
  });
}

// Deletes every row a mess left from a session of its own that then disconnects, as an earlier test file's
// resets do, and waits until Postgres counts at least that many dead rows.
async function deleteFromAnotherSession(): Promise<void> {
  const other = new Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  let deleted = 0;
  try {
    const { rows } = await other.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
    await other.query("BEGIN");
    await other.query("SET LOCAL session_replication_role = replica");
    for (const { tablename } of rows) {
      if (!PRESERVED.includes(tablename)) deleted += (await other.query(`DELETE FROM "public"."${tablename}"`)).rowCount ?? 0;
    }
    await other.query("COMMIT");
  } finally {
    await other.end();
  }
  expect(deleted).toBeGreaterThan(8);
  await vi.waitFor(async () => {
    const rows = await prisma.$queryRaw<{ n: number }[]>`SELECT COALESCE(sum(n_dead_tup), 0)::int AS n FROM pg_stat_user_tables WHERE schemaname = 'public'`;
    expect(rows[0].n).toBeGreaterThanOrEqual(deleted);
  }, { timeout: 15_000, interval: 100 });
}

describe("resetDatabase", () => {
  afterEach(() => setDeadRowLimitForTests(undefined));

  it("empties every table a test wrote to and leaves the reference data alone", async () => {
    const rolesBefore = await prisma.role.count();
    expect(rolesBefore).toBeGreaterThan(0);

    await makeMess();
    expect((await tablesWithRows()).length).toBeGreaterThan(8);

    await resetDatabase();

    expect(await tablesWithRows()).toEqual([]);
    expect(await prisma.role.count()).toBe(rolesBefore);
  });

  it("does it by deleting only what is there, once the file's first reset has been done", async () => {
    await makeMess();
    await resetDatabase();
    expect(lastResetPath()).toBe("incremental");

    // Nothing written: nothing to do, still the quick way.
    await resetDatabase();
    expect(lastResetPath()).toBe("incremental");
    expect(await tablesWithRows()).toEqual([]);
  });

  it("rows come back in the order they were inserted, as in a freshly truncated table", async () => {
    for (let round = 0; round < 3; round += 1) {
      await createAdmin({ roles: ["admin"] });
      await createApprovedInvestor();
      await createAdmin({ roles: ["admin"] });
      await resetDatabase();
    }
    const order: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const created = await prisma.user.create({ data: { email: `order-${i}@test.example.local`, password: "x", status: "active", emailVerified: true, createdAt: new Date(), updatedAt: new Date() } });
      order.push(created.id);
    }
    const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM users`;
    expect(rows.map((r) => r.id)).toEqual(order);
  });

  it("takes the full truncate when another session is in the middle of a transaction", async () => {
    await makeMess();
    const straggler = new Client({ connectionString: process.env.DATABASE_URL });
    await straggler.connect();
    try {
      await straggler.query("BEGIN");
      await straggler.query("SELECT 1");

      await resetDatabase();

      expect(lastResetPath()).toBe("full");
      expect(await tablesWithRows()).toEqual([]);
    } finally {
      await straggler.query("ROLLBACK");
      await straggler.end();
    }

    // Once the other session is done, the quick way is back.
    await createAdmin({ roles: ["admin"] });
    await resetDatabase();
    expect(lastResetPath()).toBe("incremental");
    expect(await tablesWithRows()).toEqual([]);
  });

  it("a new file's first reset is the quick way too, unless the dead rows earlier files left reach the limit", async () => {
    await makeMess();
    await deleteFromAnotherSession();

    // Under the limit: a new file starts the quick way.
    setDeadRowLimitForTests(Number.MAX_SAFE_INTEGER);
    startAsNewFileForTests();
    await makeMess();
    await resetDatabase();
    expect(lastResetPath()).toBe("incremental");
    expect(await tablesWithRows()).toEqual([]);

    // The dead rows the earlier file left count against the limit: the full truncate, which clears them.
    setDeadRowLimitForTests(1);
    startAsNewFileForTests();
    await makeMess();
    await resetDatabase();
    expect(lastResetPath()).toBe("full");
    expect(await tablesWithRows()).toEqual([]);

    // And after it, the quick way again.
    setDeadRowLimitForTests(undefined);
    await createAdmin({ roles: ["admin"] });
    await resetDatabase();
    expect(lastResetPath()).toBe("incremental");
  });
});
