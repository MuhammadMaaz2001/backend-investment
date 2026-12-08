import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createSignableTemplate, createTestTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";

// Admin-facing investment reads (items 1 + 2 of the admin-investments task) — see CLAUDE.md's
// admin-investments entry. Read-only: nothing in this suite exercises a write path this module
// itself owns — the lifecycle used to build up a rich detail row is driven entirely through the
// real investor-facing endpoints (commit/esign/funds-received/approve), exactly the same as
// tests/investments/activation.test.ts's own end-to-end demo.

function headersFor(userId: string, roles: string[]) {
  return authHeaderFor(userId, { roles });
}

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("Admin investments — role gating", () => {
  it("401 unauthenticated, 403 for investor/compliance_admin, 200 for finance_admin/admin/super_admin, on both list and detail", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id });

    const { user: investor } = await createAdmin({ roles: ["investor"] });
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });

    const unauthList = await request(app).get("/admin/investments");
    expect(unauthList.status).toBe(401);
    const unauthDetail = await request(app).get(`/admin/investments/${investment.id}`);
    expect(unauthDetail.status).toBe(401);

    for (const user of [investor, compliance]) {
      const listRes = await request(app).get("/admin/investments").set(headersFor(user.id, [user === investor ? "investor" : "compliance_admin"]));
      expect(listRes.status).toBe(403);
      const detailRes = await request(app)
        .get(`/admin/investments/${investment.id}`)
        .set(headersFor(user.id, [user === investor ? "investor" : "compliance_admin"]));
      expect(detailRes.status).toBe(403);
    }

    for (const [user, role] of [
      [finance, "finance_admin"],
      [admin, "admin"],
      [superAdmin, "super_admin"],
    ] as const) {
      const listRes = await request(app).get("/admin/investments").set(headersFor(user.id, [role]));
      expect(listRes.status).toBe(200);
      const detailRes = await request(app).get(`/admin/investments/${investment.id}`).set(headersFor(user.id, [role]));
      expect(detailRes.status).toBe(200);
    }
  });
});

describe("Admin investments — list: filtering and pagination", () => {
  it("returns every investment regardless of owner, with investor/package summary, principal, amountReceived, status, createdAt", async () => {
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });

    const { user: userA, investorProfile: investorA } = await createApprovedInvestor({ fullName: "Alice Investor" });
    const { user: userB, investorProfile: investorB } = await createApprovedInvestor({ fullName: "Bob Investor" });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const draftA = await createTestInvestment({ investorId: investorA.id, packageId: pkg.package.id, principal: "60000.00", status: "draft" });
    const activeB = await createTestInvestment({ investorId: investorB.id, packageId: pkg.package.id, principal: "70000.00", status: "active" });
    await prisma.investment.update({ where: { id: activeB.id }, data: { amountReceived: "70000.00" } });

    const listRes = await request(app).get("/admin/investments").set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(listRes.status).toBe(200);
    const ids = listRes.body.investments.map((i: { id: string }) => i.id);
    expect(ids).toContain(draftA.id);
    expect(ids).toContain(activeB.id);

    const draftRow = listRes.body.investments.find((i: { id: string }) => i.id === draftA.id);
    expect(draftRow.investor).toEqual({ id: investorA.id, fullName: "Alice Investor", rfid: null, email: userA.email });
    expect(draftRow.package).toMatchObject({ id: pkg.package.id, name: pkg.package.name, isDynamic: false });
    expect(draftRow.principal).toBe("60000.00");
    expect(draftRow.amountReceived).toBeNull();
    expect(draftRow.status).toBe("draft");
    expect(draftRow.internalRef).toBe(draftA.internalRef);
    expect(typeof draftRow.createdAt).toBe("string");

    const activeRow = listRes.body.investments.find((i: { id: string }) => i.id === activeB.id);
    expect(activeRow.investor.fullName).toBe("Bob Investor");
    expect(activeRow.amountReceived).toBe("70000.00");
    expect(activeRow.status).toBe("active");

    // Filter by status
    const draftOnly = await request(app)
      .get("/admin/investments?status=draft")
      .set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(draftOnly.status).toBe(200);
    const draftOnlyIds = draftOnly.body.investments.map((i: { id: string }) => i.id);
    expect(draftOnlyIds).toContain(draftA.id);
    expect(draftOnlyIds).not.toContain(activeB.id);

    const activeOnly = await request(app)
      .get("/admin/investments?status=active")
      .set(headersFor(financeAdmin.id, ["finance_admin"]));
    const activeOnlyIds = activeOnly.body.investments.map((i: { id: string }) => i.id);
    expect(activeOnlyIds).toContain(activeB.id);
    expect(activeOnlyIds).not.toContain(draftA.id);

    // An invalid status value 422s.
    const badStatus = await request(app)
      .get("/admin/investments?status=not_a_real_status")
      .set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(badStatus.status).toBe(422);
  });

  it("paginates the way other admin lists do (page/pageSize, total)", async () => {
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });

    const created = [];
    for (let i = 0; i < 3; i += 1) {
      created.push(
        await createTestInvestment({
          investorId: investorProfile.id,
          packageId: pkg.package.id,
          principal: `${60000 + i}.00`,
          status: i === 0 ? "draft" : "docs_signed",
        }),
      );
    }

    const page1 = await request(app)
      .get("/admin/investments?pageSize=2&page=1")
      .set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(page1.status).toBe(200);
    expect(page1.body.investments).toHaveLength(2);
    expect(page1.body.page).toBe(1);
    expect(page1.body.pageSize).toBe(2);
    expect(page1.body.total).toBeGreaterThanOrEqual(3);

    const page2 = await request(app)
      .get("/admin/investments?pageSize=2&page=2")
      .set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(page2.status).toBe(200);

    // No overlap between the two pages.
    const page1Ids = new Set(page1.body.investments.map((i: { id: string }) => i.id));
    const page2Ids = page2.body.investments.map((i: { id: string }) => i.id);
    for (const id of page2Ids) expect(page1Ids.has(id)).toBe(false);
  });

  it("404s on an unknown investment id", async () => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const res = await request(app)
      .get("/admin/investments/00000000-0000-0000-0000-000000000000")
      .set(headersFor(admin.id, ["admin"]));
    expect(res.status).toBe(404);
  });
});

describe("Admin investments — detail: a real investment through its whole lifecycle", () => {
  it("commit -> sign -> fund -> approve -> active: the admin detail read shows terms, the signing record, the funding reference, the dates once active, and the allocation snapshot", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id, tenureYears: 3 });
    const { fields } = await createSignableTemplate();

    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: checker } = await createAdmin({ roles: ["admin"] });
    const { user: viewingAdmin } = await createAdmin({ roles: ["super_admin"] });

    const investorHeaders = headersFor(user.id, ["investor"]);

    // The signable template's bankAccount field is a required auto field bound to
    // investor.bankAccountSummary — save it before committing, same as tests/esign/
    // signing.test.ts's own saveBankAndIdentity, or signing 422s with it listed as missing.
    const profileRes = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(investorHeaders)
      .send({
        identityDocumentType: "passport",
        identityDocumentNumber: "P1234567",
      });
    expect(profileRes.status).toBe(200);
    await ensureValidatedAccount(user.id, TEST_BANK_ACCOUNT);

    // 1. Draft — commit
    const commitRes = await request(app)
      .post("/investments")
      .set(investorHeaders)
      .send({
        packageId: pkg.package.id,
        principal: "80000.00",
        payoutFrequency: "yearly",
        professionalDeclarationAccepted: true,
        disclaimerAccepted: true,
      });
    expect(commitRes.status).toBe(201);
    const investmentId = commitRes.body.investment.id as string;

    const draftDetail = await request(app).get(`/admin/investments/${investmentId}`).set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(draftDetail.status).toBe(200);
    expect(draftDetail.body.investment.status).toBe("draft");
    expect(draftDetail.body.investment.esignEnvelope).toBeNull();
    expect(draftDetail.body.investment.allocations).toEqual([]);
    expect(draftDetail.body.investment.startDate).toBeNull();
    // Nothing is frozen until signing, so there is no snapshot to show yet.
    expect(draftDetail.body.investment.agreementPartySnapshot).toBeNull();

    // 2. Sign
    const startRes = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(investorHeaders);
    expect(startRes.status).toBe(200);
    const envelope = startRes.body.envelope as { id: string };

    const presignRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/signature-uploads/presign`)
      .set(investorHeaders)
      .send({ mimeType: "image/png", sizeBytes: TINY_PNG_BYTES.length });
    expect(presignRes.status).toBe(200);
    await fetch(presignRes.body.uploadUrl, { method: "PUT", body: TINY_PNG_BYTES, headers: { "Content-Type": "image/png" } });

    const signRes = await request(app)
      .post(`/esign/envelopes/${envelope.id}/sign`)
      .set(investorHeaders)
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.confirm.id, value: "true" },
          { fieldId: fields.choice.id, value: "email" },
          { fieldId: fields.investorSignature.id, signature: { method: "drawn", objectKey: presignRes.body.objectKey } },
        ],
      });
    expect(signRes.status).toBe(200);
    expect(signRes.body.envelope.status).toBe("completed");

    const signedDetail = await request(app).get(`/admin/investments/${investmentId}`).set(headersFor(viewingAdmin.id, ["super_admin"]));
    expect(signedDetail.status).toBe(200);
    expect(signedDetail.body.investment.status).toBe("docs_signed");
    expect(signedDetail.body.investment.esignEnvelope).not.toBeNull();
    expect(signedDetail.body.investment.esignEnvelope.status).toBe("completed");
    expect(signedDetail.body.investment.esignEnvelope.documentHash).toBe(signRes.body.envelope.documentHash);
    // The agreement version the envelope is pinned to: admins see it here (the signing certificate does not print it).
    const pinned = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: signedDetail.body.investment.esignEnvelope.id }, include: { template: true } });
    expect(signedDetail.body.investment.esignEnvelope.template).toEqual({ id: pinned.template.id, name: pinned.template.name, displayName: pinned.template.displayName, version: pinned.template.version });
    expect(signedDetail.body.investment.esignEnvelope.recipients).toHaveLength(1);
    expect(signedDetail.body.investment.esignEnvelope.recipients[0].status).toBe("signed");
    expect(signedDetail.body.investment.esignEnvelope.recipients[0].signedDate).not.toBeNull();

    // What the document printed, frozen at signing: the admin sees exactly what the investor
    // sees, and it does not follow the investor's profile afterwards.
    const snapshot = signedDetail.body.investment.agreementPartySnapshot;
    expect(snapshot).not.toBeNull();
    expect(snapshot.identityDocumentNumber).toBe("P1234567");
    expect(snapshot.bankDetails.details.bankName).toBe("Test Bank");
    const investorView = await request(app).get(`/investments/${investmentId}`).set(investorHeaders);
    expect(investorView.body.investment.agreementPartySnapshot).toEqual(snapshot);
    const changed = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(investorHeaders)
      .send({ identityDocumentNumber: "P7654321" });
    expect(changed.status).toBe(200);
    await prisma.investingAccount.updateMany({ where: { investor: { userId: user.id } }, data: { bankDetails: { bankName: "Another Bank", country: "GB" } } });
    const afterChange = await request(app).get(`/admin/investments/${investmentId}`).set(headersFor(viewingAdmin.id, ["super_admin"]));
    expect(afterChange.body.investment.agreementPartySnapshot).toEqual(snapshot);

    // 3. Fund
    const fundingRes = await request(app).get(`/investments/${investmentId}/funding-instructions`).set(investorHeaders);
    expect(fundingRes.status).toBe(200);
    const reference = fundingRes.body.reference as string;

    const fundsRes = await request(app)
      .post(`/investments/${investmentId}/dev/funds-received`)
      .set(headersFor(financeAdmin.id, ["finance_admin"]))
      .send({ amountReceived: "80000.00" });
    expect(fundsRes.status).toBe(200);
    const approvalRequestId = fundsRes.body.approvalRequest.id as string;

    const fundedDetail = await request(app).get(`/admin/investments/${investmentId}`).set(headersFor(financeAdmin.id, ["finance_admin"]));
    expect(fundedDetail.body.investment.status).toBe("pending_approval");
    expect(fundedDetail.body.investment.amountReceived).toBe("80000.00");
    expect(fundedDetail.body.investment.shortfall).toBe("0.00");
    expect(fundedDetail.body.investment.internalRef).toBe(reference);

    // The ID number changed on the profile after signing, so compliance must screen the investor again before activation (kyc/rescreen.ts).
    const kycProfile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    for (const screeningType of ["sanctions", "pep"]) {
      const screened = await request(app)
        .post(`/admin/compliance/${kycProfile.id}/screening`)
        .set(headersFor(checker.id, ["admin"]))
        .send({ subjectType: "applicant", screeningType, result: "clear" });
      expect(screened.status).toBe(201);
    }

    // 4. A different admin approves -> active
    const approveRes = await request(app)
      .post(`/admin/approvals/${approvalRequestId}/approve`)
      .set(headersFor(checker.id, ["admin"]))
      .send({});
    expect(approveRes.status).toBe(200);

    // 5. Final detail read — terms, dates, allocation snapshot
    const finalDetail = await request(app).get(`/admin/investments/${investmentId}`).set(headersFor(viewingAdmin.id, ["super_admin"]));
    expect(finalDetail.status).toBe(200);
    const inv = finalDetail.body.investment;

    expect(inv.status).toBe("active");
    // Activated in this very test, so the investor now holds their RFID.
    expect(inv.investor).toEqual({ id: investorProfile.id, fullName: investorProfile.fullName, rfid: expect.stringMatching(/^BX-RFID-\d{6}$/), email: user.email });
    expect(inv.package).toMatchObject({ id: pkg.package.id, name: pkg.package.name, isDynamic: false, tenureYears: 3 });
    expect(inv.principal).toBe("80000.00");
    expect(inv.amountReceived).toBe("80000.00");
    expect(inv.shortfall).toBe("0.00");
    expect(inv.currency).toBe("USD");
    expect(inv.payoutFrequency).toBe("yearly");
    expect(inv.chosenTenureYears).toBeNull(); // fixed-tenure package
    expect(inv.internalRef).toBe(reference);
    expect(inv.professionalDeclarationAccepted).toBe(true);
    expect(inv.professionalDeclarationAcceptedAt).not.toBeNull();
    expect(typeof inv.disclaimerAcceptedText).toBe("string");
    expect(inv.disclaimerAcceptedAt).not.toBeNull();
    expect(inv.startDate).not.toBeNull();
    expect(inv.maturityDate).not.toBeNull();
    expect(inv.lockInEnd).toBe(inv.maturityDate);
    expect(inv.allocations).toHaveLength(1);
    expect(inv.allocations[0]).toEqual({ categoryId: category.id, categoryName: category.name, weight: "1.0000" });
    expect(inv.esignEnvelope.status).toBe("completed");
  });
});

describe("Admin investments — detail: whether a countersigned copy is on record", () => {
  // A signed investment, and optionally the countersigned copy an admin recorded against it (the row
  // POST /admin/esign/investments/:id/countersignature writes).
  async function signedInvestment(options: { countersignedBy?: string } = {}) {
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "docs_signed" });
    const template = await createTestTemplate();
    await prisma.esignEnvelope.create({
      data: { templateId: template.id, investmentId: investment.id, status: "completed", completedDate: new Date("2026-09-01T10:00:00Z"), createdAt: new Date() },
    });
    const uploadedAt = new Date("2026-09-03T12:30:00Z");
    if (options.countersignedBy) {
      await prisma.document.create({
        data: {
          userId: user.id,
          investmentId: investment.id,
          type: "agreement",
          url: `agreements/${investment.id}/countersigned/test-scan.pdf`,
          signed: true,
          uploadedBy: options.countersignedBy,
          createdAt: uploadedAt,
        },
      });
    }
    return { investment, uploadedAt };
  }

  it("tells admin and super_admin when and by whom, without opening it or writing an audit entry", async () => {
    const { user: uploader } = await createAdmin({ roles: ["admin"] });
    await prisma.user.update({ where: { id: uploader.id }, data: { displayName: "Dana Uploader" } });
    const { investment, uploadedAt } = await signedInvestment({ countersignedBy: uploader.id });
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const auditsBefore = await prisma.auditLog.count();

    for (const [viewer, role] of [
      [admin, "admin"],
      [superAdmin, "super_admin"],
    ] as const) {
      const res = await request(app).get(`/admin/investments/${investment.id}`).set(headersFor(viewer.id, [role]));
      expect(res.status).toBe(200);
      expect(res.body.investment.esignEnvelope.countersignature).toEqual({
        uploadedAt: uploadedAt.toISOString(),
        uploadedBy: { id: uploader.id, name: "Dana Uploader", email: uploader.email },
      });
      // A record of it, never the file: no key or link rides along.
      expect(JSON.stringify(res.body)).not.toContain("countersigned/test-scan.pdf");
    }
    expect(await prisma.auditLog.count()).toBe(auditsBefore);
  });

  it("is null when no countersigned copy is on record", async () => {
    const { investment } = await signedInvestment();
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const res = await request(app).get(`/admin/investments/${investment.id}`).set(headersFor(admin.id, ["admin"]));
    expect(res.status).toBe(200);
    expect(res.body.investment.esignEnvelope).not.toBeNull();
    expect(res.body.investment.esignEnvelope.countersignature).toBeNull();
  });

  it("is always null for finance_admin, who cannot open the countersigned copy", async () => {
    const { user: uploader } = await createAdmin({ roles: ["admin"] });
    const { investment } = await signedInvestment({ countersignedBy: uploader.id });
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const res = await request(app).get(`/admin/investments/${investment.id}`).set(headersFor(finance.id, ["finance_admin"]));
    expect(res.status).toBe(200);
    expect(res.body.investment.esignEnvelope).not.toBeNull();
    expect(res.body.investment.esignEnvelope.countersignature).toBeNull();
  });
});
