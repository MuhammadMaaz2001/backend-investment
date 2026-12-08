import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Client } from "pg";
import * as ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getRefund } from "../../src/refunds/service";
import { moveClockTo, restoreClock } from "../../scripts/lib/movedClock";
import { createDraftPackage } from "../factories/catalog";
import { createUser } from "../factories/users";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseRefund, rejectRequest } from "../factories/refunds";
import { activeInvestor, publishedBatch } from "../factories/statements";

// Timestamp columns are TIMESTAMP(3) WITHOUT time zone, holding UTC (Prisma's convention). A raw `now()` written into one is converted to the
// session's time zone first: on the dev server (America/Los_Angeles) it stored Pacific wall-clock time, and the admin portal showed a batch
// published at 4:23 PM as notified at 9:23 AM. Two things now stand in the way: raw SQL binds the app's clock (`${new Date()}`, which the pg
// adapter sends as UTC and which follows a moved clock like Prisma's own writes), and every app connection's session is UTC (lib/dbSession.ts).

const FAR_ZONE = "Pacific/Kiritimati"; // UTC+14, no daylight saving
const SECONDS = 1000;
const DAY = 24 * 3_600_000;
const closeTo = (a: Date, b: Date, withinMs = 10 * SECONDS) => Math.abs(a.getTime() - b.getTime()) <= withinMs;

describe("a bound Date, in a session far from UTC", () => {
  it("stores the same instant a Prisma write stores, where a bare now() is 14 hours out", async () => {
    const { user } = await createUser();
    const before = new Date();
    const [bound, bare] = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${FAR_ZONE}'`);
      await tx.$executeRaw`UPDATE users SET updated_at = ${new Date()} WHERE id = ${user.id}::uuid`;
      const fixed = (await tx.user.findUniqueOrThrow({ where: { id: user.id } })).updatedAt;
      await tx.$executeRaw`UPDATE users SET updated_at = now() WHERE id = ${user.id}::uuid`;
      return [fixed, (await tx.user.findUniqueOrThrow({ where: { id: user.id } })).updatedAt];
    });
    const prismaWritten = (await prisma.user.update({ where: { id: user.id }, data: { updatedAt: new Date() } })).updatedAt;

    expect(closeTo(bound, before)).toBe(true);
    expect(closeTo(bound, prismaWritten)).toBe(true);
    // The old way, for contrast: the session's wall clock, read back as if it were UTC.
    expect(Math.round((bare.getTime() - bound.getTime()) / 3_600_000)).toBe(14);
  });
});

describe("every app connection is UTC, even when the database's default zone is not", () => {
  beforeAll(async () => {
    await prisma.$executeRawUnsafe(`ALTER DATABASE bricketx_portal_test SET timezone TO '${FAR_ZONE}'`);
    await prisma.$disconnect(); // the next query opens fresh connections, which read the database's default
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe("ALTER DATABASE bricketx_portal_test RESET timezone");
    await prisma.$disconnect();
  });

  it("a fresh app connection reports UTC, while a connection without the app's options gets +14 (so the setting really took)", async () => {
    const [{ tz }] = await prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
    expect(tz).toBe("UTC");
    const plain = new Client({ connectionString: process.env.DATABASE_URL });
    await plain.connect();
    try {
      expect((await plain.query("SELECT current_setting('TimeZone') AS tz")).rows[0].tz).toBe(FAR_ZONE);
    } finally {
      await plain.end();
    }
  });

  it("so even a bare now() in raw SQL, on an app connection, stores UTC", async () => {
    const { user } = await createUser();
    await prisma.$executeRaw`UPDATE users SET updated_at = now() WHERE id = ${user.id}::uuid`;
    expect(closeTo((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).updatedAt, new Date())).toBe(true);
  });

  it("announcing a published batch stamps notified_at at the moment the batch was published (Prisma-written)", async () => {
    await activeInvestor();
    const { batch } = await publishedBatch();
    const items = await prisma.statementBatchItem.findMany({ where: { batchId: batch.id } });
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.notifiedAt).not.toBeNull();
      expect(closeTo(item.notifiedAt!, batch.publishedAt!)).toBe(true);
      expect(closeTo(item.updatedAt, new Date())).toBe(true);
    }
  });

  it("a column left to Prisma's @default(now()) is UTC too", async () => {
    const pkg = await createDraftPackage();
    await prisma.packageRoiTier.deleteMany({ where: { packageId: pkg.id } });
    const tier = await prisma.packageRoiTier.create({ data: { packageId: pkg.id, tenureYears: 1, roiMin: "5.00", roiMax: "9.00" } });
    expect(closeTo(tier.createdAt, new Date())).toBe(true);
  });
});

describe("a raw write follows the app's clock, moved or not", () => {
  async function rejectedRefund() {
    const funded = await createFundedInvestment();
    const raised = await raiseRefund(await createAdminWith(["finance_admin"]), investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);
    expect((await rejectRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId)).status).toBe(200);
    return raised.body as { refund: { id: string }; approvalRequestId: string };
  }

  it("a refund marked rejected has an updated_at next to the decision's (Prisma-written) time", async () => {
    const raised = await rejectedRefund();
    await getRefund(raised.refund.id); // settles rejected refunds first (the raw UPDATE), as every read does
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: raised.refund.id } });
    const decision = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.approvalRequestId } });
    expect(refund.status).toBe("rejected");
    expect(closeTo(refund.updatedAt, decision.decidedAt!)).toBe(true);
  });

  it("under a moved clock (as the dev seeds run), the raw UPDATE stores the moved time, not the database's", async () => {
    const raised = await rejectedRefund();
    const moved = new Date(Date.now() + 40 * DAY);
    moveClockTo(moved);
    try {
      await getRefund(raised.refund.id);
    } finally {
      restoreClock();
    }
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: raised.refund.id } });
    expect(refund.status).toBe("rejected");
    expect(closeTo(refund.updatedAt, moved)).toBe(true);
    expect(refund.updatedAt.getTime() - Date.now()).toBeGreaterThan(39 * DAY); // not the database's own, real, now()
  });
});

describe("no raw SQL writes the server's local time", () => {
  // now(), CURRENT_TIMESTAMP and LOCALTIMESTAMP are the database's clock, not the app's (they ignore a moved clock), and in a
  // timestamp-without-time-zone column they take the session's zone. Raw SQL binds `${new Date()}`, a read too; a plain pg client binds
  // `new Date().toISOString()` (scripts/lib/encryptFields.ts), as it would send a Date in the process's local zone. No exception, not even
  // `now() AT TIME ZONE 'UTC'`: that is the right zone but still the database's clock.
  const LOCAL_TIME = /(?<!\.|static\s)\b(?:now\(\)|current_timestamp\b|localtimestamp\b|current_date\b|localtime\b)/i;
  const ROOTS = ["src", "scripts"];
  const SKIP = [/^src[\\/]generated[\\/]/];
  // Where SQL is written: a template tagged with one of these, and the first argument of one of these calls.
  const SQL_TAGS = /(?:\$queryRaw|\$executeRaw|\bPrisma\.sql)$/;
  const SQL_CALLS = /(?:\$queryRawUnsafe|\$executeRawUnsafe|\bPrisma\.raw|\.query)$/;

  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.(ts|sql)$/.test(path) ? [path] : [];
    });

  /**
   * The SQL in a file, line by line: a .sql file whole; in TypeScript only the literal text of a raw-query template or string (parsed, so never
   * a `${…}` expression, a comment or other code: a JavaScript `now()` such as src/lib/logFiles.ts's clock is not SQL).
   */
  function sqlLines(source: string, fileName: string): { line: string; n: number }[] {
    if (fileName.endsWith(".sql")) return source.split("\n").map((line, i) => ({ line, n: i + 1 }));
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out: { line: string; n: number }[] = [];
    const take = (node: ts.Node) => {
      const parts = ts.isTemplateExpression(node) ? [node.head, ...node.templateSpans.map((s) => s.literal)] : ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node) ? [node] : [];
      for (const part of parts) {
        const first = sf.getLineAndCharacterOfPosition(part.getStart(sf)).line;
        part.getText(sf).split("\n").forEach((line, i) => out.push({ line, n: first + i + 1 }));
      }
    };
    const visit = (node: ts.Node) => {
      if (ts.isTaggedTemplateExpression(node) && SQL_TAGS.test(node.tag.getText(sf))) take(node.template);
      else if (ts.isCallExpression(node) && node.arguments.length > 0 && SQL_CALLS.test(node.expression.getText(sf))) take(node.arguments[0]);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  it("finds none in src/ or scripts/", () => {
    const offenders: string[] = [];
    let filesWithSql = 0;
    for (const root of ROOTS) {
      for (const file of files(root)) {
        const rel = relative(".", file);
        if (SKIP.some((re) => re.test(rel))) continue;
        const lines = sqlLines(readFileSync(file, "utf8"), file);
        if (lines.length > 0) filesWithSql += 1;
        for (const { line, n } of lines) if (LOCAL_TIME.test(line)) offenders.push(`${rel}:${n}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(filesWithSql).toBeGreaterThan(50); // it really reads the raw queries (some ninety files hold one)
  });

  it("reads only SQL: a database clock in a raw query is caught, a JavaScript now() is not", () => {
    const source = [
      "await tx.$executeRaw`UPDATE users SET updated_at = now() WHERE id = ${id}::uuid`;",
      "const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM t WHERE at < CURRENT_TIMESTAMP`;",
      "const recent = Prisma.sql`AND created_at > localtimestamp`;",
      "await prisma.$executeRawUnsafe(`UPDATE t SET at = now() AT TIME ZONE 'UTC'`);",
      'await db.query("INSERT INTO t (at) VALUES (current_date)");',
      "const today = now(); // a JavaScript clock, as src/lib/logFiles.ts has",
      "await tx.$executeRaw`UPDATE users SET updated_at = ${now()} WHERE id = ${id}::uuid`; // the app's clock, bound",
      "/* tx.$queryRaw`SELECT now()` in a comment */",
      'const label = "now()"; // a string no query is given',
    ].join("\n");
    const caught = sqlLines(source, "sample.ts").filter(({ line }) => LOCAL_TIME.test(line)).map(({ n }) => n);
    expect([...new Set(caught)]).toEqual([1, 2, 3, 4, 5]);
    expect(sqlLines("UPDATE t SET at = now();", "sample.sql").some(({ line }) => LOCAL_TIME.test(line))).toBe(true);
  });

  it("is not vacuous: it catches each form, the UTC-converted one too", () => {
    for (const bad of ["SET updated_at = now()", "SET x = CURRENT_TIMESTAMP", "VALUES (LOCALTIMESTAMP)", "WHERE d < current_date", "SELECT date_trunc('month', (now() AT TIME ZONE 'UTC'))"]) expect(LOCAL_TIME.test(bad), bad).toBe(true);
    for (const ok of ["SET x = ${now}", "date_trunc('month', ${now}::timestamp)", "static now(): number {", "performance.now()", "const t = Date.now()".replace(/Date\.now\(\)/, "")]) expect(LOCAL_TIME.test(ok), ok).toBe(false);
  });
});
