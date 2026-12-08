import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { createCategory } from "../factories/catalog";
import { dataRoomAdmin, holder, plainInvestor } from "../factories/dataRoom";
import { categoryOnPackage, insertProject, insertProjectUpdate, uploadedCategoryFile } from "../factories/categoryProjects";

// A category's profile, its projects and their updates, admin side; and the investor feeds' order and limits. Who may read what is the
// permanent guard's (project-visibility.test.ts).

const base = (categoryId: string) => `/admin/categories/${categoryId}`;
const PROJECT = { name: "North pit", city: "Kalgoorlie", country: "au" };
const BODY = "<p>Drilling reached 120 metres.</p>";
const auditDetails = async (action: string) => (await prisma.auditLog.findMany({ where: { action }, orderBy: { id: "asc" } })).map((a) => JSON.parse(a.details as string));

describe("the category profile", () => {
  it("a description is sanitised, carries no media, and an empty editor clears it; the cover is uploaded, shown fresh and replaced", async () => {
    const { h } = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage();

    const saved = await request(app).patch(base(categoryId)).set(h).send({ descriptionHtml: '<p onclick="x()">Gold <strong>mines</strong></p><script>alert(1)</script>' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.category.descriptionHtml).toBe("<p>Gold <strong>mines</strong></p>");
    for (const descriptionHtml of ['<p>x</p><img src="http://x/y.png">', '<iframe src="https://www.youtube.com/embed/a"></iframe>']) {
      expect((await request(app).patch(base(categoryId)).set(h).send({ descriptionHtml })).status).toBe(422);
    }

    const first = await uploadedCategoryFile(categoryId, h, "cover_image");
    expect((await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: first })).status).toBe(200);
    const detail = await request(app).get(base(categoryId)).set(h);
    expect(detail.status).toBe(200);
    expect(detail.body.category).toMatchObject({ coverImageKey: first, coverImageViewUrl: expect.stringMatching(/^https?:\/\//), projectCount: 0, descriptionHtml: "<p>Gold <strong>mines</strong></p>" });

    // Investors read the profile on the package page, as a fresh link, never the key.
    const reader = await plainInvestor();
    const pkg = await request(app).get(`/packages/${packageId}`).set(reader.h);
    expect(pkg.body.allocations[0].category).toEqual({ id: categoryId, name: "Mining", descriptionHtml: "<p>Gold <strong>mines</strong></p>", coverImageViewUrl: expect.stringMatching(/^https?:\/\//) });
    const profile = await request(app).get(`/categories/${categoryId}`).set(reader.h);
    expect(profile.body.category).toEqual({ id: categoryId, name: "Mining", descriptionHtml: "<p>Gold <strong>mines</strong></p>", coverImageViewUrl: expect.stringMatching(/^https?:\/\//), holdsCategory: false });

    // Replacing the cover deletes the old file; removing it deletes the new one; an empty editor stores no description.
    const second = await uploadedCategoryFile(categoryId, h, "cover_image", "second.png");
    expect((await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: second })).status).toBe(200);
    expect(await headObject(first)).toBeNull();
    const cleared = await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: null, descriptionHtml: "<p></p>" });
    expect(cleared.body.category).toMatchObject({ coverImageKey: null, descriptionHtml: null });
    expect(await headObject(second)).toBeNull();
    expect((await auditDetails("category_updated")).map((d) => [...d.fields].sort())).toContainEqual(["coverImageKey", "descriptionHtml"]);
  });

  it("refuses another category's file, a file of another kind, a wrong type or size, an unknown category and the wrong role", async () => {
    const { h } = await dataRoomAdmin();
    const { categoryId } = await categoryOnPackage();
    const other = await createCategory({ name: "Other" });
    const foreign = await uploadedCategoryFile(other.id, h, "cover_image");
    expect((await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: foreign })).status).toBe(400);
    const projectPhoto = await uploadedCategoryFile(categoryId, h, "project_image");
    expect((await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: projectPhoto })).status).toBe(400);
    expect((await request(app).patch(base(categoryId)).set(h).send({ coverImageKey: `categories/${categoryId}/cover_image/${randomUUID()}-missing.png` })).status).toBe(400);

    const presign = (body: object) => request(app).post(`${base(categoryId)}/presign`).set(h).send({ fileName: "a.png", mimeType: "image/png", sizeBytes: 10, ...body });
    expect((await presign({ kind: "cover_image", mimeType: "video/mp4" })).status).toBe(400);
    expect((await presign({ kind: "update_image", sizeBytes: 21 * 1024 * 1024 })).status).toBe(400);
    expect((await presign({ kind: "content_image" })).status).toBe(422);
    const ok = await presign({ kind: "project_video", fileName: "../../clip one.mp4", mimeType: "video/mp4" });
    expect(ok.status).toBe(200);
    expect(ok.body.objectKey).toMatch(new RegExp(`^categories/${categoryId}/project_video/[0-9a-f-]{36}-`));
    expect(ok.body.objectKey).not.toContain("..");
    expect((await request(app).post(`${base(randomUUID())}/presign`).set(h).send({ kind: "cover_image", fileName: "a.png", mimeType: "image/png", sizeBytes: 10 })).status).toBe(404);
    expect((await request(app).get(base(randomUUID())).set(h)).status).toBe(404);

    const finance = await dataRoomAdmin(["finance_admin"]);
    expect((await request(app).get(base(categoryId)).set(finance.h)).status).toBe(403);
    expect((await request(app).post(`${base(categoryId)}/presign`).set(finance.h).send({ kind: "cover_image", fileName: "a.png", mimeType: "image/png", sizeBytes: 10 })).status).toBe(403);
  });
});

describe("projects", () => {
  it("are created hidden and planned, with photos and videos in order, audited by id, and counted on the category", async () => {
    const { user, h } = await dataRoomAdmin();
    const { categoryId } = await categoryOnPackage();
    const photo = await uploadedCategoryFile(categoryId, h, "project_image");
    const clip = await uploadedCategoryFile(categoryId, h, "project_video");
    const created = await request(app)
      .post(`${base(categoryId)}/projects`)
      .set(h)
      .send({ ...PROJECT, descriptionHtml: "<p>Open pit</p>", startDate: "2026-02-01", media: [{ type: "video", objectKey: clip, caption: "Drone", displayOrder: 2 }, { type: "image", objectKey: photo, displayOrder: 1 }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.project).toMatchObject({ ...PROJECT, country: "AU", visible: false, status: "planned", startDate: "2026-02-01", createdBy: { id: user.id }, publishedUpdateCount: 0 });
    expect(created.body.project.media.map((m: { type: string }) => m.type)).toEqual(["image", "video"]);
    expect(created.body.project.media[0].viewUrl).toMatch(/^https?:\/\//);
    expect(await auditDetails("category_project_created")).toEqual([{ projectId: created.body.project.id, visible: false }]);
    expect((await request(app).get(base(categoryId)).set(h)).body.category.projectCount).toBe(1);

    // The investor card's picture is the first item by display order, photo or video alike.
    const projectId = created.body.project.id as string;
    await request(app).patch(`${base(categoryId)}/projects/${projectId}`).set(h).send({ visible: true, media: [{ type: "video", objectKey: clip, displayOrder: 0 }, { type: "image", objectKey: photo, displayOrder: 1 }] });
    const { packageId } = (await prisma.packageAllocation.findFirstOrThrow({ where: { categoryId } }));
    const reader = await holder(packageId);
    const cards = await request(app).get(`/categories/${categoryId}/projects`).set(reader.h);
    expect(cards.body.items[0].coverMedia).toEqual({ type: "video", viewUrl: expect.stringMatching(/^https?:\/\//) });
    expect(Object.keys(cards.body.items[0]).sort()).toEqual(["city", "country", "coverMedia", "id", "latestUpdateAt", "name", "startDate", "status"]);
  });

  it("refuses a bad country, a blank city, media in the description, a mismatched or foreign file, and another category's project", async () => {
    const { h } = await dataRoomAdmin();
    const { categoryId } = await categoryOnPackage();
    const other = await createCategory({ name: "Other" });
    const create = (body: object) => request(app).post(`${base(categoryId)}/projects`).set(h).send({ ...PROJECT, ...body });
    expect((await create({ country: "UK" })).status).toBe(422);
    expect((await create({ city: "   " })).status).toBe(422);
    expect((await create({ descriptionHtml: '<p>x</p><img src="http://x/y.png">' })).status).toBe(422);
    expect((await create({ status: "paused" })).status).toBe(422);
    expect((await create({ location: "12 Main St" })).status).toBe(422);
    const photo = await uploadedCategoryFile(categoryId, h, "project_image");
    expect((await create({ media: [{ type: "video", objectKey: photo }] })).status).toBe(400);
    expect((await create({ media: [{ type: "image", objectKey: await uploadedCategoryFile(other.id, h, "project_image") }] })).status).toBe(400);
    expect((await create({ media: [{ type: "image", objectKey: photo }, { type: "image", objectKey: photo }] })).status).toBe(400);
    expect(await prisma.site.count()).toBe(0);

    const mine = await create({ media: [{ type: "image", objectKey: photo }] });
    expect(mine.status).toBe(201);
    // One file belongs to one project only.
    expect((await create({ name: "Second", media: [{ type: "image", objectKey: photo }] })).status).toBe(400);
    expect((await request(app).get(`${base(other.id)}/projects/${mine.body.project.id}`).set(h)).status).toBe(404);
    expect((await request(app).patch(`${base(other.id)}/projects/${mine.body.project.id}`).set(h).send({ name: "x" })).status).toBe(404);
    expect((await request(app).patch(`${base(categoryId)}/projects/${mine.body.project.id}`).set(h).send({})).status).toBe(422);
    expect((await request(app).post(`${base(randomUUID())}/projects`).set(h).send(PROJECT)).status).toBe(404);
    expect((await request(app).post(`${base(categoryId)}/projects`).set((await dataRoomAdmin(["compliance_admin"])).h).send(PROJECT)).status).toBe(403);
  });

  it("an edit replaces the media set whole and deletes files left out; showing and hiding is audited", async () => {
    const { h } = await dataRoomAdmin();
    const { categoryId } = await categoryOnPackage();
    const a = await uploadedCategoryFile(categoryId, h, "project_image", "a.png");
    const b = await uploadedCategoryFile(categoryId, h, "project_image", "b.png");
    const created = await request(app).post(`${base(categoryId)}/projects`).set(h).send({ ...PROJECT, media: [{ type: "image", objectKey: a }] });
    const url = `${base(categoryId)}/projects/${created.body.project.id}`;

    const swapped = await request(app).patch(url).set(h).send({ media: [{ type: "image", objectKey: b, caption: "New" }], visible: true, status: "active" });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(200);
    expect(swapped.body.project).toMatchObject({ visible: true, status: "active", media: [{ objectKey: b, caption: "New" }] });
    expect(await headObject(a)).toBeNull();
    expect(await headObject(b)).not.toBeNull();

    const kept = await request(app).patch(url).set(h).send({ media: [{ type: "image", objectKey: b, caption: "Same file" }] });
    expect(kept.body.project.media[0].caption).toBe("Same file");
    expect(await headObject(b)).not.toBeNull();
    expect((await request(app).patch(url).set(h).send({ media: [] })).body.project.media).toEqual([]);
    expect(await headObject(b)).toBeNull();

    expect((await request(app).patch(url).set(h).send({ visible: false })).status).toBe(200);
    const edits = await auditDetails("category_project_edited");
    expect(edits).toHaveLength(4);
    expect(edits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: created.body.project.id, visibleFrom: false, visibleTo: true }),
        expect.objectContaining({ projectId: created.body.project.id, visibleFrom: true, visibleTo: false }),
      ]),
    );
    const list = await request(app).get(`${base(categoryId)}/projects`).set(h);
    expect(list.body.items).toHaveLength(1);
  });
});

describe("project updates", () => {
  async function setup(visible = true) {
    const admin = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage();
    const project = await insertProject(categoryId, admin.user.id, { visible });
    const url = `${base(categoryId)}/projects/${project.id}/updates`;
    const draft = (over: object = {}) => request(app).post(url).set(admin.h).send({ title: "Milestone", bodyHtml: BODY, ...over });
    const act = (updateId: string, action: "publish" | "retract") => request(app).post(`${url}/${updateId}/${action}`).set(admin.h);
    return { ...admin, categoryId, packageId, project, url, draft, act };
  }
  const notices = () => prisma.notification.findMany({ where: { type: "category.project_update_published" } });

  it("a draft is sanitised and audited; publishing needs a visible project and tells each holder once, even when two publish at once", async () => {
    const { h, categoryId, packageId, project, url, draft, act } = await setup(false);
    const created = await draft({ bodyHtml: '<p onclick="x()">Hello</p><script>alert(1)</script>' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.update).toMatchObject({ status: "draft", publishedAt: null, retractedAt: null, retractedBy: null, bodyHtml: "<p>Hello</p>", projectId: project.id });
    const updateId = created.body.update.id as string;

    await holder(packageId);
    await holder(packageId);
    expect((await act(updateId, "publish")).status).toBe(409);
    expect(await notices()).toHaveLength(0);

    await request(app).patch(`${base(categoryId)}/projects/${project.id}`).set(h).send({ visible: true });
    const both = await Promise.all([act(updateId, "publish"), act(updateId, "publish")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await notices()).toHaveLength(2);
    expect(await prisma.auditLog.count({ where: { action: "category_project_update_published" } })).toBe(1);

    // An edit after publishing tells no one again.
    expect((await request(app).patch(`${url}/${updateId}`).set(h).send({ title: "Corrected" })).body.update).toMatchObject({ title: "Corrected", status: "published" });
    expect(await notices()).toHaveLength(2);
    expect(await auditDetails("category_project_update_edited")).toEqual([{ projectId: project.id, updateId, fields: ["title"], wasPublished: true }]);
    const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { action: { startsWith: "category_project_update" } } }));
    expect(audit).not.toMatch(/Hello|Milestone|Corrected/);
  });

  it("retracting keeps the post, frozen and hidden: no edit, republish, delete or second retraction, and the database refuses too", async () => {
    const { user, h, packageId, project, url, draft, act } = await setup();
    const reader = await holder(packageId);
    const image = await uploadedCategoryFile(project.categoryId, h, "update_image");
    const created = await draft({ images: [{ objectKey: image }] });
    const updateId = created.body.update.id as string;
    expect((await act(updateId, "retract")).status).toBe(409); // a draft is deleted, not retracted
    await act(updateId, "publish");
    expect((await request(app).get(`/projects/${project.id}/updates`).set(reader.h)).body.items).toHaveLength(1);

    const retracted = await act(updateId, "retract");
    expect(retracted.status).toBe(200);
    expect(retracted.body.update).toMatchObject({ status: "retracted", retractedBy: { id: user.id }, retractedAt: expect.any(String) });
    expect((await request(app).get(`/projects/${project.id}/updates`).set(reader.h)).body.items).toEqual([]);
    expect((await request(app).get("/projects/updates/latest").set(reader.h)).body.items).toEqual([]);
    expect((await request(app).get(`/projects/${project.id}`).set(reader.h)).body.project.updateCount).toBe(0);
    expect(await notices()).toHaveLength(1);

    expect((await request(app).patch(`${url}/${updateId}`).set(h).send({ title: "Again" })).status).toBe(409);
    expect((await act(updateId, "publish")).status).toBe(409);
    expect((await act(updateId, "retract")).status).toBe(409);
    expect((await request(app).delete(`${url}/${updateId}`).set(h)).status).toBe(409);
    expect(await headObject(image)).not.toBeNull();
    expect(await auditDetails("category_project_update_retracted")).toEqual([{ projectId: project.id, updateId, noticesWithdrawn: 1 }]);
    // Still on the admin list, with its status.
    expect((await request(app).get(`${url}?status=retracted`).set(h)).body.items.map((u: { id: string }) => u.id)).toEqual([updateId]);

    await expect(prisma.siteUpdate.update({ where: { id: updateId }, data: { title: "x" } })).rejects.toThrow(/retracted project update cannot be changed/);
    await expect(prisma.siteUpdate.delete({ where: { id: updateId } })).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.siteUpdateImage.deleteMany({ where: { updateId } })).rejects.toThrow(/images cannot be changed/);
    await expect(prisma.siteUpdateImage.create({ data: { updateId, objectKey: `categories/x/update_image/${randomUUID()}.png` } })).rejects.toThrow(/images cannot be changed/);
  });

  it("retracting withdraws that update's bell notices only: out of the list and the unread count, kept for the record, nobody told", async () => {
    const { packageId, draft, act } = await setup();
    const reader = await holder(packageId);
    const first = (await draft({ title: "First" })).body.update.id as string;
    const second = (await draft({ title: "Second" })).body.update.id as string;
    await act(first, "publish");
    await act(second, "publish");
    expect((await notices()).map((n) => (n.payload as { updateId: string }).updateId).sort()).toEqual([first, second].sort());
    const bell = () => request(app).get("/notifications").set(reader.h);
    expect((await bell()).body.unreadCount).toBe(2);
    const withdrawnId = (await notices()).find((n) => (n.payload as { updateId: string }).updateId === first)!.id;

    expect((await act(first, "retract")).status).toBe(200);

    const after = await bell();
    expect(after.body.items.map((i: { id: string }) => i.id)).not.toContain(withdrawnId);
    expect(after.body.items).toHaveLength(1);
    expect(after.body.unreadCount).toBe(1);
    expect((await request(app).get("/notifications/unread-count").set(reader.h)).body.unreadCount).toBe(1);
    // Kept, marked, and no new notice of any kind.
    const rows = await prisma.notification.findMany();
    expect(rows).toHaveLength(2);
    expect(rows.find((n) => n.id === withdrawnId)!.withdrawnAt).toBeInstanceOf(Date);
    expect(rows.find((n) => n.id !== withdrawnId)!.withdrawnAt).toBeNull();

    // Opened from a list loaded before the retraction: a calm "no longer available", nothing to open, nothing written.
    const opened = await request(app).post(`/notifications/${withdrawnId}/read`).set(reader.h);
    expect(opened.status).toBe(200);
    expect(opened.body.notification).toMatchObject({ id: withdrawnId, title: "No longer available", link: null, read: true });
    expect(opened.body.unreadCount).toBe(1);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: withdrawnId } })).read).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: "notification_read" } })).toBe(0);

    // Mark-all-read leaves the withdrawn entry alone.
    expect((await request(app).post("/notifications/read-all").set(reader.h)).body.marked).toBe(1);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: withdrawnId } })).read).toBe(false);
  });

  it("a published post is never deleted, unpublished or moved (service and database); a draft is deleted with its images", async () => {
    const { user, h, project, url, draft, act } = await setup();
    const image = await uploadedCategoryFile(project.categoryId, h, "update_image");
    const gone = await draft({ images: [{ objectKey: image }] });
    expect((await request(app).delete(`${url}/${gone.body.update.id}`).set(h)).body).toEqual({ deleted: true });
    expect(await headObject(image)).toBeNull();
    expect(await auditDetails("category_project_update_deleted")).toEqual([{ projectId: project.id, updateId: gone.body.update.id }]);

    const kept = await draft();
    await act(kept.body.update.id, "publish");
    expect((await request(app).delete(`${url}/${kept.body.update.id}`).set(h)).status).toBe(409);
    const id = kept.body.update.id as string;
    await expect(prisma.siteUpdate.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.siteUpdate.update({ where: { id }, data: { status: "draft", publishedAt: null } })).rejects.toThrow(/cannot be unpublished/);
    await expect(prisma.siteUpdate.update({ where: { id }, data: { publishedAt: new Date(0) } })).rejects.toThrow(/cannot be unpublished/);
    const elsewhere = await insertProject(project.categoryId, user.id, { name: "Elsewhere" });
    await expect(prisma.siteUpdate.update({ where: { id }, data: { siteId: elsewhere.id } })).rejects.toThrow(/cannot be unpublished or moved/);
    // The CHECKs: a published post says when; only a retracted one says who retracted it.
    await expect(insertProjectUpdate(project.id, user.id, "draft", "x").then((u) => prisma.siteUpdate.update({ where: { id: u.id }, data: { publishedAt: new Date() } }))).rejects.toThrow();
    await expect(prisma.siteUpdate.update({ where: { id }, data: { retractedBy: user.id } })).rejects.toThrow();
  });

  it("images: at most six, from this category's update folder, one post each", async () => {
    const { h, project, draft, categoryId } = await setup();
    const other = await createCategory({ name: "Other" });
    const keys = [];
    for (let i = 0; i < 7; i++) keys.push(await uploadedCategoryFile(categoryId, h, "update_image", `p${i}.png`));
    expect((await draft({ images: keys.map((objectKey) => ({ objectKey })) })).status).toBe(422);
    const six = await draft({ images: keys.slice(0, 6).map((objectKey, i) => ({ objectKey, altText: `Photo ${i}`, displayOrder: 5 - i })) });
    expect(six.status, JSON.stringify(six.body)).toBe(201);
    expect(six.body.update.images.map((i: { altText: string }) => i.altText)).toEqual(["Photo 5", "Photo 4", "Photo 3", "Photo 2", "Photo 1", "Photo 0"]);
    expect((await draft({ images: [{ objectKey: keys[0] }] })).status).toBe(400);
    expect((await draft({ images: [{ objectKey: await uploadedCategoryFile(other.id, h, "update_image") }] })).status).toBe(400);
    expect((await draft({ images: [{ objectKey: await uploadedCategoryFile(categoryId, h, "project_image") }] })).status).toBe(400);
    expect((await draft({ bodyHtml: '<p>x</p><img src="http://x/y.png">' })).status).toBe(422);
    expect(await prisma.siteUpdate.count({ where: { siteId: project.id } })).toBe(1);
  });

  it("an update belongs to its own project, and a project to its own category", async () => {
    const { user, h, categoryId, project, draft, act } = await setup();
    const sibling = await insertProject(categoryId, user.id, { name: "Sibling" });
    const created = await draft();
    const updateId = created.body.update.id as string;
    expect((await request(app).post(`${base(categoryId)}/projects/${sibling.id}/updates/${updateId}/publish`).set(h)).status).toBe(404);
    expect((await request(app).patch(`${base(categoryId)}/projects/${sibling.id}/updates/${updateId}`).set(h).send({ title: "x" })).status).toBe(404);
    const other = await createCategory({ name: "Other" });
    expect((await request(app).get(`${base(other.id)}/projects/${project.id}/updates`).set(h)).status).toBe(404);
    expect((await act(randomUUID(), "publish")).status).toBe(404);
    expect((await prisma.siteUpdate.findUniqueOrThrow({ where: { id: updateId } })).status).toBe("draft");
  });
});

describe("what investors read", () => {
  it("a project's feed is newest first by publication then id, in pages; the latest strip spans projects, with its first image", async () => {
    const { user, h } = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage();
    const reader = await holder(packageId);
    const a = await insertProject(categoryId, user.id, { name: "A" });
    const b = await insertProject(categoryId, user.id, { name: "B" });
    const t = new Date("2026-03-01T10:00:00.000Z").getTime();
    const day = 86_400_000;
    const oldest = await insertProjectUpdate(a.id, user.id, "published", "Oldest", new Date(t - day));
    const tied = [await insertProjectUpdate(a.id, user.id, "published", "Tied A", new Date(t)), await insertProjectUpdate(a.id, user.id, "published", "Tied B", new Date(t))];
    const onB = await insertProjectUpdate(b.id, user.id, "published", "On B", new Date(t + day));
    const image = await uploadedCategoryFile(categoryId, h, "update_image");
    await prisma.siteUpdateImage.create({ data: { updateId: onB.id, objectKey: image } });

    const feed = await request(app).get(`/projects/${a.id}/updates?pageSize=50`).set(reader.h);
    expect(feed.status).toBe(200);
    expect(feed.body.items.map((u: { id: string }) => u.id)).toEqual([...tied.map((u) => u.id).sort().reverse(), oldest.id]);
    expect(feed.body).toMatchObject({ project: { id: a.id, name: "A" }, total: 3, page: 1, pageSize: 50 });
    expect((await request(app).get(`/projects/${a.id}/updates?page=2&pageSize=2`).set(reader.h)).body.items.map((u: { id: string }) => u.id)).toEqual([oldest.id]);

    const latest = await request(app).get("/projects/updates/latest").set(reader.h);
    expect(latest.status).toBe(200);
    expect(latest.body.items).toHaveLength(3);
    expect(latest.body.items[0]).toEqual({ updateId: onB.id, projectId: b.id, projectName: "B", categoryName: "Mining", title: "On B", publishedAt: new Date(t + day).toISOString(), firstImageViewUrl: expect.stringMatching(/^https?:\/\//) });
    expect(latest.body.items[1].firstImageViewUrl).toBeNull();
    expect((await request(app).get("/projects/updates/latest?limit=10").set(reader.h)).body.items).toHaveLength(4);
    for (const limit of ["0", "11", "x"]) expect((await request(app).get(`/projects/updates/latest?limit=${limit}`).set(reader.h)).status).toBe(422);

    const project = await request(app).get(`/projects/${a.id}`).set(reader.h);
    expect(project.body.project).toMatchObject({ updateCount: 3, latestUpdateAt: new Date(t).toISOString(), city: "Kalgoorlie", country: "AU", status: "planned", startDate: null });
    expect((await request(app).get(`/categories/${categoryId}/projects`).set(reader.h)).body.items.map((p: { name: string; latestUpdateAt: string }) => [p.name, p.latestUpdateAt])).toEqual([
      ["A", new Date(t).toISOString()],
      ["B", new Date(t + day).toISOString()],
    ]);
  });
});
