import { describe, expect, it } from "vitest";
import pg from "pg";
import { createSerialisedPool } from "../../src/lib/serialisedPool";
import { prisma } from "../../src/lib/prisma";
import { createApprovedInvestor } from "../factories/users";
import { createReturnsPackage } from "../factories/returns";
import { createTestInvestment } from "../factories/investments";

// A connection takes one query at a time. Counted by wrapping pg's own Client.query underneath the pool's wrapper: a query that finds another still
// running is exactly what pg warns about.
function countOverlaps() {
  const original = pg.Client.prototype.query;
  const seen = { overlaps: 0, calls: 0 };
  (pg.Client.prototype as unknown as { query: unknown }).query = function (this: { _activeQuery?: unknown; activeQuery?: unknown }, ...args: unknown[]) {
    seen.calls += 1;
    if (this._activeQuery) seen.overlaps += 1;
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  };
  return { seen, restore: () => ((pg.Client.prototype as unknown as { query: unknown }).query = original) };
}

describe("the pool the app uses", () => {
  it("runs queries started together on one connection one after the other, in the order asked, with the same results", async () => {
    const { seen, restore } = countOverlaps();
    const pool = createSerialisedPool({ connectionString: process.env.DATABASE_URL });
    try {
      const client = await pool.connect();
      const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => client.query(`select pg_sleep(0.02), ${n} as n`)));
      expect(answers.map((a) => a.rows[0].n)).toEqual([1, 2, 3, 4, 5]);
      expect(seen).toEqual({ overlaps: 0, calls: 5 });
      client.release();
    } finally {
      restore();
      await pool.end();
    }
  });

  it("without it the same five queries do overlap (so the check above means something)", async () => {
    const { seen, restore } = countOverlaps();
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const client = await pool.connect();
      await Promise.all([1, 2, 3, 4, 5].map((n) => client.query(`select pg_sleep(0.02), ${n} as n`)));
      expect(seen.overlaps).toBeGreaterThan(0);
      client.release();
    } finally {
      restore();
      await pool.end();
    }
  });

  it("an error in one query does not stop the ones after it, and callback-style queries (pool.query) still work", async () => {
    const pool = createSerialisedPool({ connectionString: process.env.DATABASE_URL });
    try {
      const client = await pool.connect();
      const settled = await Promise.allSettled([client.query("select 1 as n"), client.query("select nope"), client.query("select 3 as n")]);
      expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
      client.release();
      expect((await pool.query("select 7 as n")).rows[0].n).toBe(7);
      const viaCallback = await new Promise<number>((resolve, reject) => pool.query("select 8 as n", (err, res) => (err ? reject(err) : resolve(res.rows[0].n))));
      expect(viaCallback).toBe(8);
    } finally {
      await pool.end();
    }
  });

  it("Prisma's relation loads inside a transaction no longer overlap", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor();
    await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "draft" });
    await prisma.$disconnect(); // so the connections used below are opened after the count starts
    const { seen, restore } = countOverlaps();
    try {
      await prisma.$transaction(async (tx) => {
        await tx.investment.findMany({ take: 1, include: { package: true, allocations: true, investor: { include: { user: true } } } });
      });
      expect(seen.calls).toBeGreaterThan(1);
      expect(seen.overlaps).toBe(0);
    } finally {
      restore();
    }
  });
});
