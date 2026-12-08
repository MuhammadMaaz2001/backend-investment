import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getOpenApiDocument } from "../helpers/openapi";
import { sentEmails } from "../helpers/mailer";
import { FORBIDDEN_KEYS } from "../helpers/returnsVisibility";
import { createDraftPackage, TEST_BANK_DETAILS } from "../factories/catalog";
import { dataRoomAdmin, holder, insertPublishedUpdate, plainInvestor, publishedPackageId } from "../factories/dataRoom";

// PERMANENT GUARD for the package data room. What only admins may see - internal notes, version history, draft updates, preview-link
// internals, the package's receiving bank details and the default investor share - appears in NO investor-facing package response, in the
// preview response, or in a notification. Held two ways: statically over the response schemas of the investor package and notification
// operations, and over the real responses and stored notification rows, for KEYS and for the VALUES themselves.

const ADMIN_ONLY_KEYS =
  /^(internalNotes?|notes?|versions?|versionNumber|snapshot|contentHash|changes|trigger|bankDetails|bankName|accountName|accountNumber|iban|swiftBic|achRoutingNumber|fedwireRoutingNumber|defaultInvestorSharePct|roiTiers|tokenHash|revokedAt|createdBy|author|authorId)$/i;

type Json = Record<string, unknown>;

function propertyNames(node: unknown, schemas: Record<string, unknown>, seen: Set<unknown>, out: Set<string>) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  const n = node as Json;
  if (typeof n.$ref === "string") {
    propertyNames(schemas[n.$ref.replace("#/components/schemas/", "")], schemas, seen, out);
    return;
  }
  if (n.properties && typeof n.properties === "object") {
    for (const [key, value] of Object.entries(n.properties as Json)) {
      out.add(key);
      propertyNames(value, schemas, seen, out);
    }
  }
  for (const value of Object.values(n)) propertyNames(value, schemas, seen, out);
}

function keysIn(text: string): string[] {
  const found: string[] = [];
  JSON.parse(text, (key, value) => {
    if (ADMIN_ONLY_KEYS.test(key) || FORBIDDEN_KEYS.test(key)) found.push(key);
    return value;
  });
  return found;
}

describe("static: the investor package and notification operations", () => {
  it("name none of the admin-only fields in their responses", async () => {
    const { body } = await getOpenApiDocument();
    const doc = body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const operations: string[] = [];
    const offenders: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!(path === "/packages" || path.startsWith("/packages/") || path.startsWith("/notifications"))) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        operations.push(`${method.toUpperCase()} ${path}`);
        const names = new Set<string>();
        propertyNames(op.responses, doc.components.schemas, new Set(), names);
        for (const name of names) if (ADMIN_ONLY_KEYS.test(name) || FORBIDDEN_KEYS.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
      }
    }
    expect(operations).toEqual(expect.arrayContaining(["GET /packages", "GET /packages/{id}", "GET /packages/{id}/updates", "GET /packages/{id}/preview"]));
    expect(offenders).toEqual([]);
  });

  it("is not vacuous: the admin responses it skips DO carry those names", async () => {
    const { body } = await getOpenApiDocument();
    const doc = body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const names = new Set<string>();
    for (const path of ["/admin/packages/{id}", "/admin/packages/{id}/notes", "/admin/packages/{id}/versions", "/admin/packages/{id}/versions/{versionNumber}"]) {
      for (const op of Object.values(doc.paths[path] ?? {})) propertyNames(op.responses, doc.components.schemas, new Set(), names);
    }
    for (const expected of ["bankDetails", "defaultInvestorSharePct", "roiTiers", "notes", "snapshot", "contentHash", "changes"]) {
      if (expected === "notes") continue; // the notes list names its list `items`; its entity carries `author` and `body`
      expect(names.has(expected), expected).toBe(true);
    }
    expect(names.has("author")).toBe(true);
  });
});

describe("at run time: real responses and stored notifications", () => {
  it("carry no note, version, draft update, bank detail or default share, as keys or as values", async () => {
    const { user: admin, h: adminHeaders } = await dataRoomAdmin();
    const SHARE = "73.5";
    const id = await publishedPackageId({ defaultInvestorSharePct: SHARE });
    const reader = await holder(id);
    const outsider = await plainInvestor();

    // The admin-only material, all of it present.
    await request(app).post(`/admin/packages/${id}/notes`).set(adminHeaders).send({ body: "SECRET-NOTE-ZZ" });
    await request(app).put(`/admin/packages/${id}/content`).set(adminHeaders).send({ faqs: [{ question: "Is it safe?", answerHtml: "<p>Yes.</p>" }], keyInfo: [{ label: "Tenure", value: "3 years" }] });
    const draftUpdate = await request(app).post(`/admin/packages/${id}/updates`).set(adminHeaders).send({ title: "SECRET-DRAFT-ZZ", bodyHtml: "<p>SECRET-DRAFT-BODY-ZZ</p>" });
    expect(draftUpdate.status).toBe(201);
    const shown = await request(app).post(`/admin/packages/${id}/updates`).set(adminHeaders).send({ title: "Visible update", bodyHtml: "<p>Milestone reached</p>" });
    expect((await request(app).post(`/admin/packages/${id}/updates/${shown.body.update.id}/publish`).set(adminHeaders)).status).toBe(200);
    const versions = await prisma.packageVersion.findMany({ where: { packageId: id } });
    expect(versions.length).toBeGreaterThanOrEqual(2);

    // A draft package with a preview link, notes and an update of its own.
    const draftPackage = (await createDraftPackage({ name: "Preview me" })).id;
    await request(app).post(`/admin/packages/${draftPackage}/notes`).set(adminHeaders).send({ body: "SECRET-NOTE-ZZ draft" });
    await insertPublishedUpdate(draftPackage, admin.id, new Date(), "Preview visible update");
    const { token } = (await request(app).post(`/admin/packages/${draftPackage}/preview-link`).set(adminHeaders)).body;

    // Positive controls: an admin DOES get these, so a pass below means something.
    const adminDetail = JSON.stringify((await request(app).get(`/admin/packages/${id}`).set(adminHeaders)).body);
    expect(adminDetail).toContain(TEST_BANK_DETAILS.accountNumber!);
    expect(adminDetail).toContain(SHARE);
    expect(JSON.stringify((await request(app).get(`/admin/packages/${id}/notes`).set(adminHeaders)).body)).toContain("SECRET-NOTE-ZZ");
    expect(JSON.stringify((await request(app).get(`/admin/packages/${id}/updates`).set(adminHeaders)).body)).toContain("SECRET-DRAFT-ZZ");

    const responses: Record<string, string> = {};
    for (const [who, headers] of [["holder", reader.h], ["outsider", outsider.h]] as const) {
      responses[`${who} GET /packages`] = JSON.stringify((await request(app).get("/packages").set(headers)).body);
      responses[`${who} GET /packages/:id`] = JSON.stringify((await request(app).get(`/packages/${id}`).set(headers)).body);
      responses[`${who} GET /packages/:id/updates`] = JSON.stringify((await request(app).get(`/packages/${id}/updates`).set(headers)).body);
      responses[`${who} draft package`] = JSON.stringify((await request(app).get(`/packages/${draftPackage}`).set(headers)).body);
    }
    const previewRes = await request(app).get(`/packages/${draftPackage}/preview`).set("X-Preview-Token", token);
    expect(previewRes.status).toBe(200);
    responses["preview"] = JSON.stringify(previewRes.body);
    expect(responses["preview"]).toContain("Preview visible update");
    responses["holder GET /notifications"] = JSON.stringify((await request(app).get("/notifications").set(reader.h)).body);
    expect(responses["holder GET /notifications"]).toContain("Package update published");
    const rows = await prisma.notification.findMany({ where: { type: "package.update_published" } });
    expect(rows.length).toBeGreaterThan(0);
    responses["stored notification rows"] = JSON.stringify(rows.map((r) => r.payload));
    responses["sent emails"] = JSON.stringify(sentEmails);

    const secrets = [
      "SECRET-NOTE-ZZ",
      "SECRET-DRAFT-ZZ",
      "SECRET-DRAFT-BODY-ZZ",
      TEST_BANK_DETAILS.accountNumber!,
      TEST_BANK_DETAILS.iban!,
      TEST_BANK_DETAILS.swiftBic!,
      TEST_BANK_DETAILS.bankName,
      TEST_BANK_DETAILS.accountName,
      SHARE,
      ...versions.map((v) => v.contentHash),
      token,
    ];
    for (const [name, text] of Object.entries(responses)) {
      expect({ name, keys: keysIn(text) }).toEqual({ name, keys: [] });
      for (const secret of secrets) expect(text.includes(secret), `${name} contains ${secret.slice(0, 12)}`).toBe(false);
    }
    // The published update does reach investors, and the notice carries the package id alone.
    expect(responses["holder GET /packages/:id/updates"]).toContain("Visible update");
    expect(rows.every((r) => JSON.stringify(r.payload) === JSON.stringify({ packageId: id }))).toBe(true);
  });
});
