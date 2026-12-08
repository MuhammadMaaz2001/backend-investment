import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getOpenApiDocument } from "../helpers/openapi";
import { createCategory, createSpv } from "../factories/catalog";
import { dataRoomAdmin, plainInvestor } from "../factories/dataRoom";

// PATCH /admin/categories/:id moves a category to another existing SPV, audited with the old and the new one.

const base = (categoryId: string) => `/admin/categories/${categoryId}`;

describe("moving a category to another SPV", () => {
  it("moves it, audits the old and new SPV, and leaves it alone when the SPV is unchanged", async () => {
    const { user, h } = await dataRoomAdmin();
    const from = await createSpv({ name: "From SPV" });
    const to = await createSpv({ name: "To SPV" });
    const category = await createCategory({ spvId: from.id, name: "Movable" });

    const moved = await request(app).patch(base(category.id)).set(h).send({ spvId: to.id });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.category.spvId).toBe(to.id);
    expect((await prisma.category.findUniqueOrThrow({ where: { id: category.id } })).spvId).toBe(to.id);

    const entries = await prisma.auditLog.findMany({ where: { action: "category_updated", entityId: category.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0].actor).toBe(user.id);
    expect(JSON.parse(entries[0].details as string)).toMatchObject({ fields: ["spvId"], spvFrom: from.id, spvTo: to.id });

    // The same SPV again changes nothing and records no move.
    expect((await request(app).patch(base(category.id)).set(h).send({ spvId: to.id })).status).toBe(200);
    const all = (await prisma.auditLog.findMany({ where: { action: "category_updated", entityId: category.id } })).map((a) => JSON.parse(a.details as string));
    expect(all).toHaveLength(2);
    expect(all.filter((d) => "spvFrom" in d)).toHaveLength(1);
  });

  it("refuses an SPV that does not exist, a malformed id and the wrong role, and changes nothing", async () => {
    const { h } = await dataRoomAdmin();
    const spv = await createSpv();
    const category = await createCategory({ spvId: spv.id });

    expect((await request(app).patch(base(category.id)).set(h).send({ spvId: randomUUID() })).status).toBe(404);
    expect((await request(app).patch(base(category.id)).set(h).send({ spvId: "not-a-uuid" })).status).toBe(422);
    const investor = await plainInvestor();
    expect((await request(app).patch(base(category.id)).set(investor.h).send({ spvId: spv.id })).status).toBe(403);
    expect((await prisma.category.findUniqueOrThrow({ where: { id: category.id } })).spvId).toBe(spv.id);
  });

  it("declares spvId on the category update in the OpenAPI document", async () => {
    const { body } = await getOpenApiDocument();
    expect(JSON.stringify(body.paths["/admin/categories/{id}"].patch.requestBody)).toContain("spvId");
  });
});
