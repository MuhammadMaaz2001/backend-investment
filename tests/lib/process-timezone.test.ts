import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Client } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { DB_SESSION_OPTIONS, PG_UTC_TYPES } from "../../src/lib/dbSession";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { getAdminStats } from "../../src/dashboard/stats";
import { computeAum } from "../../src/dashboard/aum";
import { getRefund } from "../../src/refunds/service";
import { scrubRefundApprovalPayloads } from "../../scripts/lib/encryptFields";
import { createField, createRole, createTestTemplate } from "../factories/esign";
import { createActiveInvestment } from "../factories/dashboard";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseRefund,
  reconciliationRefundBody,
  rejectRequest,
} from "../factories/refunds";

// The Node process's own time zone must never reach a stored or read time. Timestamp columns are TIMESTAMP(3) WITHOUT time zone holding UTC
// and every app connection's session is UTC (lib/dbSession.ts, tests/lib/sql-utc-now.test.ts), but the PROCESS's zone is another matter: a
// plain node-postgres client reads such a column in it and sends a bound Date in it. On a dev machine in Asia/Karachi a template version
// published at 06:04 UTC read back as 01:04 that way, while the row itself was right. Here the app runs in a zone either side of UTC and every
// time it stores is the app's clock; and every plain pg client in src/ and scripts/ is built with the UTC settings.

const SECOND = 1000;
const DAY = 24 * 3_600_000;
const POSITION = (y: number) => ({ xFrac: 0.1, yFrac: y, widthFrac: 0.3, heightFrac: 0.02 });

/** A TIMESTAMP's text (`2026-10-26 06:04:16.533`) as the UTC instant it holds. */
const utc = (text: string) => new Date(`${text.replace(" ", "T")}Z`);
const within = (d: Date, from: Date, to: Date) => d.getTime() >= from.getTime() - SECOND && d.getTime() <= to.getTime() + SECOND;
const closeTo = (a: Date, b: Date, ms = SECOND) => Math.abs(a.getTime() - b.getTime()) <= ms;

/** A draft that passes every publish rule (as tests/esign/template-builder.test.ts builds one). */
async function publishableDraft() {
  const template = await createTestTemplate({ name: PRIMARY_AGREEMENT_TEMPLATE_NAME, activate: false, displayName: "Investment Agreement" });
  const role = await createRole(template.id, "investor", { required: true, signingOrder: 1 });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "investor.fullName", label: "Investor Name", position: POSITION(0.1) });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "investment.principal", label: "Amount", position: POSITION(0.2) });
  await createField(template.id, { templateRoleId: role.id, dataBinding: "package.name", label: "Package", position: POSITION(0.3) });
  await createField(template.id, { templateRoleId: role.id, type: "signature", fillMode: "signature", label: "Investor Signature", page: 2, position: POSITION(0.8) });
  return template;
}

async function storedTemplateTimes(id: string) {
  const [row] = await prisma.$queryRaw<{ created_at: string; first_published_at: string | null }[]>`
    SELECT created_at::text AS created_at, first_published_at::text AS first_published_at FROM esign_templates WHERE id = ${id}::uuid`;
  return { createdAt: utc(row.created_at), firstPublishedAt: row.first_published_at === null ? null : utc(row.first_published_at) };
}

async function auditTime(entityId: string, action: string) {
  const [row] = await prisma.$queryRaw<{ created_at: string }[]>`
    SELECT created_at::text AS created_at FROM audit_logs WHERE entity_id = ${entityId}::uuid AND action = ${action} ORDER BY created_at LIMIT 1`;
  return utc(row.created_at);
}

async function withPlainPg<T>(fn: (db: Client) => Promise<T>, settings: { types?: typeof PG_UTC_TYPES } = {}): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL, options: DB_SESSION_OPTIONS, ...settings });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

describe.each([
  { zone: "Asia/Karachi", januaryOffset: -300 },
  { zone: "America/Los_Angeles", januaryOffset: 480 },
])("with the process in $zone", ({ zone, januaryOffset }) => {
  const original = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = zone;
    // Node re-reads TZ on assignment: prove the zone really took, or every check below would pass in UTC.
    expect(new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset()).toBe(januaryOffset);
  });
  afterAll(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it("an agreement version registered, copied and published (the super admin alone) stores the app's clock, and every reader shows it", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const before = new Date();
    const v1 = await publishableDraft();
    expect((await request(app).post(`/admin/esign/templates/${v1.id}/publish`).set(superAdmin.headers).send({})).body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    const copied = await request(app).post(`/admin/esign/templates/${v1.id}/versions`).set(superAdmin.headers).send({});
    expect(copied.status).toBe(201);
    const v2 = copied.body.template.id as string;
    expect((await request(app).post(`/admin/esign/templates/${v2}/publish`).set(superAdmin.headers).send({})).body.approvalRequest.status).toBe("approved");
    const after = new Date();

    for (const [id, createdBy] of [[v1.id, "esign_template_created"], [v2, "esign_template_version_copied"]] as const) {
      const stored = await storedTemplateTimes(id);
      expect(within(stored.createdAt, before, after)).toBe(true);
      expect(within(stored.firstPublishedAt!, before, after)).toBe(true);
      expect(closeTo(stored.createdAt, await auditTime(id, createdBy))).toBe(true);
      expect(closeTo(stored.firstPublishedAt!, await auditTime(id, "esign_template_published"))).toBe(true);

      // Prisma's read and the admin API show exactly what is stored.
      const model = await prisma.esignTemplate.findUniqueOrThrow({ where: { id } });
      expect(model.createdAt.getTime()).toBe(stored.createdAt.getTime());
      expect(model.firstPublishedAt!.getTime()).toBe(stored.firstPublishedAt!.getTime());
      const detail = await request(app).get(`/admin/esign/templates/${id}`).set(superAdmin.headers);
      expect(detail.body.template).toMatchObject({ createdAt: stored.createdAt.toISOString(), firstPublishedAt: stored.firstPublishedAt!.toISOString() });
    }
  });

  it("raw SQL binding the app's clock (a rejected refund settled on read) stores it", async () => {
    const funded = await createFundedInvestment();
    const raised = await raiseRefund(await createAdminWith(["finance_admin"]), investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);
    expect((await rejectRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId)).status).toBe(200);
    const before = new Date();
    await getRefund(raised.body.refund.id); // the raw `updated_at = ${new Date()}` UPDATE
    const after = new Date();
    const [row] = await prisma.$queryRaw<{ status: string; updated_at: string }[]>`SELECT status::text AS status, updated_at::text AS updated_at FROM refunds WHERE id = ${raised.body.refund.id}::uuid`;
    expect(row.status).toBe("rejected");
    expect(within(utc(row.updated_at), before, after)).toBe(true);
  });

  it("a bound Date cast to a DATE is its UTC day, either side of local midnight", async () => {
    for (const at of ["2026-03-14T00:00:00.000Z", "2026-03-14T00:30:00.000Z", "2026-03-14T23:30:00.000Z"]) {
      const [row] = await prisma.$queryRaw<{ day: string }[]>`SELECT (${new Date(at)}::date)::text AS day`;
      expect(row.day, at).toBe("2026-03-14");
    }
  });

  it("AUM by month follows the clock it is given, near a month's edge too (not the database's now())", async () => {
    await createActiveInvestment({ principal: "50000.00" });
    const locked = (await computeAum()).capitalLocked.amount;
    const today = new Date();
    // Three months on: 02:00 UTC on the 1st (still the month before in Los Angeles) and 22:00 UTC on the last day (the next month in Karachi).
    for (const at of [new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 3, 1, 2)), new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 4, 0, 22))]) {
      const rows = (await getAdminStats(["finance_admin"], at)).aumByMonth!;
      expect(rows[11], at.toISOString()).toMatchObject({ month: at.toISOString().slice(0, 7), amount: locked });
      expect(rows.slice(0, 8).every((r) => r.amount === "0.00")).toBe(true);
    }
  });

  it("the field-encryption script's audit entry carries the app's clock", async () => {
    const typedAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: "GB82WEST12345698765432", accountNumber: "12345698765432", routingNumber: "40-47-84", swiftBic: "BARCGB22" };
    const deposit = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const raised = await raiseRefund(await createAdminWith(["finance_admin"]), reconciliationRefundBody(deposit.reconciliation.id, { bankAccount: typedAccount }));
    expect(raised.status).toBe(201);
    // Put the whole destination back into the payload, as requests raised before it was kept out still hold it.
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: raised.body.refund.id } });
    const stored = (await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequestId } })).payload as Record<string, unknown>;
    const { accountReference: _a, destinationFingerprint: _f, ...rest } = stored;
    await prisma.$executeRawUnsafe(`UPDATE approval_requests SET payload = $1::jsonb WHERE id = $2::uuid`, JSON.stringify({ ...rest, destination: refund.destination }), raised.body.approvalRequestId);

    const before = new Date();
    expect(await withPlainPg((db) => scrubRefundApprovalPayloads(db), { types: PG_UTC_TYPES })).toEqual({ found: 1, rewritten: 1, failed: 0 });
    const after = new Date();
    expect(within(await auditTime(raised.body.approvalRequestId, "approval_payload_redacted"), before, after)).toBe(true);
    expect((await approveRequest(await createAdminWith(["admin"]), raised.body.approvalRequestId)).status).toBe(200); // still decidable
  });

  it("a plain pg client is off by the zone's offset unless it uses PG_UTC_TYPES and binds ISO text (so the checks above would see a shift)", async () => {
    const template = await createTestTemplate({ activate: false });
    const truth = (await storedTemplateTimes(template.id)).createdAt;
    const select = "SELECT created_at, '2026-03-14'::date AS day FROM esign_templates WHERE id = $1::uuid";

    const plain = (await withPlainPg((db) => db.query(select, [template.id]))).rows[0];
    const shift = plain.created_at.getTime() - truth.getTime();
    expect(shift).not.toBe(0);
    expect(shift).toBe(plain.created_at.getTimezoneOffset() * 60_000);
    expect(plain.day).toBeInstanceOf(Date); // a local midnight

    const fixed = (await withPlainPg((db) => db.query(select, [template.id]), { types: PG_UTC_TYPES })).rows[0];
    expect(fixed.created_at.getTime()).toBe(truth.getTime());
    expect(fixed.day).toBe("2026-03-14");

    const moment = new Date("2026-10-26T06:04:47.538Z");
    const bound = await withPlainPg((db) => db.query("SELECT ($1::timestamp)::text AS as_date, ($2::timestamp)::text AS as_iso", [moment, moment.toISOString()]), { types: PG_UTC_TYPES });
    expect(bound.rows[0].as_iso).toBe("2026-10-26 06:04:47.538");
    expect(bound.rows[0].as_date).not.toBe("2026-10-26 06:04:47.538"); // a bound Date goes as local wall-clock time
  });
});

describe("every plain pg client in src/ and scripts/ is built with the UTC settings", () => {
  const ROOTS = ["src", "scripts"];
  const SKIP = [/^src[\\/]generated[\\/]/];
  // Builds a pool from its caller's config; the app's own connections go through Prisma's adapter, which has its own parsers.
  const ALLOWED = ["src/lib/serialisedPool.ts"];
  const CONSTRUCTOR = /\bnew\s+(?:pg\.)?(?:Client|Pool)\s*\(/g;

  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });

  /** Each `new Client(…)` / `new Pool(…)` call in the source, with its arguments, and whether they carry both settings. */
  function plainClients(source: string): { call: string; utc: boolean }[] {
    const out: { call: string; utc: boolean }[] = [];
    for (const match of source.matchAll(CONSTRUCTOR)) {
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < source.length; end += 1) {
        if (source[end] === "(") depth += 1;
        else if (source[end] === ")" && --depth === 0) break;
      }
      const call = source.slice(match.index, end + 1);
      out.push({ call, utc: call.includes("DB_SESSION_OPTIONS") && call.includes("PG_UTC_TYPES") });
    }
    return out;
  }

  it("finds them and none lacks options: DB_SESSION_OPTIONS and types: PG_UTC_TYPES", () => {
    const offenders: string[] = [];
    let found = 0;
    for (const root of ROOTS) {
      for (const file of files(root)) {
        const rel = relative(".", file).replace(/\\/g, "/");
        if (SKIP.some((re) => re.test(rel)) || ALLOWED.includes(rel)) continue;
        for (const { call, utc } of plainClients(readFileSync(file, "utf8"))) {
          found += 1;
          if (!utc) offenders.push(`${rel}: ${call.replace(/\s+/g, " ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    expect(found).toBeGreaterThan(0); // scripts/encrypt-fields.ts
  });

  it("is not vacuous: a client missing either setting is caught, and other classes are not counted", () => {
    expect(plainClients("const db = new Client({ connectionString: process.env.DATABASE_URL });")).toEqual([{ call: "new Client({ connectionString: process.env.DATABASE_URL })", utc: false }]);
    expect(plainClients("new pg.Pool({ connectionString, options: DB_SESSION_OPTIONS })")[0].utc).toBe(false);
    expect(plainClients("new Client({ connectionString: url(), types: PG_UTC_TYPES })")[0].utc).toBe(false);
    expect(plainClients("new pg.Client({ connectionString: url(), options: DB_SESSION_OPTIONS, types: PG_UTC_TYPES })")[0].utc).toBe(true);
    expect(plainClients("new S3Client({ region }); new Redis(url); class X extends pg.Client {}")).toEqual([]);
  });
});
