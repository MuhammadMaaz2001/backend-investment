import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as packagesService from "../../src/packages/service";
import { createCategory, createDraftPackage, TEST_BANK_DETAILS } from "../factories/catalog";
import { dataRoomAdmin, holder, publishedPackageId } from "../factories/dataRoom";

// Version history: the investor-visible content as it stood each time a package was published or its content was saved while published.

const versionsOf = (packageId: string) => prisma.packageVersion.findMany({ where: { packageId }, orderBy: { versionNumber: "asc" } });
const putContent = (id: string, h: object, body: object) => request(app).put(`/admin/packages/${id}/content`).set(h).send(body);
type Change = { area: string; action: string; label: string | null; fields?: string[] };
const changesOf = (v: { changes: unknown }) => v.changes as Change[];

describe("when a version is taken", () => {
  it("publishing a package records its first version, with no changes and nobody named when the system did it", async () => {
    const id = await publishedPackageId();
    const versions = await versionsOf(id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ versionNumber: 1, trigger: "publish", createdBy: null });
    expect(versions[0].changes).toEqual([]);
    expect(versions[0].contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("both ways to publish record the same thing: POST /publish and PATCH status", async () => {
    const { user, h } = await dataRoomAdmin();
    const viaPublish = await publishedPackageId({ name: "Via publish" });
    const viaPatch = await publishedPackageId({ name: "Via patch" });
    for (const id of [viaPublish, viaPatch]) {
      await packagesService.archivePackage(id);
      // Edited while archived: nothing is recorded yet.
      expect((await putContent(id, h, { keyInfo: [{ label: "Target", value: "15%" }] })).status).toBe(200);
      expect(await versionsOf(id)).toHaveLength(1);
    }
    expect((await request(app).post(`/admin/packages/${viaPublish}/publish`).set(h).send({})).status).toBe(200);
    expect((await request(app).patch(`/admin/packages/${viaPatch}`).set(h).send({ status: "published" })).status).toBe(200);

    for (const id of [viaPublish, viaPatch]) {
      const versions = await versionsOf(id);
      expect(versions.map((v) => v.versionNumber)).toEqual([1, 2]);
      expect(versions[1]).toMatchObject({ trigger: "publish", createdBy: user.id });
      expect(changesOf(versions[1])).toEqual([{ area: "key_info", action: "added", label: "Target" }]);
    }
  });

  it("publishing again with the content unchanged records nothing", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await request(app).post(`/admin/packages/${id}/publish`).set(h).send({});
    await request(app).patch(`/admin/packages/${id}`).set(h).send({ status: "published" });
    await packagesService.archivePackage(id);
    await request(app).post(`/admin/packages/${id}/publish`).set(h).send({});
    expect(await versionsOf(id)).toHaveLength(1);
  });

  it("a content save of a published package records a version only when what investors see changed; a draft records none", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const sectionId = (await prisma.packageSection.findFirstOrThrow({ where: { packageId: id } })).id;

    const changed = await putContent(id, h, { sections: [{ id: sectionId, blockType: "richtext", heading: "Overview", content: "<p>A new overview</p>" }] });
    expect(changed.status).toBe(200);
    let versions = await versionsOf(id);
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({ trigger: "content_save", createdBy: user.id });
    expect(changesOf(versions[1])).toEqual([{ area: "sections", action: "changed", label: "Overview", fields: expect.arrayContaining(["heading", "content"]) }]);

    // The same content again, and a save of another collection with nothing new, record nothing.
    await putContent(id, h, { sections: [{ id: sectionId, blockType: "richtext", heading: "Overview", content: "<p>A new overview</p>" }] });
    await putContent(id, h, { keyInfo: [] });
    expect(await versionsOf(id)).toHaveLength(2);

    const draft = await createDraftPackage();
    await putContent(draft.id, h, { keyInfo: [{ label: "L", value: "V" }] });
    expect(await versionsOf(draft.id)).toEqual([]);

    // An archived package is not live either.
    await packagesService.archivePackage(id);
    await putContent(id, h, { keyInfo: [{ label: "Hidden for now", value: "x" }] });
    versions = await versionsOf(id);
    expect(versions).toHaveLength(2);
  });

  it("a change to the package's own details or allocations while it is published is a version too", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const patched = await request(app).patch(`/admin/packages/${id}`).set(h).send({ name: "Renamed package", disclaimerText: "<p>New disclaimer</p>" });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const category = await createCategory({ name: "Gold trading" });
    const second = await createCategory({ name: "Gold mining" });
    const allocated = await request(app).put(`/admin/packages/${id}/allocations`).set(h).send({ allocations: [{ categoryId: category.id, weight: "0.6000" }, { categoryId: second.id, weight: "0.4000" }] });
    expect(allocated.status, JSON.stringify(allocated.body)).toBe(200);

    const versions = await versionsOf(id);
    expect(versions.map((v) => v.trigger)).toEqual(["publish", "content_save", "content_save"]);
    expect(changesOf(versions[1])).toEqual([{ area: "details", action: "changed", label: null, fields: expect.arrayContaining(["name", "disclaimerText"]) }]);
    const allocationChanges = changesOf(versions[2]).filter((c) => c.area === "allocations");
    expect(allocationChanges.map((c) => `${c.action}:${c.label}`).sort()).toEqual(["added:Gold mining", "added:Gold trading", "removed:Test Category"]);

    // A save that only changes something investors never see (the bank account, the default share) records nothing.
    await request(app).patch(`/admin/packages/${id}`).set(h).send({ defaultInvestorSharePct: "65", bankDetails: { ...TEST_BANK_DETAILS, bankName: "Another Bank" } });
    expect(await versionsOf(id)).toHaveLength(3);
  });
});

describe("what a version holds", () => {
  it("is what an investor can see, with storage keys, and none of the admin-only things", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId({ defaultInvestorSharePct: "73.5" });
    await prisma.packageInternalNote.create({ data: { packageId: id, authorId: (await dataRoomAdmin()).user.id, body: "PRIVATE-NOTE-TEXT" } });
    const author = (await dataRoomAdmin()).user.id;
    await prisma.packageUpdate.create({ data: { packageId: id, title: "DRAFT-UPDATE-TITLE", bodyHtml: "<p>x</p>", createdBy: author } });
    const gallery = "11111111-1111-4111-8111-111111111111";
    await putContent(id, h, {
      galleries: [{ id: gallery, title: "Photos" }],
      media: [{ galleryId: gallery, type: "image", url: `packages/${id}/gallery_image/pic.png`, fileName: "pic.png" }],
      documents: [{ title: "Brochure", fileUrl: `packages/${id}/document/b.pdf`, fileName: "b.pdf" }],
      faqs: [{ question: "Why?", answerHtml: "<p>Because.</p>" }],
      coverImageUrl: `packages/${id}/cover_image/cover.png`,
    });

    const versions = await versionsOf(id);
    const latest = versions[versions.length - 1];
    const snapshot = latest.snapshot as Record<string, any>;
    expect(Object.keys(snapshot).sort()).toEqual(["allocations", "contentMedia", "documents", "faqs", "format", "galleries", "keyInfo", "package", "resources", "sections"]);
    expect(snapshot.package.coverImageKey).toBe(`packages/${id}/cover_image/cover.png`);
    expect(snapshot.galleries[0].media[0].objectKey).toBe(`packages/${id}/gallery_image/pic.png`);
    expect(snapshot.documents[0].objectKey).toBe(`packages/${id}/document/b.pdf`);
    expect(snapshot.faqs[0].question).toBe("Why?");

    const text = JSON.stringify(versions);
    for (const secret of [TEST_BANK_DETAILS.accountNumber!, TEST_BANK_DETAILS.iban!, TEST_BANK_DETAILS.bankName, "PRIVATE-NOTE-TEXT", "DRAFT-UPDATE-TITLE", "73.5"]) expect(text, secret).not.toContain(secret);
    for (const key of ["bankDetails", "defaultInvestorSharePct", "roiTiers", "internalNotes", "updates", "X-Amz"]) expect(text, key).not.toContain(key);
  });

  it("never holds a signed link, so a fresh link for the same media does not look like a change", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const sectionId = (await prisma.packageSection.findFirstOrThrow({ where: { packageId: id } })).id;
    const key = `packages/${id}/gallery_image/k.png`;
    const withLink = (signature: string) =>
      `<p>See:</p><img src="http://localhost:9000/bucket/${key}?X-Amz-Algorithm=AWS4&amp;X-Amz-Signature=${signature}" alt="a" data-object-key="${key}">`;

    await putContent(id, h, { sections: [{ id: sectionId, blockType: "richtext", content: withLink("aaa") }] });
    const afterFirst = await versionsOf(id);
    expect(afterFirst).toHaveLength(2);
    const content = ((afterFirst[1].snapshot as any).sections[0].content as string);
    expect(content).toContain(`data-object-key="${key}"`);
    expect(content).not.toMatch(/X-Amz|src=/);

    await putContent(id, h, { sections: [{ id: sectionId, blockType: "richtext", content: withLink("bbb") }] });
    expect(await versionsOf(id)).toHaveLength(2);
  });

  it("describes changes to key information, FAQs and media in words, and tells a reorder from an edit", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const first = await putContent(id, h, { keyInfo: [{ label: "Tenure", value: "3 years", displayOrder: 1 }, { label: "Minimum", value: "$50,000", displayOrder: 2 }], faqs: [{ question: "Is it safe?", answerHtml: "<p>Yes</p>" }] });
    const [tenure, minimum] = first.body.keyInfo.sort((a: any, b: any) => a.displayOrder - b.displayOrder);
    const faq = first.body.faqs[0];

    await putContent(id, h, {
      keyInfo: [{ id: tenure.id, label: "Tenure", value: "3 years", displayOrder: 2 }, { id: minimum.id, label: "Minimum", value: "$50,000", displayOrder: 1 }],
      faqs: [{ id: faq.id, question: "Is it safe?", answerHtml: "<p>Mostly</p>" }],
    });
    const last = (await versionsOf(id)).pop()!;
    const byLabel = Object.fromEntries(changesOf(last).map((c) => [`${c.area}:${c.label}`, c]));
    expect(byLabel["key_info:Tenure"]).toMatchObject({ action: "reordered", fields: ["displayOrder"] });
    expect(byLabel["key_info:Minimum"]).toMatchObject({ action: "reordered" });
    expect(byLabel["faqs:Is it safe?"]).toMatchObject({ action: "changed", fields: ["answerHtml"] });

    await putContent(id, h, { keyInfo: [{ id: minimum.id, label: "Minimum ticket", value: "$50,000", displayOrder: 1 }], faqs: [] });
    const removed = changesOf((await versionsOf(id)).pop()!).map((c) => `${c.area}:${c.action}:${c.label}`).sort();
    expect(removed).toEqual(["faqs:removed:Is it safe?", "key_info:changed:Minimum ticket", "key_info:removed:Tenure"]);
  });

  it("two saves at once take two different numbers", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const results = await Promise.all([
      putContent(id, h, { keyInfo: [{ label: "A", value: "1" }] }),
      putContent(id, h, { resources: [{ label: "Site", url: "https://example.com" }] }),
      putContent(id, h, { faqs: [{ question: "Q?", answerHtml: "<p>a</p>" }] }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const numbers = (await versionsOf(id)).map((v) => v.versionNumber);
    expect(numbers).toEqual([1, 2, 3, 4]);
  });

  it("is append-only: the table refuses an edit or a delete", async () => {
    const id = await publishedPackageId();
    const [version] = await versionsOf(id);
    await expect(prisma.packageVersion.update({ where: { id: version.id }, data: { contentHash: "0".repeat(64) } })).rejects.toThrow(/cannot be changed or deleted/);
    await expect(prisma.packageVersion.delete({ where: { id: version.id } })).rejects.toThrow(/cannot be changed or deleted/);
  });
});

describe("reading the history", () => {
  it("lists newest first with who took each, and opens one version with its content", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await putContent(id, h, { keyInfo: [{ label: "A", value: "1" }] });
    await putContent(id, h, { keyInfo: [{ label: "A", value: "2" }] });

    const list = await request(app).get(`/admin/packages/${id}/versions`).set(h);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(3);
    expect(list.body.items.map((v: { versionNumber: number }) => v.versionNumber)).toEqual([3, 2, 1]);
    expect(list.body.items[0]).toMatchObject({ trigger: "content_save", createdBy: { id: user.id, email: user.email } });
    expect(list.body.items[2].createdBy).toBeNull();
    expect(list.body.items[0]).not.toHaveProperty("snapshot");
    expect((await request(app).get(`/admin/packages/${id}/versions?pageSize=1&page=2`).set(h)).body.items.map((v: any) => v.versionNumber)).toEqual([2]);

    const one = await request(app).get(`/admin/packages/${id}/versions/2`).set(h);
    expect(one.status).toBe(200);
    expect(one.body.version.snapshot.keyInfo[0]).toMatchObject({ label: "A", value: "1" });
    expect(one.body.version.changes).toEqual([{ area: "key_info", action: "added", label: "A" }]);

    expect((await request(app).get(`/admin/packages/${id}/versions/9`).set(h)).status).toBe(404);
    expect((await request(app).get(`/admin/packages/${id}/versions/0`).set(h)).status).toBe(422);
    expect((await request(app).get(`/admin/packages/00000000-0000-4000-8000-000000000000/versions`).set(h)).status).toBe(404);
  });

  it("is for admin and super admin alone", async () => {
    const id = await publishedPackageId();
    for (const roles of [["finance_admin"], ["compliance_admin"]]) {
      const other = await dataRoomAdmin(roles);
      expect((await request(app).get(`/admin/packages/${id}/versions`).set(other.h)).status).toBe(403);
      expect((await request(app).get(`/admin/packages/${id}/versions/1`).set(other.h)).status).toBe(403);
    }
    const investor = await holder(id);
    expect((await request(app).get(`/admin/packages/${id}/versions`).set(investor.h)).status).toBe(403);
    expect((await request(app).get(`/admin/packages/${id}/versions`)).status).toBe(401);
    const superAdmin = await dataRoomAdmin(["super_admin"]);
    expect((await request(app).get(`/admin/packages/${id}/versions`).set(superAdmin.h)).status).toBe(200);
  });
});
