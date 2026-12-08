import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as packagesService from "../../src/packages/service";
import { createDraftPackage } from "../factories/catalog";
import { dataRoomAdmin, holder, insertPublishedUpdate, publishedPackageId } from "../factories/dataRoom";

// Previewing a package that is not live: a short-lived, read-only link that opens one package as an investor would see it.

const issue = (id: string, h: object) => request(app).post(`/admin/packages/${id}/preview-link`).set(h);
const preview = (id: string, token?: string) => {
  const req = request(app).get(`/packages/${id}/preview`);
  return token === undefined ? req : req.set("X-Preview-Token", token);
};

/** A package an admin can preview: draft, with content an investor would see. */
async function previewable(h: object) {
  const pkg = await createDraftPackage({ name: "Not yet live" });
  await request(app).put(`/admin/packages/${pkg.id}/content`).set(h).send({
    keyInfo: [{ label: "Tenure", value: "3 years" }],
    faqs: [{ question: "Why wait?", answerHtml: "<p>Because.</p>" }],
    sections: [{ blockType: "richtext", heading: "Overview", content: "<p>Coming soon</p>" }],
  });
  return pkg.id;
}

describe("issuing a link", () => {
  it("returns a token once, stores only its hash, expires in about half an hour, and is audited without the token", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await previewable(h);
    const before = Date.now();
    const res = await issue(id, h);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { token, expiresAt } = res.body as { token: string; expiresAt: string };
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(new Date(expiresAt).getTime() - before).toBeGreaterThan(29 * 60_000);
    expect(new Date(expiresAt).getTime() - before).toBeLessThan(31 * 60_000);

    const [link] = await prisma.packagePreviewLink.findMany();
    expect(link).toMatchObject({ packageId: id, createdBy: user.id, revokedAt: null });
    expect(link.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(link)).not.toContain(token);

    const audit = await prisma.auditLog.findMany({ where: { action: "package_preview_link_issued" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: user.id, entity: "package", entityId: id });
    expect(JSON.parse(audit[0].details as string)).toEqual({ linkId: link.id });
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it("is offered for a draft or an archived package, never a published one, and only to admin and super admin", async () => {
    const { h } = await dataRoomAdmin();
    const draft = await previewable(h);
    const live = await publishedPackageId();
    const archived = await publishedPackageId({ name: "Archived one" });
    await packagesService.archivePackage(archived);

    expect((await issue(draft, h)).status).toBe(201);
    expect((await issue(archived, h)).status).toBe(201);
    expect((await issue(live, h)).status).toBe(409);
    expect((await issue("00000000-0000-4000-8000-000000000000", h)).status).toBe(404);
    expect((await issue(draft, (await dataRoomAdmin(["finance_admin"])).h)).status).toBe(403);
    expect((await issue(draft, (await holder(live)).h)).status).toBe(403);
    expect((await issue(draft, (await dataRoomAdmin(["super_admin"])).h)).status).toBe(201);
    expect((await request(app).post(`/admin/packages/${draft}/preview-link`)).status).toBe(401);
  });
});

describe("opening a preview", () => {
  it("shows the investor shape: content, FAQs and published updates only, with none of the admin-only things", async () => {
    const { user, h } = await dataRoomAdmin();
    const id = await previewable(h);
    await request(app).post(`/admin/packages/${id}/updates`).set(h).send({ title: "A draft update", bodyHtml: "<p>not yet</p>" });
    await insertPublishedUpdate(id, user.id, new Date("2026-02-02T00:00:00.000Z"), "A published update");
    await request(app).post(`/admin/packages/${id}/notes`).set(h).send({ body: "PRIVATE-NOTE" });
    const { token, expiresAt } = (await issue(id, h)).body;

    const res = await preview(id, token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.package).toMatchObject({ id, name: "Not yet live", status: "draft", updateCount: 1 });
    expect(res.body.faqs.map((f: { question: string }) => f.question)).toEqual(["Why wait?"]);
    expect(res.body.keyInfo[0]).toMatchObject({ label: "Tenure" });
    expect(res.body.sections[0].heading).toBe("Overview");
    expect(res.body.updates.items.map((u: { title: string }) => u.title)).toEqual(["A published update"]);
    expect(res.body.previewExpiresAt).toBe(expiresAt);
    const text = JSON.stringify(res.body);
    for (const absent of ["A draft update", "PRIVATE-NOTE", "bankDetails", "defaultInvestorSharePct", "roiTiers", "accountNumber"]) expect(text, absent).not.toContain(absent);
  });

  it("works for an archived package too, and can be opened more than once until it ends", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await packagesService.archivePackage(id);
    const { token } = (await issue(id, h)).body;
    expect((await preview(id, token)).status).toBe(200);
    expect((await preview(id, token)).status).toBe(200);
  });

  it("a missing, wrong, other package's, expired or query-string token is the same plain 404", async () => {
    const { h } = await dataRoomAdmin();
    const a = await previewable(h);
    const b = await previewable(h);
    const { token } = (await issue(a, h)).body;

    expect((await preview(a)).status).toBe(404);
    expect((await preview(a, "")).status).toBe(404);
    expect((await preview(a, "not-the-token")).status).toBe(404);
    expect((await preview(b, token)).status).toBe(404);
    expect((await request(app).get(`/packages/${a}/preview?token=${token}`)).status).toBe(404);
    expect((await request(app).get(`/packages/${a}/preview`).set("Authorization", `Bearer ${token}`)).status).toBe(404);
    expect((await preview("00000000-0000-4000-8000-000000000000", token)).status).toBe(404);
    expect((await preview(a, token)).status).toBe(200);

    await prisma.packagePreviewLink.updateMany({ data: { createdAt: new Date(Date.now() - 3_600_000), expiresAt: new Date(Date.now() - 1000) } });
    const expired = await preview(a, token);
    expect(expired.status).toBe(404);
    expect(expired.body.error.message).toBe((await preview(a, "wrong")).body.error.message);
  });

  it("grants nothing else: it is not an access token, and no other route accepts it", async () => {
    const { h } = await dataRoomAdmin();
    const id = await previewable(h);
    const { token } = (await issue(id, h)).body;
    const asHeader = { "X-Preview-Token": token };

    expect((await request(app).get(`/packages/${id}`).set(asHeader)).status).toBe(401);
    expect((await request(app).get(`/packages/${id}/updates`).set(asHeader)).status).toBe(401);
    expect((await request(app).get("/packages").set(asHeader)).status).toBe(401);
    expect((await request(app).get(`/admin/packages/${id}`).set(asHeader)).status).toBe(401);
    expect((await request(app).put(`/admin/packages/${id}/content`).set(asHeader).send({ keyInfo: [] })).status).toBe(401);
    expect((await request(app).get(`/admin/packages/${id}/notes`).set(asHeader)).status).toBe(401);
    // Read-only: the preview route answers GET alone. Any other method falls through to the signed-in router (401) or finds nothing (404).
    for (const method of ["post", "put", "patch", "delete"] as const) {
      expect([401, 404], method).toContain((await request(app)[method](`/packages/${id}/preview`).set(asHeader)).status);
    }
    expect(await prisma.packageInternalNote.count()).toBe(0);
    // And the token cannot stand in for a signed-in user on the investor routes it sits beside.
    expect((await request(app).get(`/packages/${id}/updates`).set({ Authorization: `Bearer ${token}`, ...asHeader })).status).toBe(401);
  });

  it("is slowed down for a client that keeps guessing", async () => {
    const id = await previewable((await dataRoomAdmin()).h);
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await preview(id, `guess-${i}`)).status;
    expect(last).toBe(429);
  });
});

describe("a link ends when the package is published", () => {
  it.each([
    ["POST /publish", (id: string, h: object) => request(app).post(`/admin/packages/${id}/publish`).set(h).send({})],
    ["PATCH status", (id: string, h: object) => request(app).patch(`/admin/packages/${id}`).set(h).send({ status: "published" })],
  ])("%s revokes every open link in the publishing transaction, and a re-archive does not bring it back", async (_name, publish) => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    await packagesService.archivePackage(id);
    const first = (await issue(id, h)).body.token as string;
    const second = (await issue(id, h)).body.token as string;
    expect((await preview(id, first)).status).toBe(200);
    expect((await preview(id, second)).status).toBe(200);

    expect((await publish(id, h)).status).toBe(200);
    expect((await preview(id, first)).status).toBe(404);
    expect((await preview(id, second)).status).toBe(404);
    expect(await prisma.packagePreviewLink.count({ where: { revokedAt: null } })).toBe(0);

    await packagesService.archivePackage(id);
    expect((await preview(id, first)).status).toBe(404);
    // A link issued after that works again, until the next publish.
    const fresh = (await issue(id, h)).body.token as string;
    expect((await preview(id, fresh)).status).toBe(200);
  });

  it("a link for one package is untouched when another is published", async () => {
    const { h } = await dataRoomAdmin();
    const a = await publishedPackageId({ name: "A" });
    const b = await publishedPackageId({ name: "B" });
    await packagesService.archivePackage(a);
    await packagesService.archivePackage(b);
    const tokenA = (await issue(a, h)).body.token as string;
    await request(app).post(`/admin/packages/${b}/publish`).set(h).send({});
    expect((await preview(a, tokenA)).status).toBe(200);
  });
});
