import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createDraftPackage } from "../factories/catalog";
import { dataRoomAdmin, holder, publishedPackageId } from "../factories/dataRoom";

// Internal notes: plain text, append-only, for admin and super admin alone, audited by id and never by text.

const add = (id: string, h: object, body: unknown) => request(app).post(`/admin/packages/${id}/notes`).set(h).send({ body });
const list = (id: string, h: object, query = "") => request(app).get(`/admin/packages/${id}/notes${query}`).set(h);

describe("internal notes on a package", () => {
  it("are added and listed newest first with their author, as plain text", async () => {
    const { user, h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const first = await add(pkg.id, h, "Legal wants the disclaimer redone");
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.note).toMatchObject({ body: "Legal wants the disclaimer redone", author: { id: user.id, email: user.email } });
    await add(pkg.id, h, "<b>not html</b> & stays as typed");

    const res = await list(pkg.id, h);
    expect(res.body.total).toBe(2);
    expect(res.body.items.map((n: { body: string }) => n.body)).toEqual(["<b>not html</b> & stays as typed", "Legal wants the disclaimer redone"]);
    expect((await list(pkg.id, h, "?pageSize=1&page=2")).body.items).toHaveLength(1);
  });

  it("are refused when blank or longer than 5000 characters, and for an unknown package", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    expect((await add(pkg.id, h, "   ")).status).toBe(422);
    expect((await add(pkg.id, h, "n".repeat(5001))).status).toBe(422);
    expect((await add(pkg.id, h, "n".repeat(5000))).status).toBe(201);
    expect((await request(app).post(`/admin/packages/${pkg.id}/notes`).set(h).send({ body: "x", extra: 1 })).status).toBe(422);
    expect((await add("00000000-0000-4000-8000-000000000000", h, "x")).status).toBe(404);
  });

  it("are append-only: the table refuses an edit or a delete", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const note = (await add(pkg.id, h, "Keep me")).body.note;
    await expect(prisma.packageInternalNote.update({ where: { id: note.id }, data: { body: "Changed" } })).rejects.toThrow(/cannot be changed or deleted/);
    await expect(prisma.packageInternalNote.delete({ where: { id: note.id } })).rejects.toThrow(/cannot be changed or deleted/);
    // No route edits or deletes one either.
    expect((await request(app).patch(`/admin/packages/${pkg.id}/notes/${note.id}`).set(h).send({ body: "x" })).status).toBe(404);
    expect((await request(app).delete(`/admin/packages/${pkg.id}/notes/${note.id}`).set(h)).status).toBe(404);
  });

  it("are audited by the note's id, never by its text", async () => {
    const { user, h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const note = (await add(pkg.id, h, "TOP-SECRET-WORDING")).body.note;
    const audit = await prisma.auditLog.findMany({ where: { action: "package_note_added" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: user.id, entity: "package", entityId: pkg.id });
    expect(JSON.parse(audit[0].details as string)).toEqual({ noteId: note.id });
    expect(JSON.stringify(audit)).not.toContain("TOP-SECRET-WORDING");
  });

  it("are for admin and super admin alone: every other role, an investor and a stranger are refused", async () => {
    const pkg = await createDraftPackage();
    const { h: admin } = await dataRoomAdmin();
    await add(pkg.id, admin, "Seen by admins only");
    for (const roles of [["finance_admin"], ["compliance_admin"], ["agent"]]) {
      const other = await dataRoomAdmin(roles);
      expect({ roles, read: (await list(pkg.id, other.h)).status, write: (await add(pkg.id, other.h, "x")).status }).toEqual({ roles, read: 403, write: 403 });
    }
    const live = await publishedPackageId();
    const investor = await holder(live);
    expect((await list(pkg.id, investor.h)).status).toBe(403);
    expect((await add(pkg.id, investor.h, "x")).status).toBe(403);
    expect((await request(app).get(`/admin/packages/${pkg.id}/notes`)).status).toBe(401);
    expect((await list(pkg.id, (await dataRoomAdmin(["super_admin"])).h)).status).toBe(200);
    expect(await prisma.packageInternalNote.count()).toBe(1);
  });
});
