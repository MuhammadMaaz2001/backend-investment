import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject, putObject } from "../../src/lib/s3";
import { authHeaderFor } from "../helpers/auth";
import { createAdmin, createUser } from "../factories/users";
import { PDF_BYTES, storeSample } from "../helpers/uploads";

const asAdmin = (id: string) => authHeaderFor(id, { roles: ["admin"] });
const BODY = { title: "What the company does", bodyHtml: "<p>We back <strong>real assets</strong>.</p>" };

describe("the investor dashboard overview panel", () => {
  it("is empty until an admin writes it, then every investor reads the same block", async () => {
    const { user: investor } = await createUser();
    const { user: other } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["admin"] });

    expect((await request(app).get("/dashboard/overview").set(authHeaderFor(investor.id))).body).toEqual({ overview: null });
    expect((await request(app).get("/admin/dashboard/overview").set(asAdmin(admin.id))).body).toEqual({ overview: null });

    const saved = await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send(BODY);
    expect(saved.status).toBe(200);
    expect(saved.body.overview).toMatchObject({ title: BODY.title, bodyHtml: BODY.bodyHtml, imageKey: null, imageUrl: null, updatedBy: { id: admin.id } });

    for (const who of [investor, other]) {
      const read = await request(app).get("/dashboard/overview").set(authHeaderFor(who.id));
      expect(read.status).toBe(200);
      expect(read.body.overview).toEqual({ title: BODY.title, bodyHtml: BODY.bodyHtml, imageUrl: null, updatedAt: expect.any(String) });
    }
  });

  it("sanitises the text on write with the existing allowlist, and audits the change without the content", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const res = await request(app)
      .put("/admin/dashboard/overview")
      .set(asAdmin(admin.id))
      .send({ title: "T", bodyHtml: '<p onclick="x()">Hello <script>alert(1)</script><a href="javascript:alert(2)">bad</a> <b>ok</b></p>' });
    expect(res.status).toBe(200);
    expect(res.body.overview.bodyHtml).not.toMatch(/script|onclick|javascript:/i);
    expect(res.body.overview.bodyHtml).toContain("<b>ok</b>");

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "dashboard_overview_updated", actor: admin.id } });
    expect(JSON.parse(audit.details!)).toEqual({ created: true, titleChanged: true, bodyChanged: true, imageChanged: false });
    expect(audit.details).not.toContain("Hello");

    const again = await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ title: "T", bodyHtml: "<p>Second</p>" });
    expect(again.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "dashboard_overview_updated" } })).toBe(2);
  });

  it("refuses an empty title or text, text that sanitising empties, and images inside the text", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const put = (body: object) => request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send(body);
    expect((await put({ title: "", bodyHtml: "<p>x</p>" })).status).toBe(422);
    expect((await put({ title: "T", bodyHtml: "<p>&nbsp;</p>" })).status).toBe(422);
    expect((await put({ title: "T", bodyHtml: '<p>x</p><img src="https://a.test/a.png">' })).status).toBe(422);
    expect((await put({ title: "T", bodyHtml: "<script>alert(1)</script>" })).status).toBe(400);
    expect((await put({ title: "T", bodyHtml: "<p>x</p>", extra: 1 })).status).toBe(422);
    expect(await prisma.dashboardOverview.count()).toBe(0);
  });

  it("takes an image through the upload checks: presign, upload, save; a replaced image is removed; null removes it", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: investor } = await createUser();

    const presign = await request(app).post("/admin/dashboard/overview/image/presign").set(asAdmin(admin.id)).send({ fileName: "hero image.jpg", mimeType: "image/jpeg", sizeBytes: 1000 });
    expect(presign.status).toBe(200);
    const key = presign.body.objectKey as string;
    expect(key.startsWith("dashboard-overview/")).toBe(true);
    await storeSample(key, "image/jpeg");

    const saved = await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ ...BODY, imageKey: key });
    expect(saved.status).toBe(200);
    expect(saved.body.overview.imageKey).toBe(key);
    expect(saved.body.overview.imageUrl).toMatch(/^http/);
    const investorView = await request(app).get("/dashboard/overview").set(authHeaderFor(investor.id));
    expect(investorView.body.overview.imageUrl).toMatch(/^http/);
    expect(investorView.body.overview).not.toHaveProperty("imageKey");

    // Leaving imageKey out keeps it.
    const kept = await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ title: "New title", bodyHtml: BODY.bodyHtml });
    expect(kept.body.overview.imageKey).toBe(key);

    // null removes it, and the stored file goes.
    const removed = await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ ...BODY, imageKey: null });
    expect(removed.body.overview).toMatchObject({ imageKey: null, imageUrl: null });
    await expect.poll(async () => await headObject(key)).toBeNull();
  });

  it("refuses an image that fails the upload checks, and deletes it", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    // Not uploaded at all.
    expect((await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ ...BODY, imageKey: "dashboard-overview/nothing-here.jpg" })).status).toBe(400);
    // A PDF stored where an image should be.
    await putObject("dashboard-overview/fake.jpg", PDF_BYTES(), "application/pdf");
    expect((await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ ...BODY, imageKey: "dashboard-overview/fake.jpg" })).status).toBe(400);
    expect(await headObject("dashboard-overview/fake.jpg")).toBeNull();
    // A key outside the panel's folder, or a path trick.
    for (const imageKey of ["kyc/someone/else.jpg", "dashboard-overview/../kyc/x.jpg"]) {
      expect((await request(app).put("/admin/dashboard/overview").set(asAdmin(admin.id)).send({ ...BODY, imageKey })).status).toBe(400);
    }
    // Presign refuses a type that is not an image.
    expect((await request(app).post("/admin/dashboard/overview/image/presign").set(asAdmin(admin.id)).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 })).status).toBe(400);
    expect(await prisma.dashboardOverview.count()).toBe(0);
  });

  it("is writable by admin and super admin only; investors read-only; finance and compliance admins cannot edit", async () => {
    const { user: investor } = await createUser();
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });

    expect((await request(app).put("/admin/dashboard/overview").set(authHeaderFor(investor.id)).send(BODY)).status).toBe(403);
    expect((await request(app).get("/admin/dashboard/overview").set(authHeaderFor(investor.id))).status).toBe(403);
    expect((await request(app).post("/admin/dashboard/overview/image/presign").set(authHeaderFor(investor.id)).send({ fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 })).status).toBe(403);
    for (const roles of [["finance_admin"], ["compliance_admin"]]) {
      const id = roles[0] === "finance_admin" ? finance.id : compliance.id;
      expect((await request(app).put("/admin/dashboard/overview").set(authHeaderFor(id, { roles })).send(BODY)).status).toBe(403);
    }
    expect((await request(app).put("/admin/dashboard/overview").send(BODY)).status).toBe(401);
    expect((await request(app).get("/dashboard/overview")).status).toBe(401);
    // An admin cannot use the investor's route.
    expect((await request(app).get("/dashboard/overview").set(asAdmin(superAdmin.id))).status).toBe(403);

    expect((await request(app).put("/admin/dashboard/overview").set(authHeaderFor(superAdmin.id, { roles: ["super_admin"] })).send(BODY)).status).toBe(200);
  });
});
