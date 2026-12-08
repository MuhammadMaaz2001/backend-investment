import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import * as packagesService from "../../src/packages/service";
import { createDraftPackage, createPublishedPackageWithAllocations, TEST_BANK_DETAILS } from "../factories/catalog";
import { dataRoomAdmin, plainInvestor } from "../factories/dataRoom";

// GET /admin/packages/options: the package picker a finance admin drafts a profit period with. Every package, any status, by name, and
// nothing but {id, name, status, isDynamic}: the rest of the admin package (content, bank account, default investor share) stays on
// /admin/packages, which is admin | super_admin only.

const options = (h: object) => request(app).get("/admin/packages/options").set(h);

describe("GET /admin/packages/options", () => {
  it("lists every package, draft, published and archived, sorted by name, with only id, name, status and isDynamic", async () => {
    const { h } = await dataRoomAdmin(["finance_admin"]);
    expect((await options(h)).body).toEqual({ packages: [] });

    const published = (await createPublishedPackageWithAllocations({ name: "Bravo Fund", defaultInvestorSharePct: "65" })).package;
    const draft = await createDraftPackage({ name: "Alpha Homes", isDynamic: true });
    const archived = await createDraftPackage({ name: "Charlie Plots" });
    await packagesService.archivePackage(archived.id);

    const res = await options(h);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      packages: [
        { id: draft.id, name: "Alpha Homes", status: "draft", isDynamic: true },
        { id: published.id, name: "Bravo Fund", status: "published", isDynamic: false },
        { id: archived.id, name: "Charlie Plots", status: "archived", isDynamic: false },
      ],
    });
    // None of the admin-only package data rides along: not the receiving account, the share, the disclaimer or the content.
    const body = JSON.stringify(res.body);
    for (const leaked of [TEST_BANK_DETAILS.accountNumber!, TEST_BANK_DETAILS.iban!, "defaultInvestorSharePct", "bankDetails", "Accept the risks", "About this package"]) {
      expect(body).not.toContain(leaked);
    }
  });

  it("is for the payments roles: finance admin, admin and super admin; every other role, an investor and a stranger are refused", async () => {
    await createDraftPackage({ name: "Seen by the payments roles" });
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const res = await options((await dataRoomAdmin(roles)).h);
      expect({ roles, status: res.status, count: res.body.packages?.length }).toEqual({ roles, status: 200, count: 1 });
    }
    for (const roles of [["compliance_admin"], ["agent"]]) {
      expect({ roles, status: (await options((await dataRoomAdmin(roles)).h)).status }).toEqual({ roles, status: 403 });
    }
    expect((await options((await plainInvestor()).h)).status).toBe(403);
    expect((await request(app).get("/admin/packages/options")).status).toBe(401);
  });

  it("leaves the full admin package list where it was: a finance admin still can't read it", async () => {
    const { h } = await dataRoomAdmin(["finance_admin"]);
    expect((await request(app).get("/admin/packages").set(h)).status).toBe(403);
  });
});
