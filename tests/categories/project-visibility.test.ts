import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";
import { sentEmails } from "../helpers/mailer";
import { FORBIDDEN_KEYS } from "../helpers/returnsVisibility";
import { createTestInvestment } from "../factories/investments";
import { createCategory } from "../factories/catalog";
import { dataRoomAdmin, holder, plainInvestor, publishedPackageId } from "../factories/dataRoom";
import { categoryOnPackage, insertProject, insertProjectUpdate, uploadedCategoryFile } from "../factories/categoryProjects";

// PERMANENT GUARD for category projects. A category's projects and their updates are read ONLY by investors who hold the category
// (categories/holding.ts), and even they never see a hidden project, a draft update or a retracted one. Anyone else, and anything hidden,
// gets the same 404 as an id that does not exist. No investor response names an admin, a visibility flag, a storage key or a returns
// figure. Held two ways: statically over the investor operations' response schemas, and over real responses and stored notifications.

const ADMIN_ONLY_KEYS = /^(visible|objectKey|coverImageKey|createdBy|retractedAt|retractedBy|author|authorId|publishedUpdateCount|categoryId)$/i;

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

type Doc = { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };

describe("static: the investor category and project operations", () => {
  it("name none of the admin-only fields in their responses", async () => {
    const doc = (await getOpenApiDocument()).body as Doc;
    const operations: string[] = [];
    const offenders: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!(path.startsWith("/categories/") || path.startsWith("/projects/"))) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        operations.push(`${method.toUpperCase()} ${path}`);
        const names = new Set<string>();
        propertyNames(op.responses, doc.components.schemas, new Set(), names);
        for (const name of names) if (ADMIN_ONLY_KEYS.test(name) || FORBIDDEN_KEYS.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
      }
    }
    expect(operations.sort()).toEqual(["GET /categories/{id}", "GET /categories/{id}/projects", "GET /projects/updates/latest", "GET /projects/{id}", "GET /projects/{id}/updates"].sort());
    expect(offenders).toEqual([]);
  });

  it("is not vacuous: the admin operations it skips DO carry those names", async () => {
    const doc = (await getOpenApiDocument()).body as Doc;
    const names = new Set<string>();
    for (const path of ["/admin/categories/{id}/projects/{projectId}", "/admin/categories/{id}/projects/{projectId}/updates/{updateId}/retract", "/admin/categories/{id}"]) {
      for (const op of Object.values(doc.paths[path] ?? {})) propertyNames(op.responses, doc.components.schemas, new Set(), names);
    }
    for (const expected of ["visible", "objectKey", "coverImageKey", "createdBy", "retractedAt", "retractedBy", "publishedUpdateCount"]) expect(names.has(expected), expected).toBe(true);
  });
});

describe("at run time: who reads what", () => {
  it("only holders read projects; never a hidden project or a draft or retracted update, as keys or as values", async () => {
    const { user: admin, h: adminH } = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage("Gold");
    const other = await categoryOnPackage("Copper");

    // A visible project with a published, a draft and a retracted update; a hidden project whose update was published before it was hidden.
    const shown = await insertProject(categoryId, admin.id, { name: "Shown pit" });
    const hidden = await insertProject(categoryId, admin.id, { name: "SECRET-HIDDEN-PROJECT", visible: false });
    const otherProject = await insertProject(other.categoryId, admin.id, { name: "SECRET-OTHER-CATEGORY" });
    const published = await insertProjectUpdate(shown.id, admin.id, "published", "Visible milestone");
    await insertProjectUpdate(shown.id, admin.id, "draft", "SECRET-DRAFT-UPDATE");
    await insertProjectUpdate(shown.id, admin.id, "retracted", "SECRET-RETRACTED-UPDATE");
    const onHidden = await insertProjectUpdate(hidden.id, admin.id, "published", "SECRET-ON-HIDDEN");
    const onOther = await insertProjectUpdate(otherProject.id, admin.id, "published", "SECRET-OTHER-UPDATE");
    // Media too, so a key could leak if it were ever shaped in.
    const photo = await uploadedCategoryFile(categoryId, adminH, "project_image");
    expect((await request(app).patch(`/admin/categories/${categoryId}/projects/${shown.id}`).set(adminH).send({ media: [{ type: "image", objectKey: photo }] })).status).toBe(200);

    // Holders: through the package's allocation, every holding status; and through an investment's own allocation snapshot only.
    const holders = [];
    for (const status of ["docs_signed", "pending_funding", "funding_received", "funding_shortfall", "pending_approval", "active", "matured"] as const) holders.push(await holder(packageId, status));
    const viaSnapshot = await holder(await publishedPackageId({ name: "Unrelated package" }));
    await prisma.investmentAllocation.create({ data: { investmentId: viaSnapshot.investment.id, categoryId, weight: "1.0000" } });
    holders.push(viaSnapshot);

    // Not holders: unsigned or dead investments, the other category's holder, someone with nothing.
    const outsiders = [
      await holder(packageId, "draft"),
      await holder(packageId, "cancelled"),
      await holder(packageId, "withdrawn"),
      await holder(packageId, "funding_reversed"),
      await holder(other.packageId, "active"),
      await plainInvestor(),
    ];

    const unknown = randomUUID();
    const notFound = async (url: string, h: object) => {
      const res = await request(app).get(url).set(h);
      return { status: res.status, code: res.body?.error?.code };
    };
    const unknownProject = await notFound(`/projects/${unknown}`, holders[0].h);
    expect(unknownProject.status).toBe(404);

    const responses: Record<string, string> = {};
    for (const [i, reader] of holders.entries()) {
      const list = await request(app).get(`/categories/${categoryId}/projects`).set(reader.h);
      expect(list.status, `holder ${i}`).toBe(200);
      expect(list.body.items.map((p: { id: string }) => p.id)).toEqual([shown.id]);
      expect(list.body.items[0].coverMedia).toEqual({ type: "image", viewUrl: expect.stringMatching(/^https?:\/\//) });
      const project = await request(app).get(`/projects/${shown.id}`).set(reader.h);
      expect(project.status).toBe(200);
      expect(project.body.project).toMatchObject({ id: shown.id, updateCount: 1, category: { id: categoryId } });
      const feed = await request(app).get(`/projects/${shown.id}/updates`).set(reader.h);
      expect(feed.body.items.map((u: { id: string }) => u.id)).toEqual([published.id]);
      const latest = await request(app).get("/projects/updates/latest?limit=10").set(reader.h);
      expect(latest.body.items.map((u: { updateId: string }) => u.updateId)).toEqual([published.id]);
      expect((await request(app).get(`/categories/${categoryId}`).set(reader.h)).body.category.holdsCategory).toBe(true);

      // A hidden project and another category's project are exactly an unknown id.
      expect(await notFound(`/projects/${hidden.id}`, reader.h)).toEqual(unknownProject);
      expect(await notFound(`/projects/${hidden.id}/updates`, reader.h)).toEqual(unknownProject);
      expect(await notFound(`/projects/${otherProject.id}`, reader.h)).toEqual(unknownProject);
      expect(await notFound(`/projects/${otherProject.id}/updates`, reader.h)).toEqual(unknownProject);
      expect(await notFound(`/categories/${other.categoryId}/projects`, reader.h)).toEqual(await notFound(`/categories/${unknown}/projects`, reader.h));

      responses[`holder ${i}`] = JSON.stringify([list.body, project.body, feed.body, latest.body]);
    }

    for (const [i, reader] of outsiders.entries()) {
      for (const url of [`/categories/${categoryId}/projects`, `/projects/${shown.id}`, `/projects/${shown.id}/updates`]) {
        const res = await request(app).get(url).set(reader.h);
        expect({ who: i, url, status: res.status }).toEqual({ who: i, url, status: 404 });
        responses[`outsider ${i} ${url}`] = JSON.stringify(res.body);
      }
      const latest = await request(app).get("/projects/updates/latest").set(reader.h);
      expect(latest.body.items.map((u: { updateId: string }) => u.updateId)).not.toContain(published.id);
      responses[`outsider ${i} latest`] = JSON.stringify(latest.body);
      // The profile is for any investor while a published package carries the category; it says they cannot open the projects.
      const profile = await request(app).get(`/categories/${categoryId}`).set(reader.h);
      expect(profile.status).toBe(200);
      expect(profile.body.category.holdsCategory).toBe(false);
    }
    // The other category's holder does read their own project's update, and only that.
    expect((await request(app).get("/projects/updates/latest").set(outsiders[4].h)).body.items.map((u: { updateId: string }) => u.updateId)).toEqual([onOther.id]);

    // A category on no published package, held by no one: its profile is a 404 too.
    const lonely = await createCategory({ name: "Unlisted" });
    expect((await request(app).get(`/categories/${lonely.id}`).set(holders[0].h)).status).toBe(404);

    // Admin and agent tokens never use the investor routes.
    expect((await request(app).get(`/projects/${shown.id}`).set(adminH)).status).toBe(403);
    const agentLike = authHeaderFor(admin.id, { roles: ["agent"] });
    expect((await request(app).get(`/categories/${categoryId}/projects`).set(agentLike)).status).toBe(403);

    // Hiding the project takes it, and its updates, away from holders at once.
    await prisma.site.update({ where: { id: shown.id }, data: { visible: false } });
    expect((await request(app).get(`/projects/${shown.id}`).set(holders[0].h)).status).toBe(404);
    expect((await request(app).get("/projects/updates/latest").set(holders[0].h)).body.items).toEqual([]);
    expect((await request(app).get(`/categories/${categoryId}/projects`).set(holders[0].h)).body.items).toEqual([]);
    await prisma.site.update({ where: { id: shown.id }, data: { visible: true } });

    // A signed link names the stored file inside its URL; the key never travels as a value of its own.
    const secrets = ["SECRET-HIDDEN-PROJECT", "SECRET-OTHER-CATEGORY", "SECRET-DRAFT-UPDATE", "SECRET-RETRACTED-UPDATE", "SECRET-ON-HIDDEN", `"${photo}"`, admin.id, admin.email, onHidden.id];
    // The other category's holder reads that category's own project in their latest updates, rightly.
    const ownToOtherHolder = new Set(["SECRET-OTHER-CATEGORY"]);
    for (const [name, text] of Object.entries(responses)) {
      expect({ name, keys: keysIn(text) }).toEqual({ name, keys: [] });
      for (const secret of secrets) {
        if (name === "outsider 4 latest" && ownToOtherHolder.has(secret)) continue;
        expect(text.includes(secret), `${name} contains ${secret.slice(0, 24)}`).toBe(false);
      }
    }
    expect(responses["holder 0"]).toContain("Visible milestone");
  });

  it("a published update's notice reaches holders only, carries the project and update ids alone (the bell shows only the project), and is never emailed", async () => {
    const { user: admin, h } = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage();
    const project = await insertProject(categoryId, admin.id);
    const reader = await holder(packageId);
    const outsider = await plainInvestor();
    const draft = await request(app)
      .post(`/admin/categories/${categoryId}/projects/${project.id}/updates`)
      .set(h)
      .send({ title: "SECRET-TITLE-PV", bodyHtml: "<p>SECRET-BODY-PV</p>" });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect((await request(app).post(`/admin/categories/${categoryId}/projects/${project.id}/updates/${draft.body.update.id}/publish`).set(h)).status).toBe(200);

    const rows = await prisma.notification.findMany({ where: { type: "category.project_update_published" } });
    expect(rows.map((r) => r.userId)).toEqual([reader.user.id]);
    // The update id is kept only so a retraction can withdraw the notice; the bell item links to the project and never shows it.
    expect(rows[0].payload).toEqual({ projectId: project.id, updateId: draft.body.update.id });
    expect(rows[0].channel).toBe("in_app");
    expect(sentEmails).toEqual([]);

    const bell = await request(app).get("/notifications").set(reader.h);
    expect(bell.body.items[0]).toMatchObject({ type: "category.project_update_published", link: { type: "project", id: project.id } });
    expect(JSON.stringify(bell.body)).not.toMatch(/SECRET/);
    expect(JSON.stringify(bell.body)).not.toContain(draft.body.update.id);
    expect((await request(app).get("/notifications").set(outsider.h)).body.items).toEqual([]);
  });
});
