import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject, headObject } from "../../src/lib/s3";
import * as packagesService from "../../src/packages/service";
import { sentEmails } from "../helpers/mailer";
import { createDraftPackage } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { dataRoomAdmin, holder, insertPublishedUpdate, plainInvestor, publishedPackageId, uploadedUpdateImage } from "../factories/dataRoom";

// The operational updates feed: drafted and published by admins, read by investors, announced once to the people who hold the package.

const BODY = "<p>The mine reached its first milestone.</p>";
const draft = (id: string, h: object, over: object = {}) => request(app).post(`/admin/packages/${id}/updates`).set(h).send({ title: "Milestone", bodyHtml: BODY, ...over });
const publish = (id: string, updateId: string, h: object) => request(app).post(`/admin/packages/${id}/updates/${updateId}/publish`).set(h);
const notices = (type = "package.update_published") => prisma.notification.findMany({ where: { type }, orderBy: { id: "asc" } });

describe("drafting, editing and deleting", () => {
  it("a draft is admin-only, sanitised, audited by id, and listed newest first with its author", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const created = await draft(id, h, { bodyHtml: '<p onclick="x()">Hello</p><script>alert(1)</script>' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.update).toMatchObject({ status: "draft", publishedAt: null, bodyHtml: "<p>Hello</p>", createdBy: { id: user.id } });

    const later = await draft(id, h, { title: "Second" });
    const list = await request(app).get(`/admin/packages/${id}/updates`).set(h);
    expect(list.body.items.map((u: { title: string }) => u.title)).toEqual(["Second", "Milestone"]);
    expect(list.body.total).toBe(2);
    expect((await request(app).get(`/admin/packages/${id}/updates?status=published`).set(h)).body.items).toEqual([]);

    const audit = await prisma.auditLog.findMany({ where: { action: "package_update_created" } });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/Milestone|Hello|milestone/);
    expect(audit.map((a) => JSON.parse(a.details as string))).toEqual(expect.arrayContaining([{ updateId: created.body.update.id }, { updateId: later.body.update.id }]));
  });

  it("refuses an empty text, media in the text, an unknown package and the wrong role", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    for (const bodyHtml of ["<p></p>", '<p>x</p><img src="http://x/y.png">', '<iframe src="https://www.youtube.com/embed/a"></iframe><p>x</p>', "<script>alert(1)</script>"]) {
      expect({ bodyHtml, status: (await draft(id, h, { bodyHtml })).status }).toEqual({ bodyHtml, status: 422 });
    }
    expect((await draft(id, h, { title: "  " })).status).toBe(422);
    expect((await draft(randomUUID(), h)).status).toBe(404);
    const finance = await dataRoomAdmin(["finance_admin"]);
    expect((await draft(id, finance.h)).status).toBe(403);
    expect((await request(app).get(`/admin/packages/${id}/updates`).set((await holder(id)).h)).status).toBe(403);
  });

  it("a draft can be edited and deleted; a published one can be edited, never deleted (the database refuses too)", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const created = await draft(id, h);
    const updateId = created.body.update.id as string;

    const edited = await request(app).patch(`/admin/packages/${id}/updates/${updateId}`).set(h).send({ title: "Renamed" });
    expect(edited.status).toBe(200);
    expect(edited.body.update).toMatchObject({ title: "Renamed", bodyHtml: BODY });
    expect((await request(app).patch(`/admin/packages/${id}/updates/${updateId}`).set(h).send({})).status).toBe(422);

    const gone = await draft(id, h, { title: "Throwaway" });
    expect((await request(app).delete(`/admin/packages/${id}/updates/${gone.body.update.id}`).set(h)).body).toEqual({ deleted: true });
    expect(await prisma.packageUpdate.count({ where: { id: gone.body.update.id } })).toBe(0);

    expect((await publish(id, updateId, h)).status).toBe(200);
    const afterPublish = await request(app).patch(`/admin/packages/${id}/updates/${updateId}`).set(h).send({ title: "Still editable" });
    expect(afterPublish.status).toBe(200);
    expect(afterPublish.body.update.status).toBe("published");

    expect((await request(app).delete(`/admin/packages/${id}/updates/${updateId}`).set(h)).status).toBe(409);
    expect(await prisma.packageUpdate.count({ where: { id: updateId } })).toBe(1);
    // Behind the service, the table itself holds it.
    await expect(prisma.packageUpdate.delete({ where: { id: updateId } })).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.packageUpdate.update({ where: { id: updateId }, data: { status: "draft", publishedAt: null } })).rejects.toThrow(/cannot be unpublished/);
    await expect(prisma.packageUpdate.update({ where: { id: updateId }, data: { publishedAt: new Date(0) } })).rejects.toThrow(/cannot be unpublished/);
  });

  it("an update belongs to its own package: another package's id is a 404", async () => {
    const { h } = await dataRoomAdmin();
    const a = await publishedPackageId({ name: "A" });
    const b = await publishedPackageId({ name: "B" });
    const created = await draft(a, h);
    const updateId = created.body.update.id as string;
    expect((await request(app).patch(`/admin/packages/${b}/updates/${updateId}`).set(h).send({ title: "x" })).status).toBe(404);
    expect((await publish(b, updateId, h)).status).toBe(404);
    expect((await request(app).delete(`/admin/packages/${b}/updates/${updateId}`).set(h)).status).toBe(404);
    expect((await prisma.packageUpdate.findUniqueOrThrow({ where: { id: updateId } })).status).toBe("draft");
  });
});

describe("publishing tells the package's holders, once", () => {
  it("every holder from signed through matured gets one in-app notice; no one else does", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const other = await publishedPackageId({ name: "Another package" });

    const told = [];
    for (const status of ["docs_signed", "pending_funding", "funding_received", "funding_shortfall", "pending_approval", "active", "matured"] as const) told.push(await holder(id, status));
    const notTold = [
      await holder(id, "draft"),
      await holder(id, "cancelled"),
      await holder(id, "withdrawn"),
      await holder(id, "funding_reversed"),
      await holder(id, "active", "inactive"),
      await holder(id, "active", "suspended"),
      await holder(id, "active", "closed"),
      await holder(other, "active"),
      await plainInvestor(),
    ];
    // Two investments by one investor are still one notice.
    const twice = await holder(id, "active");
    await createTestInvestment({ investorId: twice.investorProfile.id, packageId: id, status: "matured" });
    told.push(twice);

    const created = await draft(id, h);
    expect((await publish(id, created.body.update.id, h)).status).toBe(200);

    const rows = await notices();
    expect(rows.map((r) => r.userId).sort()).toEqual(told.map((t) => t.user.id).sort());
    for (const row of rows) {
      expect(row).toMatchObject({ channel: "in_app", status: "sent", read: false });
      expect(row.payload).toEqual({ packageId: id });
    }
    const toldIds = new Set(rows.map((r) => r.userId));
    for (const t of notTold) expect(toldIds.has(t.user.id)).toBe(false);
    expect(sentEmails).toEqual([]);
  });

  it("the bell shows fixed words and a link to the package, never the update's title or text", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const holderA = await holder(id);
    const created = await draft(id, h, { title: "SECRET-TITLE-QQ", bodyHtml: "<p>SECRET-BODY-QQ</p>" });
    await publish(id, created.body.update.id, h);

    const bell = await request(app).get("/notifications").set(holderA.h);
    expect(bell.status).toBe(200);
    expect(bell.body.items).toHaveLength(1);
    expect(bell.body.items[0]).toMatchObject({ type: "package.update_published", title: "Package update published", link: { type: "package", id } });
    expect(JSON.stringify(bell.body)).not.toMatch(/SECRET/);
  });

  it("a second publish, or two at once, change nothing and tell no one twice", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await holder(id);
    await holder(id);
    const created = await draft(id, h);
    const updateId = created.body.update.id as string;

    const both = await Promise.all([publish(id, updateId, h), publish(id, updateId, h)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await notices()).toHaveLength(2);
    expect((await publish(id, updateId, h)).status).toBe(409);
    expect(await notices()).toHaveLength(2);
    expect(await prisma.auditLog.count({ where: { action: "package_update_published" } })).toBe(1);
  });

  it("editing a published update never notifies again; neither does a draft", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await holder(id);
    const created = await draft(id, h);
    expect(await notices()).toHaveLength(0);
    await publish(id, created.body.update.id, h);
    expect(await notices()).toHaveLength(1);
    await request(app).patch(`/admin/packages/${id}/updates/${created.body.update.id}`).set(h).send({ title: "Corrected", bodyHtml: "<p>Corrected</p>" });
    expect(await notices()).toHaveLength(1);
  });

  it("an unknown update is a 404 and notifies no one", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await holder(id);
    expect((await publish(id, randomUUID(), h)).status).toBe(404);
    expect(await notices()).toHaveLength(0);
  });
});

describe("images", () => {
  it("up to six uploaded images ride on a post; viewUrl is fresh and the investor never sees the key", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const keys = [];
    for (let i = 0; i < 6; i++) keys.push(await uploadedUpdateImage(id, h, `p${i}.png`));
    const created = await draft(id, h, { images: keys.map((objectKey, i) => ({ objectKey, fileName: `p${i}.png`, altText: `Photo ${i}`, displayOrder: 5 - i })) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.update.images.map((i: { altText: string }) => i.altText)).toEqual(["Photo 5", "Photo 4", "Photo 3", "Photo 2", "Photo 1", "Photo 0"]);
    expect(created.body.update.images[0].viewUrl).toMatch(/^https?:\/\//);

    await publish(id, created.body.update.id, h);
    const reader = await plainInvestor();
    const feed = await request(app).get(`/packages/${id}/updates`).set(reader.h);
    expect(feed.status).toBe(200);
    expect(feed.body.items[0].images).toHaveLength(6);
    expect(Object.keys(feed.body.items[0].images[0]).sort()).toEqual(["altText", "displayOrder", "fileName", "id", "viewUrl"]);
    expect(JSON.stringify(feed.body)).not.toContain("objectKey");
  });

  it("more than six, a repeat, another package's folder, a missing file and a file that is not an image are refused", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const other = await publishedPackageId({ name: "Other" });
    const keys = [];
    for (let i = 0; i < 7; i++) keys.push(await uploadedUpdateImage(id, h, `p${i}.png`));
    expect((await draft(id, h, { images: keys.map((objectKey) => ({ objectKey })) })).status).toBe(422);
    expect((await draft(id, h, { images: [{ objectKey: keys[0] }, { objectKey: keys[0] }] })).status).toBe(400);

    const foreign = await uploadedUpdateImage(other, h);
    expect((await draft(id, h, { images: [{ objectKey: foreign }] })).status).toBe(400);
    expect((await draft(id, h, { images: [{ objectKey: `packages/${id}/update_image/${randomUUID()}-nothing.png` }] })).status).toBe(400);
    expect((await draft(id, h, { images: [{ objectKey: `packages/${id}/update_image/../x.png` }] })).status).toBe(400);

    // Stored, but not what its name says: refused, and the stored object is deleted.
    const fake = `packages/${id}/update_image/${randomUUID()}-fake.png`;
    await putObject(fake, Buffer.from("this is not a png at all, just text"), "image/png");
    const refused = await draft(id, h, { images: [{ objectKey: fake }] });
    expect(refused.status).toBe(400);
    expect(await headObject(fake)).toBeNull();
    expect(await prisma.packageUpdate.count()).toBe(0);
  });

  it("one file belongs to one post; replacing the set on edit frees the old files", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const a = await uploadedUpdateImage(id, h, "a.png");
    const b = await uploadedUpdateImage(id, h, "b.png");
    const first = await draft(id, h, { images: [{ objectKey: a }] });
    expect(first.status).toBe(201);
    expect((await draft(id, h, { title: "Second", images: [{ objectKey: a }] })).status).toBe(400);

    const swapped = await request(app).patch(`/admin/packages/${id}/updates/${first.body.update.id}`).set(h).send({ images: [{ objectKey: b }] });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(200);
    expect(swapped.body.update.images.map((i: { objectKey: string }) => i.objectKey)).toEqual([b]);
    expect(await headObject(a)).toBeNull();

    const kept = await request(app).patch(`/admin/packages/${id}/updates/${first.body.update.id}`).set(h).send({ images: [{ objectKey: b, altText: "Same file, new words" }] });
    expect(kept.status).toBe(200);
    expect(kept.body.update.images[0].altText).toBe("Same file, new words");

    const cleared = await request(app).patch(`/admin/packages/${id}/updates/${first.body.update.id}`).set(h).send({ images: [] });
    expect(cleared.body.update.images).toEqual([]);
  });

  it("deleting a draft removes its stored images", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const key = await uploadedUpdateImage(id, h);
    const created = await draft(id, h, { images: [{ objectKey: key }] });
    await request(app).delete(`/admin/packages/${id}/updates/${created.body.update.id}`).set(h);
    expect(await headObject(key)).toBeNull();
    expect(await prisma.packageUpdateImage.count()).toBe(0);
  });
});

describe("what investors read", () => {
  it("published posts only, newest first by when they were published and then by id, in pages", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const reader = await plainInvestor();
    await draft(id, h, { title: "Draft stays hidden" });
    const t = new Date("2026-03-01T10:00:00.000Z");
    const oldest = await insertPublishedUpdate(id, user.id, new Date(t.getTime() - 86_400_000), "Oldest");
    const tied = [await insertPublishedUpdate(id, user.id, t, "Tied A"), await insertPublishedUpdate(id, user.id, t, "Tied B"), await insertPublishedUpdate(id, user.id, t, "Tied C")];
    const newest = await insertPublishedUpdate(id, user.id, new Date(t.getTime() + 86_400_000), "Newest");

    const expected = [newest.id, ...tied.map((u) => u.id).sort().reverse(), oldest.id];
    const all = await request(app).get(`/packages/${id}/updates?pageSize=50`).set(reader.h);
    expect(all.status).toBe(200);
    expect(all.body.items.map((u: { id: string }) => u.id)).toEqual(expected);
    expect(all.body).toMatchObject({ total: 5, page: 1, pageSize: 50 });
    expect(JSON.stringify(all.body)).not.toContain("Draft stays hidden");

    const page2 = await request(app).get(`/packages/${id}/updates?page=2&pageSize=2`).set(reader.h);
    expect(page2.body.items.map((u: { id: string }) => u.id)).toEqual(expected.slice(2, 4));
    expect((await request(app).get(`/packages/${id}/updates?pageSize=51`).set(reader.h)).status).toBe(422);
  });

  it("the package detail carries how many are published and when the latest was", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const reader = await plainInvestor();
    expect((await request(app).get(`/packages/${id}`).set(reader.h)).body.package).toMatchObject({ updateCount: 0, latestUpdateAt: null });
    await draft(id, h);
    expect((await request(app).get(`/packages/${id}`).set(reader.h)).body.package.updateCount).toBe(0);
    const at = new Date("2026-05-05T05:05:05.000Z");
    await insertPublishedUpdate(id, user.id, new Date("2026-04-01T00:00:00.000Z"));
    await insertPublishedUpdate(id, user.id, at);
    const detail = await request(app).get(`/packages/${id}`).set(reader.h);
    expect(detail.body.package).toMatchObject({ updateCount: 2, latestUpdateAt: at.toISOString() });
    expect((await request(app).get(`/admin/packages/${id}`).set(h)).body.package.updateCount).toBe(2);
  });

  it("only an investor role reads the feed, and a package that is not published is a 404 unless the caller holds an archived one", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await insertPublishedUpdate(id, user.id, new Date());
    const holderA = await holder(id);
    const outsider = await plainInvestor();

    expect((await request(app).get(`/packages/${id}/updates`)).status).toBe(401);
    expect((await request(app).get(`/packages/${id}/updates`).set(h)).status).toBe(403);
    expect((await request(app).get(`/packages/${randomUUID()}/updates`).set(outsider.h)).status).toBe(404);
    expect((await request(app).get(`/packages/${id}/updates`).set(outsider.h)).status).toBe(200);

    const named = await request(app).get(`/packages/${id}/updates`).set(holderA.h);
    expect(named.body.package).toEqual({ id, name: "Test Package" });
    await packagesService.archivePackage(id);
    expect((await request(app).get(`/packages/${id}/updates`).set(holderA.h)).status).toBe(200);
    // The name comes with the page even when the package page itself is a 404.
    expect((await request(app).get(`/packages/${id}/updates`).set(holderA.h)).body.package).toEqual({ id, name: "Test Package" });
    expect((await request(app).get(`/packages/${id}/updates`).set(outsider.h)).status).toBe(404);
    // The package detail itself stays published-only.
    expect((await request(app).get(`/packages/${id}`).set(holderA.h)).status).toBe(404);
    // A holder is someone who signed: a draft or cancelled investment does not count.
    expect((await request(app).get(`/packages/${id}/updates`).set((await holder(id, "draft")).h)).status).toBe(404);
    expect((await request(app).get(`/packages/${id}/updates`).set((await holder(id, "cancelled")).h)).status).toBe(404);
    expect((await request(app).get(`/packages/${id}/updates`).set((await holder(id, "withdrawn")).h)).status).toBe(404);
    expect((await request(app).get(`/packages/${id}/updates`).set((await holder(id, "matured")).h)).status).toBe(200);

    // A draft package is never visible, whoever asks.
    const draftPkg = (await createDraftPackage()).id;
    await insertPublishedUpdate(draftPkg, user.id, new Date());
    expect((await request(app).get(`/packages/${draftPkg}/updates`).set(holderA.h)).status).toBe(404);
    expect((await request(app).get(`/packages/${draftPkg}/updates`).set((await holder(draftPkg, "active")).h)).status).toBe(404);
  });
});

describe("the presign for update images", () => {
  it("follows the gallery image rules: JPEG, PNG or WebP, up to 20 MB, in the update_image folder", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const ask = (body: object) => request(app).post(`/admin/packages/${id}/presign`).set(h).send({ kind: "update_image", fileName: "a.png", mimeType: "image/png", sizeBytes: 1000, ...body });
    const ok = await ask({});
    expect(ok.status).toBe(200);
    expect(ok.body.objectKey.startsWith(`packages/${id}/update_image/`)).toBe(true);
    expect((await ask({ mimeType: "application/pdf" })).status).toBe(400);
    expect((await ask({ mimeType: "video/mp4" })).status).toBe(400);
    expect((await ask({ sizeBytes: 20 * 1024 * 1024 + 1 })).status).toBe(400);
    expect((await ask({ fileName: "scan..png" })).body.objectKey).not.toContain("..");
  });
});
