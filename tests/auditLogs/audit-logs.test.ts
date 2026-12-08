import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { AUDIT_LOG_EXPORT_MAX_ROWS } from "../../src/config/constants";
import { csvField } from "../../src/auditLogs/service";
import { AUDIT_ACTIONS } from "../../src/auditLogs/actions";
import { redactDetails } from "../../src/auditLogs/redact";
import { authHeaderFor } from "../helpers/auth";
import { createAdmin, createUser } from "../factories/users";

const asAdmin = async (roles: string[] = ["admin"]) => {
  const { user } = await createAdmin({ roles });
  return { user, headers: authHeaderFor(user.id, { roles }) };
};

let tick = 0;
/** Writes an entry the way the app does (JSON text in `details`), with a chosen time so ordering and date filters are exact. */
async function seed(entry: { actor?: string | null; action?: string; entity?: string; entityId?: string | null; details?: unknown; rawDetails?: string | null; ip?: string | null; at?: string }) {
  tick += 1;
  return prisma.auditLog.create({
    data: {
      actor: entry.actor ?? null,
      action: entry.action ?? "test_action",
      entity: entry.entity ?? "thing",
      entityId: entry.entityId ?? null,
      details: entry.rawDetails !== undefined ? entry.rawDetails : entry.details !== undefined ? JSON.stringify(entry.details) : null,
      ip: entry.ip ?? null,
      createdAt: new Date(entry.at ?? new Date(Date.UTC(2026, 0, 1, 0, 0, tick)).toISOString()),
    },
  });
}

/** A small CSV reader (quoted fields, doubled quotes, newlines inside quotes) so the export is checked as a spreadsheet would read it. */
function parseCsv(text: string): string[][] {
  const body = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && body[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else field += c;
  }
  return rows;
}

const get = (path: string, headers: Record<string, string>) => request(app).get(path).set(headers);

describe("who may read the audit log", () => {
  it.each(["admin", "super_admin"])("%s may list, read one, export and list the action names", async (role) => {
    const { headers } = await asAdmin([role]);
    const row = await seed({ action: "something_happened" });
    expect((await get("/admin/audit-logs", headers)).status).toBe(200);
    expect((await get(`/admin/audit-logs/${row.id}`, headers)).status).toBe(200);
    expect((await get("/admin/audit-logs/export", headers)).status).toBe(200);
    expect((await get("/admin/audit-logs/actions", headers)).status).toBe(200);
  });

  it.each(["finance_admin", "compliance_admin"])("%s is refused everywhere (403) and an export writes nothing", async (role) => {
    const { headers } = await asAdmin([role]);
    const row = await seed({});
    for (const path of ["/admin/audit-logs", `/admin/audit-logs/${row.id}`, "/admin/audit-logs/export", "/admin/audit-logs/actions"]) {
      expect({ path, status: (await get(path, headers)).status }).toEqual({ path, status: 403 });
    }
    expect(await prisma.auditLog.count({ where: { action: "audit_log_exported" } })).toBe(0);
  });

  it("an investor is refused (403), and no token is a 401", async () => {
    const { user } = await createUser();
    const row = await seed({});
    for (const path of ["/admin/audit-logs", `/admin/audit-logs/${row.id}`, "/admin/audit-logs/export", "/admin/audit-logs/actions"]) {
      expect((await get(path, authHeaderFor(user.id))).status).toBe(403);
      expect((await request(app).get(path)).status).toBe(401);
    }
  });

  it("an admin who lost the role, or was deactivated, is stopped at once, whatever the token still says", async () => {
    const { user, headers } = await asAdmin(["admin"]);
    expect((await get("/admin/audit-logs", headers)).status).toBe(200);
    await prisma.user.update({ where: { id: user.id }, data: { status: "inactive" } });
    expect((await get("/admin/audit-logs", headers)).status).toBe(401);
    await prisma.user.update({ where: { id: user.id }, data: { status: "active" } });
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    expect((await get("/admin/audit-logs", headers)).status).toBe(403);
  });
});

describe("list: filters, order and paging", () => {
  it("returns the newest first with who did it, no details, and the export limit", async () => {
    const { headers } = await asAdmin();
    const { user: actor } = await createAdmin({ roles: ["finance_admin"] });
    await seed({ actor: actor.id, action: "first", at: "2026-03-01T10:00:00Z", ip: "10.0.0.1", details: { a: 1 } });
    await seed({ actor: null, action: "second", at: "2026-03-02T10:00:00Z" });
    const res = await get("/admin/audit-logs", headers);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.exportLimit).toBe(AUDIT_LOG_EXPORT_MAX_ROWS);
    expect(res.body.entries.map((e: { action: string }) => e.action)).toEqual(["second", "first"]);
    expect(res.body.entries[0].actor).toBeNull();
    expect(res.body.entries[1]).toMatchObject({ actor: { id: actor.id, email: actor.email }, ip: "10.0.0.1", hasDetails: true });
    expect(res.body.entries[0].hasDetails).toBe(false);
    for (const entry of res.body.entries) expect(entry).not.toHaveProperty("details");
  });

  it("filters by actor, action, entity and entity id, alone and together", async () => {
    const { headers } = await asAdmin();
    const { user: a } = await createAdmin({ roles: ["admin"] });
    const { user: b } = await createAdmin({ roles: ["admin"] });
    const record = "5b0c2a64-7a54-4c52-9a4f-0f0d3a1d6a11";
    await seed({ actor: a.id, action: "login_succeeded", entity: "user" });
    await seed({ actor: a.id, action: "investment_signed", entity: "investment", entityId: record });
    await seed({ actor: b.id, action: "investment_signed", entity: "investment", entityId: record });
    await seed({ actor: b.id, action: "refund_sent", entity: "refund" });

    const total = async (query: string) => (await get(`/admin/audit-logs?${query}`, headers)).body.total;
    expect(await total(`actorId=${a.id}`)).toBe(2);
    expect(await total("action=investment_signed")).toBe(2);
    expect(await total("entity=refund")).toBe(1);
    expect(await total(`entityId=${record}`)).toBe(2);
    expect(await total(`actorId=${b.id}&action=investment_signed`)).toBe(1);
    expect(await total(`actorId=${b.id}&action=login_succeeded`)).toBe(0);
    // A filter is an exact match, not a prefix or a substring.
    expect(await total("action=investment")).toBe(0);
    // An empty box on a form means "no filter", not "match nothing".
    expect(await total("action=&entity=&actorId=")).toBe(4);
  });

  it("filters by date: a bare date covers its whole UTC day at both ends; a full time is exact", async () => {
    const { headers } = await asAdmin();
    await seed({ action: "before", at: "2026-05-09T23:59:59.999Z" });
    await seed({ action: "start", at: "2026-05-10T00:00:00Z" });
    await seed({ action: "late", at: "2026-05-11T23:59:59.999Z" });
    await seed({ action: "after", at: "2026-05-12T00:00:00Z" });
    const actions = async (query: string) => (await get(`/admin/audit-logs?${query}`, headers)).body.entries.map((e: { action: string }) => e.action).sort();

    expect(await actions("from=2026-05-10&to=2026-05-11")).toEqual(["late", "start"]);
    expect(await actions("from=2026-05-10")).toEqual(["after", "late", "start"]);
    expect(await actions("to=2026-05-10")).toEqual(["before", "start"]);
    expect(await actions("from=2026-05-10T00:00:00Z&to=2026-05-10T00:00:00Z")).toEqual(["start"]);
    expect(await actions("from=2026-05-10T00:00:00.001Z&to=2026-05-12T00:00:00Z")).toEqual(["after", "late"]);
    // A zone offset is honoured (02:00+02:00 is midnight UTC).
    expect(await actions("from=2026-05-10T02:00:00%2B02:00&to=2026-05-10")).toEqual(["start"]);
  });

  it("refuses a bad filter with 422: a range the wrong way round, a bad date, a bad id, a bad page", async () => {
    const { headers } = await asAdmin();
    for (const query of [
      "from=2026-05-12&to=2026-05-10",
      "from=yesterday",
      "from=2026-05-10T10:00:00",
      "to=2026-13-40",
      "actorId=not-a-uuid",
      "entityId=123",
      "page=0",
      "pageSize=101",
      "pageSize=0",
    ]) {
      expect({ query, status: (await get(`/admin/audit-logs?${query}`, headers)).status }).toEqual({ query, status: 422 });
      expect({ query, status: (await get(`/admin/audit-logs/export?${query}`, headers)).status }).toEqual({ query, status: query.startsWith("page") || query.startsWith("pageSize") ? 200 : 422 });
    }
    // The same day for both ends is a valid range.
    expect((await get("/admin/audit-logs?from=2026-05-10&to=2026-05-10", headers)).status).toBe(200);
  });

  it("pages without repeating or skipping a row, including entries written in the same instant", async () => {
    const { headers } = await asAdmin();
    for (let i = 0; i < 7; i += 1) await seed({ action: `same_instant_${i}`, at: "2026-06-01T12:00:00Z" });
    await seed({ action: "older", at: "2026-05-01T12:00:00Z" });
    const ids: string[] = [];
    for (const page of [1, 2, 3]) {
      const res = await get(`/admin/audit-logs?pageSize=3&page=${page}`, headers);
      expect(res.body).toMatchObject({ total: 8, page, pageSize: 3 });
      ids.push(...res.body.entries.map((e: { id: string }) => e.id));
    }
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);
    const again = await get("/admin/audit-logs?pageSize=100", headers);
    expect(again.body.entries.map((e: { id: string }) => e.id)).toEqual(ids);
    expect(again.body.entries.at(-1).action).toBe("older");
    expect((await get("/admin/audit-logs?pageSize=3&page=9", headers)).body.entries).toEqual([]);
  });

  it("reading the log writes nothing into it", async () => {
    const { headers } = await asAdmin();
    const row = await seed({});
    const before = await prisma.auditLog.count();
    await get("/admin/audit-logs", headers);
    await get(`/admin/audit-logs/${row.id}`, headers);
    expect(await prisma.auditLog.count()).toBe(before);
  });
});

describe("one entry, and what is masked", () => {
  it("returns the entry with its details; an unknown or foreign-shaped id is a 404 / 422", async () => {
    const { headers } = await asAdmin();
    const { user: actor } = await createAdmin({ roles: ["admin"] });
    const entityId = "0a3f5d7e-2b6c-4f4e-8a49-1d2c3b4a5f60";
    const row = await seed({ actor: actor.id, action: "package_published", entity: "package", entityId, ip: "203.0.113.9", details: { packageId: entityId, amount: "50000.00", reason: "launch" } });
    const res = await get(`/admin/audit-logs/${row.id}`, headers);
    expect(res.status).toBe(200);
    expect(res.body.entry).toMatchObject({
      id: row.id,
      action: "package_published",
      entity: "package",
      entityId,
      ip: "203.0.113.9",
      actor: { id: actor.id, email: actor.email },
      details: { packageId: entityId, amount: "50000.00", reason: "launch" },
      detailsMasked: false,
    });
    expect((await get("/admin/audit-logs/9f0d6b5e-2f2a-4f5b-8f1c-0a1b2c3d4e5f", headers)).status).toBe(404);
    expect((await get("/admin/audit-logs/not-an-id", headers)).status).toBe(422);
  });

  it("an entry with no details reads as null, not masked", async () => {
    const { headers } = await asAdmin();
    const row = await seed({});
    expect((await get(`/admin/audit-logs/${row.id}`, headers)).body.entry).toMatchObject({ details: null, detailsMasked: false });
  });

  it("hides secrets and masks numbers in what is stored, without touching the stored row", async () => {
    const { headers } = await asAdmin();
    const stored = {
      requestId: "keep-this",
      password: "hunter2",
      newPassword: "hunter3",
      refreshToken: "abc.def",
      accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
      mfaToken: "t",
      totpSecret: "JBSWY3DPEHPK3PXP",
      recoveryCodes: ["1111-2222"],
      code: "123456",
      emailCode: "654321",
      otp: "9",
      apiKey: "sk_live_x",
      destinationFingerprint: "bi1.deadbeef",
      iban: "GB29NWBK60161331926819",
      accountNumber: "12345678",
      localClearingCode: "021000021",
      taxId: "TAX-998877",
      identityDocumentNumber: "AB1234567",
      bank: { bankName: "NatWest", accountNumber: "87654321", nested: [{ iban: "DE89370400440532013000" }] },
      ciphertext: "bx1.k1.AAAA",
      sealed: "bx1.k1.BBBB",
      blind: "bi1.CCCC",
      note: "ordinary text stays",
    };
    const row = await seed({ details: stored });
    const res = await get(`/admin/audit-logs/${row.id}`, headers);
    const d = res.body.entry.details;
    expect(res.body.entry.detailsMasked).toBe(true);
    expect(d.requestId).toBe("keep-this");
    expect(d.note).toBe("ordinary text stays");
    for (const key of ["password", "newPassword", "refreshToken", "accessToken", "mfaToken", "totpSecret", "recoveryCodes", "code", "emailCode", "otp", "apiKey", "destinationFingerprint", "ciphertext"]) {
      expect({ key, value: d[key] }).toEqual({ key, value: "[hidden]" });
    }
    expect(d.iban).toBe("••••6819");
    expect(d.accountNumber).toBe("••••5678");
    expect(d.localClearingCode).toBe("••••0021");
    expect(d.taxId).toBe("••••8877");
    expect(d.identityDocumentNumber).toBe("••••4567");
    expect(d.bank).toEqual({ bankName: "NatWest", accountNumber: "••••4321", nested: [{ iban: "••••3000" }] });
    expect(d.sealed).toBe("[encrypted]");
    expect(d.blind).toBe("[encrypted]");
    // Nothing secret or whole survives anywhere in the response body.
    const body = JSON.stringify(res.body);
    for (const leaked of ["hunter2", "hunter3", "JBSWY3DPEHPK3PXP", "1111-2222", "123456", "654321", "sk_live_x", "GB29NWBK60161331926819", "AB1234567", "TAX-998877", "87654321", "DE89370400440532013000", "bx1.k1", "bi1.", "eyJhbGci"]) {
      expect({ leaked, found: body.includes(leaked) }).toEqual({ leaked, found: false });
    }
    // The stored row is exactly what was written: masking happens on the way out only.
    expect(JSON.parse((await prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } })).details!)).toEqual(stored);
  });

  it("masks the before/after of a corrected identity or tax number (an agreement correction), but not a phone number", async () => {
    const { headers } = await asAdmin();
    const row = await seed({
      action: "agreement_details_corrected",
      entity: "investment",
      details: {
        envelopeId: "e1",
        kycStatus: "approved",
        changes: [
          { field: "identityDocumentNumber", from: "P1234567", to: "P7654321" },
          { field: "taxId", from: null, to: "TIN-5550001" },
          { field: "phone", from: "+441234567890", to: "+441234567891" },
        ],
      },
    });
    const res = await get(`/admin/audit-logs/${row.id}`, headers);
    expect(res.body.entry.details.changes).toEqual([
      { field: "identityDocumentNumber", from: "••••4567", to: "••••4321" },
      { field: "taxId", from: null, to: "••••0001" },
      { field: "phone", from: "+441234567890", to: "+441234567891" },
    ]);
    expect(res.body.entry.detailsMasked).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/P1234567|P7654321|TIN-5550001/);
  });

  it("a value that is already masked is left alone and is not counted as a change", async () => {
    const { headers } = await asAdmin();
    const row = await seed({ action: "bank_details_changed", details: { after: { accountReference: "••••6819", bankName: "NatWest" } } });
    const res = await get(`/admin/audit-logs/${row.id}`, headers);
    expect(res.body.entry.details).toEqual({ after: { accountReference: "••••6819", bankName: "NatWest" } });
    expect(res.body.entry.detailsMasked).toBe(false);
  });

  it("details that are not JSON are not shown", async () => {
    const { headers } = await asAdmin();
    const row = await seed({ rawDetails: "password=hunter2 not json" });
    const res = await get(`/admin/audit-logs/${row.id}`, headers);
    expect(res.body.entry.detailsMasked).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("hunter2");
  });
});

describe("redactDetails on its own", () => {
  it("bounds what it returns: a very long string, a very wide array and a very deep object", () => {
    const long = redactDetails(JSON.stringify({ text: "x".repeat(5000) }));
    expect((long.value as { text: string }).text.length).toBeLessThan(2100);
    expect(long.masked).toBe(true);
    const wide = redactDetails(JSON.stringify({ ids: Array.from({ length: 500 }, (_, i) => i) }));
    expect((wide.value as { ids: unknown[] }).ids).toHaveLength(201);
    let deep: unknown = { a: "LEAFVALUE" };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(JSON.stringify(redactDetails(JSON.stringify(deep)).value)).not.toContain("LEAFVALUE");
  });

  it("keeps booleans, numbers and nulls, and masks a number held under a number key", () => {
    expect(redactDetails(JSON.stringify({ ok: true, n: 3, none: null, accountNumber: 123456789 }))).toEqual({
      value: { ok: true, n: 3, none: null, accountNumber: "••••6789" },
      masked: true,
    });
    expect(redactDetails(null)).toEqual({ value: null, masked: false });
  });
});

describe("export", () => {
  it("returns a CSV file with the filtered rows, newest first, as a spreadsheet would read it", async () => {
    const { headers } = await asAdmin();
    const { user: actor } = await createAdmin({ roles: ["admin"] });
    await seed({ actor: actor.id, action: "wanted", entity: "package", at: "2026-04-01T08:00:00Z", ip: "198.51.100.4", details: { packageId: "p1", note: 'said "hi", then\nleft' } });
    await seed({ actor: null, action: "wanted", entity: "package", at: "2026-04-02T08:00:00Z" });
    await seed({ action: "other", at: "2026-04-03T08:00:00Z" });

    const res = await get("/admin/audit-logs/export?action=wanted", headers);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/csv; charset=utf-8/);
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="audit-log-\d{8}-\d{6}\.csv"$/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-export-row-count"]).toBe("2");
    expect(res.headers["x-export-row-limit"]).toBe(String(AUDIT_LOG_EXPORT_MAX_ROWS));
    expect(res.headers["x-export-total-matching"]).toBe("2");
    expect(res.headers["x-export-truncated"]).toBe("false");

    const rows = parseCsv(res.text);
    expect(rows[0]).toEqual(["id", "time", "actor_id", "actor_name", "actor_email", "action", "entity", "entity_id", "ip", "details"]);
    expect(rows).toHaveLength(3);
    expect(rows[1].slice(1, 3)).toEqual(["2026-04-02T08:00:00.000Z", ""]);
    expect(rows[2].slice(1, 9)).toEqual(["2026-04-01T08:00:00.000Z", actor.id, "", actor.email, "wanted", "package", "", "198.51.100.4"]);
    expect(JSON.parse(rows[2][9])).toEqual({ packageId: "p1", note: 'said "hi", then\nleft' });
  });

  it("masks details exactly as the detail view does", async () => {
    const { headers } = await asAdmin();
    await seed({ action: "sensitive", details: { password: "hunter2", iban: "GB29NWBK60161331926819", changes: [{ field: "taxId", from: "A-1234", to: "B-5678" }], sealed: "bx1.k.zz" } });
    const res = await get("/admin/audit-logs/export?action=sensitive", headers);
    expect(res.text).not.toMatch(/hunter2|GB29NWBK60161331926819|A-1234|B-5678|bx1\.k/);
    const rows = parseCsv(res.text);
    expect(JSON.parse(rows[1][9])).toEqual({ password: "[hidden]", iban: "••••6819", changes: [{ field: "taxId", from: "••••1234", to: "••••5678" }], sealed: "[encrypted]" });
  });

  it("cannot be turned into a spreadsheet formula", () => {
    expect(csvField("=HYPERLINK(\"http://evil\")")).toBe(`"'=HYPERLINK(""http://evil"")"`);
    for (const lead of ["+", "-", "@", "\t", "\r"]) expect(csvField(`${lead}1`)).toBe(`"'${lead}1"`);
    expect(csvField("plain")).toBe('"plain"');
    expect(csvField(null)).toBe('""');
  });

  it("stops at the cap with the NEWEST rows and says so", async () => {
    const { headers } = await asAdmin();
    const extra = 5;
    const base = Date.UTC(2026, 0, 1);
    const rowsToWrite = Array.from({ length: AUDIT_LOG_EXPORT_MAX_ROWS + extra }, (_, i) => ({ action: "bulk", entity: "thing", details: null, createdAt: new Date(base + i * 1000) }));
    for (let i = 0; i < rowsToWrite.length; i += 2000) await prisma.auditLog.createMany({ data: rowsToWrite.slice(i, i + 2000) });
    // The list tells the screen up front.
    const list = await get("/admin/audit-logs?action=bulk&pageSize=1", headers);
    expect(list.body).toMatchObject({ total: AUDIT_LOG_EXPORT_MAX_ROWS + extra, exportLimit: AUDIT_LOG_EXPORT_MAX_ROWS });

    const res = await get("/admin/audit-logs/export?action=bulk", headers);
    expect(res.status).toBe(200);
    expect(res.headers["x-export-row-count"]).toBe(String(AUDIT_LOG_EXPORT_MAX_ROWS));
    expect(res.headers["x-export-row-limit"]).toBe(String(AUDIT_LOG_EXPORT_MAX_ROWS));
    expect(res.headers["x-export-total-matching"]).toBe(String(AUDIT_LOG_EXPORT_MAX_ROWS + extra));
    expect(res.headers["x-export-truncated"]).toBe("true");
    const rows = parseCsv(res.text);
    expect(rows).toHaveLength(AUDIT_LOG_EXPORT_MAX_ROWS + 1);
    // The newest is first and the oldest `extra` rows are the ones left out.
    expect(rows[1][1]).toBe(new Date(base + (AUDIT_LOG_EXPORT_MAX_ROWS + extra - 1) * 1000).toISOString());
    expect(rows.at(-1)![1]).toBe(new Date(base + extra * 1000).toISOString());
  }, 60_000);

  it("is itself recorded: who, which filters, how many rows, and never any content", async () => {
    const { user, headers } = await asAdmin();
    await seed({ action: "wanted", details: { password: "hunter2" } });
    await seed({ action: "unwanted" });
    const res = await get("/admin/audit-logs/export?action=wanted&from=2026-01-01", headers);
    expect(res.status).toBe(200);
    const entries = await prisma.auditLog.findMany({ where: { action: "audit_log_exported" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: user.id, entity: "audit_log", entityId: null });
    expect(JSON.parse(entries[0].details!)).toEqual({ filters: { action: "wanted", from: "2026-01-01" }, rowCount: 1, totalMatching: 1, truncated: false });
    expect(entries[0].details).not.toContain("hunter2");
    // It is not in the file it produced, but the next export sees it.
    expect(res.text).not.toContain("audit_log_exported");
    expect(parseCsv((await get("/admin/audit-logs/export?action=audit_log_exported", headers)).text)).toHaveLength(2);
  });

  it("an empty result is a header row only, not an error", async () => {
    const { headers } = await asAdmin();
    const res = await get("/admin/audit-logs/export?action=nothing_like_this", headers);
    expect(res.status).toBe(200);
    expect(parseCsv(res.text)).toHaveLength(1);
    expect(res.headers["x-export-row-count"]).toBe("0");
    expect(res.headers["x-export-truncated"]).toBe("false");
  });

  it("lets a browser on an allowed origin read the file name and the row-cap headers", async () => {
    const { headers } = await asAdmin();
    const res = await get("/admin/audit-logs/export", { ...headers, Origin: env.CORS_ALLOWED_ORIGINS[1] });
    const exposed = String(res.headers["access-control-expose-headers"]).toLowerCase();
    for (const name of ["content-disposition", "x-export-row-count", "x-export-row-limit", "x-export-total-matching", "x-export-truncated"]) expect(exposed).toContain(name);
  });
});

describe("action names", () => {
  it("lists the actions the code writes, sorted, from the code and not from the table", async () => {
    const { headers } = await asAdmin();
    // The table holds only an action the code does not know; the list must not depend on it.
    await seed({ action: "only_in_the_table" });
    const res = await get("/admin/audit-logs/actions", headers);
    expect(res.status).toBe(200);
    expect(res.body.actions).toEqual([...AUDIT_ACTIONS].sort());
    expect(res.body.actions).toEqual(expect.arrayContaining(["login_failed", "login_succeeded", "audit_log_exported", "kyc_decision", "payout_paid", "agreement_details_corrected"]));
    expect(res.body.actions).not.toContain("only_in_the_table");
    expect(new Set(res.body.actions).size).toBe(res.body.actions.length);
    for (const name of res.body.actions) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("the list is not shadowed by the id route, and an id is still read as one", async () => {
    const { headers } = await asAdmin();
    const row = await seed({});
    expect((await get("/admin/audit-logs/actions", headers)).body).toHaveProperty("actions");
    expect((await get(`/admin/audit-logs/${row.id}`, headers)).body).toHaveProperty("entry");
  });
});

describe("indexes for reading the log", () => {
  it("exist, newest-first on the time column", async () => {
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'audit_logs'`;
    const byName = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName["audit_logs_created_at_id_idx"]).toMatch(/\(created_at DESC, id DESC\)/);
    expect(byName["audit_logs_actor_created_at_idx"]).toMatch(/\(actor, created_at DESC\)/);
    expect(byName["audit_logs_entity_entity_id_created_at_idx"]).toMatch(/\(entity, entity_id, created_at DESC\)/);
    expect(byName["audit_logs_action_created_at_idx"]).toMatch(/\(action, created_at DESC\)/);
  });
});
