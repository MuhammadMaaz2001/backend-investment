import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import * as packagesService from "../../src/packages/service";
import { createAdmin } from "../factories/users";
import { createCategory, createDraftPackage, saveTestBankDetails } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

// Locks in assertPublishReady (packages/service.ts) — publishing must fail with the specific
// set of missing items, not just "fail somehow", and must succeed once they're all present.
// disclaimerText joined allocations/gallery_or_section as a third completeness requirement
// (see CLAUDE.md's "disclaimer required to publish" entry) — an investor must accept a
// package's disclaimer on every investment (investments/service.ts's commit(), 409 with none),
// so a published package with none was reachable but uninvestable. The receiving bank account is
// the fourth: an investor is told where to send their money by the package, so a published package
// without one could be committed to but never paid (missing item "bank_details").
describe("Package publish completeness", () => {
  it("422s listing all four missing items on a totally empty draft", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const pkg = await createDraftPackage();

    const res = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});

    expect(res.status).toBe(422);
    expect([...res.body.error.details.missing].sort()).toEqual(["allocations", "bank_details", "disclaimer", "gallery_or_section"]);
  });

  it("422s listing only the still-missing items once allocations exist", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });

    const res = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});

    expect(res.status).toBe(422);
    expect([...res.body.error.details.missing].sort()).toEqual(["bank_details", "disclaimer", "gallery_or_section"]);
  });

  it("422s with only \"disclaimer\" once allocations, a section and bank details exist but no disclaimer is set", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });
    await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>hi</p>" }],
    });
    await saveTestBankDetails(pkg.id);

    const res = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});

    expect(res.status).toBe(422);
    expect(res.body.error.details.missing).toEqual(["disclaimer"]);
  });

  it("treats whitespace-only disclaimer text as missing, both via B8 publish and B4's status field", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });
    await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>hi</p>" }],
    });
    await saveTestBankDetails(pkg.id);
    await packagesService.updatePackage(pkg.id, { disclaimerText: "   " });

    const viaPublish = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});
    expect(viaPublish.status).toBe(422);
    expect(viaPublish.body.error.details.missing).toEqual(["disclaimer"]);

    const viaUpdateStatus = await request(app)
      .patch(`/admin/packages/${pkg.id}`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ status: "published" });
    expect(viaUpdateStatus.status).toBe(422);
    expect(viaUpdateStatus.body.error.details.missing).toEqual(["disclaimer"]);
  });

  it("treats a markup-only disclaimer (an empty paragraph) as missing, same as whitespace-only text", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });
    await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>hi</p>" }],
    });
    // Bypasses the route-level schema (which allows saving a markup-only document, same as it
    // always allowed saving whitespace-only text) to set exactly this state directly, same
    // pattern as the whitespace-only test above.
    await saveTestBankDetails(pkg.id);
    await packagesService.updatePackage(pkg.id, { disclaimerText: "<p>&nbsp;</p>" });

    const res = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});
    expect(res.status).toBe(422);
    expect(res.body.error.details.missing).toEqual(["disclaimer"]);
  });

  it("publishes once allocations, a section, a real disclaimer and bank details all exist", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });
    await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>hi</p>" }],
    });
    await saveTestBankDetails(pkg.id);
    await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks described here." });

    const res = await request(app)
      .post(`/admin/packages/${pkg.id}/publish`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("published");
  });

  it("also applies via PATCH's status field, not just the dedicated publish endpoint", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, {
      allocations: [{ categoryId: category.id, weight: "1.0000" }],
    });
    await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>hi</p>" }],
    });
    await saveTestBankDetails(pkg.id);
    await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks described here." });

    const res = await request(app)
      .patch(`/admin/packages/${pkg.id}`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ status: "published" });

    expect(res.status).toBe(200);
    expect(res.body.package.status).toBe("published");
  });
});
