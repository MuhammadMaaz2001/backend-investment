import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createAdminWith } from "../factories/refunds";

// The retired bank_details:update requests are still in the history. Their subject names the package
// (when the record has one) and the account's last four characters — never the whole number in a list.

const PAYLOAD = {
  bankName: "Community Federal Savings Bank",
  accountName: "Sandbox Business",
  accountNumber: "8485767879",
  iban: "GB29NWBK60161331926819",
  achRoutingNumber: "026073150",
  currency: "USD",
};

async function legacyRequest(payload: Record<string, unknown>, entityId = randomUUID()) {
  return prisma.approvalRequest.create({
    data: {
      entityType: "bank_details",
      action: "update",
      entityId,
      maker: randomUUID(),
      checker: randomUUID(),
      status: "approved",
      approverRoles: ["super_admin"],
      requiredApprovals: 1,
      payload: payload as object,
      createdAt: new Date(),
      decidedAt: new Date(),
    },
  });
}

describe("retired bank_details approvals", () => {
  it("resolve a subject: the account's last four digits, and the package when the record names one", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const withPackage = await legacyRequest({ ...PAYLOAD, packageId: pkg.package.id });
    const global = await legacyRequest(PAYLOAD);

    const history = await request(app).get("/admin/approvals/history?entityType=bank_details").set(superAdmin.headers);
    expect(history.status).toBe(200);
    const rows = history.body.approvalRequests as { id: string; subject: Record<string, unknown>; registered: boolean; payload: Record<string, unknown> }[];
    const a = rows.find((r) => r.id === withPackage.id)!;
    const b = rows.find((r) => r.id === global.id)!;

    expect(a.registered).toBe(false);
    expect(a.subject).toMatchObject({ packageName: pkg.package.name, accountLast4: "7879", investorId: null, investorName: null });
    expect(b.subject).toMatchObject({ packageName: null, accountLast4: "7879" });
  });

  it("never show a full account number in a list; the single request still shows it to the super admin", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const row = await legacyRequest(PAYLOAD);

    const history = await request(app).get("/admin/approvals/history").set(superAdmin.headers);
    const listed = history.body.approvalRequests.find((r: { id: string }) => r.id === row.id);
    const text = JSON.stringify(listed);
    expect(text).not.toContain("8485767879");
    expect(text).not.toContain("GB29NWBK60161331926819");
    expect(text).not.toContain("026073150");
    expect(listed.payload.accountNumber).toBe("••••7879");
    expect(listed.payload.bankName).toBe("Community Federal Savings Bank");

    const detail = await request(app).get(`/admin/approvals/${row.id}`).set(superAdmin.headers);
    expect(detail.body.approvalRequest.payload.accountNumber).toBe("8485767879");
  });

  it("stay readable by the super admin only, and cannot be decided or raised", async () => {
    const superAdmin = await createAdminWith(["super_admin"]);
    const admin = await createAdminWith(["admin"]);
    const row = await legacyRequest(PAYLOAD);

    const history = await request(app).get("/admin/approvals/history").set(admin.headers);
    const asAdmin = history.body.approvalRequests.find((r: { id: string }) => r.id === row.id);
    expect(asAdmin.contentRedacted).toBe(true);
    expect(asAdmin.payload).toBeNull();
    expect(asAdmin.subject.accountLast4).toBeNull();
    expect(asAdmin.subject.packageName).toBeNull();

    const raise = await request(app).post("/admin/approvals").set(superAdmin.headers).send({ entityType: "bank_details", action: "update", entityId: randomUUID() });
    expect(raise.status).toBe(400);
  });
});
