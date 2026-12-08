import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as packagesService from "../../src/packages/service";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { TEST_BANK_DETAILS, createBankDetailsActor, createCategory, createDraftPackage, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { extractPdfText } from "../helpers/pdfText";
import { getOpenApiDocument } from "../helpers/openapi";

// A package carries its own receiving bank account (package_bank_details), saved from the package
// builder through the same create/update calls as the disclaimer. These tests cover what that
// means end to end: it is required to publish, each package sends its investors to its own account,
// an investment keeps the account it was first shown, a change tells every admin without revealing
// the account, and the old global record is gone.

let worker: Worker;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

const adminHeaders = (userId: string, roles: string[] = ["admin"]) => authHeaderFor(userId, { roles });

const account = (overrides: Record<string, unknown> = {}) => ({ ...TEST_BANK_DETAILS, ...overrides });

async function newAdmin(roles: string[] = ["admin"]) {
  const { user } = await createAdmin({ roles });
  return { user, headers: adminHeaders(user.id, roles) };
}

// A draft with everything a package needs to publish EXCEPT its bank account.
async function draftWithoutBankDetails(name = "Test Package") {
  const category = await createCategory();
  const pkg = await createDraftPackage({ name });
  await packagesService.setAllocations(pkg.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
  await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>About</p>" }] });
  await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks described here." });
  return pkg;
}

const patch = (id: string, headers: Record<string, string>, body: Record<string, unknown>) =>
  request(app).patch(`/admin/packages/${id}`).set(headers).send(body);

async function fundingFor(headers: Record<string, string>, investmentId: string) {
  return request(app).get(`/investments/${investmentId}/funding-instructions`).set(headers);
}

const downloadPdf = (id: string, headers: Record<string, string>) =>
  request(app)
    .get(`/investments/${id}/payment-instructions`)
    .set(headers)
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });

describe("Saving a package's bank details from the package builder", () => {
  it("is accepted when a package is created, and read back on the package with a readable country name", async () => {
    const { headers } = await newAdmin();
    const res = await request(app)
      .post("/admin/packages")
      .set(headers)
      .send({ name: "Gold", isDynamic: false, tenureYears: 3, minInvestment: "50000.00", bankDetails: account() });
    expect(res.status).toBe(201);
    expect(res.body.package.bankDetails).toMatchObject({ bankName: "Test Bank", accountNumber: "TEST-ACCOUNT-0001", country: "GB", countryName: "United Kingdom" });

    const detail = await request(app).get(`/admin/packages/${res.body.package.id}`).set(headers);
    expect(detail.status).toBe(200);
    expect(detail.body.package.bankDetails).toEqual(res.body.package.bankDetails);
  });

  it("is null on a package that has none, and a PATCH that omits it leaves the stored account alone", async () => {
    const { headers } = await newAdmin();
    const pkg = await createDraftPackage();
    expect((await request(app).get(`/admin/packages/${pkg.id}`).set(headers)).body.package.bankDetails).toBeNull();

    expect((await patch(pkg.id, headers, { bankDetails: account() })).status).toBe(200);
    const renamed = await patch(pkg.id, headers, { subtitle: "A new subtitle" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.package.bankDetails.accountNumber).toBe("TEST-ACCOUNT-0001");
  });

  it("replaces the stored account whole when one is sent, with every field that does not apply stored as a real null", async () => {
    const { headers } = await newAdmin();
    const pkg = await createDraftPackage();
    await patch(pkg.id, headers, { bankDetails: account({ city: "London", postalCode: "EC1A 1BB" }) });

    const res = await patch(pkg.id, headers, {
      bankDetails: { bankName: "US Bank", accountName: "Alpha Inc", accountNumber: "555", bankAddress: "1 Wall St", country: "US", currency: "USD", iban: "", city: "" },
    });
    expect(res.status).toBe(200);
    expect(res.body.package.bankDetails).toMatchObject({ bankName: "US Bank", iban: null, swiftBic: null, city: null, postalCode: null, achRoutingNumber: null });
    const row = await prisma.packageBankDetails.findUniqueOrThrow({ where: { packageId: pkg.id } });
    expect(row.iban).toBeNull();
    expect(row.city).toBeNull();
  });

  it("only a catalog admin may save it — finance and compliance admins and investors are refused", async () => {
    const pkg = await createDraftPackage();
    for (const roles of [["finance_admin"], ["compliance_admin"]]) {
      const { headers } = await newAdmin(roles);
      expect((await patch(pkg.id, headers, { bankDetails: account() })).status).toBe(403);
    }
    const { user } = await createApprovedInvestor();
    expect((await patch(pkg.id, authHeaderFor(user.id, { roles: ["investor"] }), { bankDetails: account() })).status).toBe(403);
    expect(await prisma.packageBankDetails.count()).toBe(0);
  });

  it("never reaches an investor through the package they read: not in the list, not in the detail", async () => {
    const { package: pkg } = await createPublishedPackageWithAllocations({ bankDetails: account({ accountNumber: "SECRET-ACCT-77" }) });
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const list = await request(app).get("/packages").set(headers);
    const detail = await request(app).get(`/packages/${pkg.id}`).set(headers);
    expect(list.status).toBe(200);
    expect(detail.status).toBe(200);
    for (const body of [JSON.stringify(list.body), JSON.stringify(detail.body)]) {
      expect(body).not.toContain("SECRET-ACCT-77");
      expect(body).not.toContain("bankDetails");
      expect(body).not.toContain("Test Bank");
    }
  });
});

describe("Validation of the bank details", () => {
  async function save(body: Record<string, unknown>) {
    const { headers } = await newAdmin();
    const pkg = await createDraftPackage();
    return patch(pkg.id, headers, { bankDetails: { ...TEST_BANK_DETAILS, iban: undefined, swiftBic: undefined, ...body } });
  }

  it("accepts routing numbers that are not nine digits, and stores them as typed", async () => {
    const res = await save({ achRoutingNumber: "12345", fedwireRoutingNumber: "AB-1234567890" });
    expect(res.status).toBe(200);
    expect(res.body.package.bankDetails.achRoutingNumber).toBe("12345");
    expect(res.body.package.bankDetails.fedwireRoutingNumber).toBe("AB-1234567890");

    // Longer, shorter and lettered: whatever a country's rail uses.
    for (const value of ["1", "123456789012", "ABCDE-123", "12 34 56"]) {
      expect((await save({ achRoutingNumber: value })).status).toBe(200);
    }
  });

  it("refuses a blank routing number or an absurdly long one, and treats an empty one as not applicable", async () => {
    expect((await save({ achRoutingNumber: "   " })).status).toBe(422);
    expect((await save({ fedwireRoutingNumber: "   " })).status).toBe(422);
    expect((await save({ achRoutingNumber: "1".repeat(35) })).status).toBe(422);

    const empty = await save({ achRoutingNumber: "" });
    expect(empty.status).toBe(200);
    expect(empty.body.package.bankDetails.achRoutingNumber).toBeNull();
  });

  it("accepts an IBAN and a BIC written in spaced groups and stores the compact form; refuses obviously wrong ones", async () => {
    const ok = await save({ accountNumber: undefined, iban: "gb29 nwbk 6016 1331 9268 19", swiftBic: "nwbk gb2l" });
    expect(ok.status).toBe(200);
    expect(ok.body.package.bankDetails.iban).toBe("GB29NWBK60161331926819");
    expect(ok.body.package.bankDetails.swiftBic).toBe("NWBKGB2L");

    expect((await save({ iban: "1234567890" })).status).toBe(422);
    expect((await save({ swiftBic: "ABC" })).status).toBe(422);
  });

  it("needs an account number or an IBAN, a real country code and a currency code", async () => {
    expect((await save({ accountNumber: undefined })).status).toBe(422); // neither account number nor IBAN
    expect((await save({ country: "UK" })).status).toBe(422); // an alias, not an ISO code
    expect((await save({ country: undefined })).status).toBe(422);
    expect((await save({ currency: "DOLLARS" })).status).toBe(422);
    for (const missing of ["bankName", "accountName", "bankAddress"]) {
      expect((await save({ [missing]: undefined })).status).toBe(422);
      expect((await save({ [missing]: "   " })).status).toBe(422);
    }
  });
});

describe("Publishing needs the package's bank details", () => {
  it("is refused with the missing item \"bank_details\" when everything else is in place", async () => {
    const { headers } = await newAdmin();
    const pkg = await draftWithoutBankDetails();

    const viaPublish = await request(app).post(`/admin/packages/${pkg.id}/publish`).set(headers).send({});
    expect(viaPublish.status).toBe(422);
    expect(viaPublish.body.error.details.missing).toEqual(["bank_details"]);

    const viaStatus = await patch(pkg.id, headers, { status: "published" });
    expect(viaStatus.status).toBe(422);
    expect(viaStatus.body.error.details.missing).toEqual(["bank_details"]);
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).status).toBe("draft");
  });

  it("publishes once they are saved, through the publish endpoint", async () => {
    const { headers } = await newAdmin();
    const pkg = await draftWithoutBankDetails();
    expect((await patch(pkg.id, headers, { bankDetails: account() })).status).toBe(200);

    const res = await request(app).post(`/admin/packages/${pkg.id}/publish`).set(headers).send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("published");
  });

  it("publishes in a single request that sends the details together with the status", async () => {
    const { headers } = await newAdmin();
    const pkg = await draftWithoutBankDetails();

    const res = await patch(pkg.id, headers, { status: "published", bankDetails: account() });
    expect(res.status).toBe(200);
    expect(res.body.package.status).toBe("published");
    expect(res.body.package.bankDetails.accountNumber).toBe("TEST-ACCOUNT-0001");
  });

  it("saves nothing when the same request is refused: no account, no audit entry, no email", async () => {
    const { headers } = await newAdmin();
    await newAdmin(["finance_admin"]);
    const pkg = await createDraftPackage(); // no allocations or content, so publishing is refused

    const res = await patch(pkg.id, headers, { status: "published", bankDetails: account() });
    expect(res.status).toBe(422);
    expect(await prisma.packageBankDetails.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "package_bank_details_changed" } })).toBe(0);
    expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } })).toBe(0);
  });
});

describe("Each package sends its investors to its own account", () => {
  it("shows an investor the account of the package they invested in, in the funding instructions and the PDF", async () => {
    const { package: alpha } = await createPublishedPackageWithAllocations({ name: "Alpha", bankDetails: account({ bankName: "Alpha Bank", accountNumber: "ALPHA-111" }) });
    const { package: beta } = await createPublishedPackageWithAllocations({ name: "Beta", bankDetails: account({ bankName: "Beta Bank", accountNumber: "BETA-222", iban: undefined, swiftBic: undefined }) });
    const a = await createApprovedInvestor();
    const b = await createApprovedInvestor();
    const invA = await createTestInvestment({ investorId: a.investorProfile.id, packageId: alpha.id, status: "docs_signed" });
    const invB = await createTestInvestment({ investorId: b.investorProfile.id, packageId: beta.id, status: "docs_signed" });
    const headersA = authHeaderFor(a.user.id, { roles: ["investor"] });
    const headersB = authHeaderFor(b.user.id, { roles: ["investor"] });

    const fundingA = await fundingFor(headersA, invA.id);
    const fundingB = await fundingFor(headersB, invB.id);
    expect(fundingA.body.bankDetails).toMatchObject({ bankName: "Alpha Bank", accountNumber: "ALPHA-111" });
    expect(fundingB.body.bankDetails).toMatchObject({ bankName: "Beta Bank", accountNumber: "BETA-222", iban: null });

    const textA = (await extractPdfText((await downloadPdf(invA.id, headersA)).body as Buffer)).join(" ");
    const textB = (await extractPdfText((await downloadPdf(invB.id, headersB)).body as Buffer)).join(" ");
    expect(textA).toContain("ALPHA-111");
    expect(textA).toContain("Alpha Bank");
    expect(textA).not.toContain("BETA-222");
    expect(textB).toContain("BETA-222");
    expect(textB).toContain("Beta Bank");
    expect(textB).not.toContain("ALPHA-111");
  });
});

describe("Funding instructions always show the package's current account", () => {
  it("follows a later change to its package for an investment already shown the old account, and for one not yet shown anything", async () => {
    const { headers } = await newAdmin();
    const { package: pkg } = await createPublishedPackageWithAllocations({ bankDetails: account({ accountNumber: "OLD-ACCT-1" }) });
    const early = await createApprovedInvestor();
    const late = await createApprovedInvestor();
    const earlyInv = await createTestInvestment({ investorId: early.investorProfile.id, packageId: pkg.id, status: "docs_signed" });
    const lateInv = await createTestInvestment({ investorId: late.investorProfile.id, packageId: pkg.id, status: "docs_signed" });
    const earlyHeaders = authHeaderFor(early.user.id, { roles: ["investor"] });
    const lateHeaders = authHeaderFor(late.user.id, { roles: ["investor"] });

    // The first investor is shown the account, and the investment records it as last shown...
    expect((await fundingFor(earlyHeaders, earlyInv.id)).body.bankDetails.accountNumber).toBe("OLD-ACCT-1");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: earlyInv.id } })).fundingBankDetails).toMatchObject({ accountNumber: "OLD-ACCT-1" });

    // ...then an admin changes the package's account.
    expect((await patch(pkg.id, headers, { bankDetails: account({ accountNumber: "NEW-ACCT-2" }) })).status).toBe(200);

    // The first investor now sees the new account, everywhere, however often they ask.
    for (let i = 0; i < 2; i++) {
      expect((await fundingFor(earlyHeaders, earlyInv.id)).body.bankDetails.accountNumber).toBe("NEW-ACCT-2");
    }
    const pdf = (await extractPdfText((await downloadPdf(earlyInv.id, earlyHeaders)).body as Buffer)).join(" ");
    expect(pdf).toContain("NEW-ACCT-2");
    expect(pdf).not.toContain("OLD-ACCT-1");
    // The record only follows what was last shown; it does not decide what is shown.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: earlyInv.id } })).fundingBankDetails).toMatchObject({ accountNumber: "NEW-ACCT-2" });

    // The second investor had not been shown anything yet, so they get what the package holds now as well.
    expect((await fundingFor(lateHeaders, lateInv.id)).body.bankDetails.accountNumber).toBe("NEW-ACCT-2");
  });

  it("gives two simultaneous first views the same account", async () => {
    const { package: pkg } = await createPublishedPackageWithAllocations();
    const investor = await createApprovedInvestor();
    const investment = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, status: "docs_signed" });
    const headers = authHeaderFor(investor.user.id, { roles: ["investor"] });

    const [one, two] = await Promise.all([fundingFor(headers, investment.id), fundingFor(headers, investment.id)]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(one.body.bankDetails).toEqual(two.body.bankDetails);
  });

  it("says so in plain words, and changes nothing, when a package has no account at all (e.g. one published before this existed)", async () => {
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
    // Published directly, standing in for a package that was live before the account moved onto the package.
    await prisma.package.update({ where: { id: pkg.id }, data: { status: "published", disclaimerText: "Accept." } });
    const investor = await createApprovedInvestor();
    const investment = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, status: "docs_signed" });
    const headers = authHeaderFor(investor.user.id, { roles: ["investor"] });

    const res = await fundingFor(headers, investment.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("The payment details for this package haven't been set up yet. Please contact us.");
    const pdf = await request(app).get(`/investments/${investment.id}/payment-instructions`).set(headers);
    expect(pdf.status).toBe(409);

    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.status).toBe("docs_signed");
    expect(row.fundingBankDetails).toBeNull();
  });
});

describe("Changing a package's bank details tells every admin, without the account", () => {
  async function adminsAndPackage() {
    const finance = await createAdmin({ roles: ["finance_admin"] });
    const admin = await createAdmin({ roles: ["admin"] });
    const superAdmin = await createAdmin({ roles: ["super_admin"] });
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const pkg = await createDraftPackage({ name: "Platinum Fund" });
    return { finance: finance.user, admin: admin.user, superAdmin: superAdmin.user, compliance: compliance.user, pkg };
  }

  const waitForSent = () =>
    vi.waitFor(async () => {
      expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed", status: "pending" } })).toBe(0);
    }, { timeout: 8000 });

  it("emails every admin, including the one who made the change, and no one else", async () => {
    const { finance, admin, superAdmin, compliance, pkg } = await adminsAndPackage();

    const res = await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account({ accountNumber: "VERY-SECRET-9876", bankName: "Hidden Bank" }) });
    expect(res.status).toBe(200);

    const rows = await prisma.notification.findMany({ where: { channel: "email", type: "bank_details.changed" } });
    expect(rows.map((r) => r.userId).sort()).toEqual([finance.id, admin.id, superAdmin.id].sort());
    expect(rows.map((r) => r.userId)).not.toContain(compliance.id);

    await waitForSent();
    const emails = sentEmails.filter((e) => e.subject === "A package's receiving bank details were changed");
    expect(emails).toHaveLength(3);
    for (const email of emails) {
      const everything = [email.subject, email.body, email.html ?? ""].join("\n");
      expect(everything).toContain("Platinum Fund");
      expect(everything).toContain(admin.email);
      // Never the account: no number, IBAN, SWIFT, bank name, address or routing number.
      for (const secret of ["VERY-SECRET-9876", "Hidden Bank", "GB29NWBK60161331926819", "NWBKGB2L", "1 Test Street", "Alpha Holdings Ltd"]) {
        expect(everything).not.toContain(secret);
      }
    }
  });

  it("records who changed it, from where, and the full before and after, in the audit log", async () => {
    const { admin, pkg } = await adminsAndPackage();
    await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account({ accountNumber: "FIRST-1" }) });
    await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account({ accountNumber: "SECOND-2" }) });

    const entries = await prisma.auditLog.findMany({ where: { action: "package_bank_details_changed", entityId: pkg.id }, orderBy: { createdAt: "asc" } });
    expect(entries).toHaveLength(2);
    expect(entries[0].actor).toBe(admin.id);
    expect(entries[0].entity).toBe("package");
    const first = JSON.parse(entries[0].details as string);
    const second = JSON.parse(entries[1].details as string);
    expect(first.from).toBeNull();
    expect(first.to.accountNumber).toBe("FIRST-1");
    expect(second.from.accountNumber).toBe("FIRST-1");
    expect(second.to.accountNumber).toBe("SECOND-2");
    expect(second).toHaveProperty("userAgent");
  });

  it("counts the first save as a change (setting an account on a draft is what makes a publish dangerous)", async () => {
    const { admin, pkg } = await adminsAndPackage();
    await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account() });
    expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } })).toBe(3);

    // Setting it as part of creating the package does too.
    await request(app)
      .post("/admin/packages")
      .set(adminHeaders(admin.id))
      .send({ name: "Another", isDynamic: false, tenureYears: 3, minInvestment: "50000.00", bankDetails: account() });
    expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } })).toBe(6);
  });

  it("does nothing, and says nothing, when what is saved is exactly what is already stored", async () => {
    const { admin, pkg } = await adminsAndPackage();
    await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account() });
    const notifications = await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } });
    const audits = await prisma.auditLog.count({ where: { action: "package_bank_details_changed" } });

    // The same account, with the optional text typed differently (spaces) so it still normalises to the same.
    const again = await patch(pkg.id, adminHeaders(admin.id), { bankDetails: account({ iban: "GB29 NWBK 6016 1331 9268 19" }) });
    expect(again.status).toBe(200);
    expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } })).toBe(notifications);
    expect(await prisma.auditLog.count({ where: { action: "package_bank_details_changed" } })).toBe(audits);
  });

  it("says nothing when the package is edited without touching its bank details", async () => {
    const { admin, pkg } = await adminsAndPackage();
    await patch(pkg.id, adminHeaders(admin.id), { subtitle: "Only the subtitle" });
    expect(await prisma.notification.count({ where: { channel: "email", type: "bank_details.changed" } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "package_bank_details_changed" } })).toBe(0);
  });

  it("a service call that carries bank details without saying who made the change is refused outright", async () => {
    const pkg = await createDraftPackage();
    await expect(packagesService.updatePackage(pkg.id, { bankDetails: TEST_BANK_DETAILS })).rejects.toThrow();
    expect(await prisma.packageBankDetails.count()).toBe(0);
    // ...and works once it says who.
    await packagesService.updatePackage(pkg.id, { bankDetails: TEST_BANK_DETAILS }, await createBankDetailsActor());
    expect(await prisma.packageBankDetails.count()).toBe(1);
  });
});

describe("The global bank details record is gone", () => {
  it("has no routes, no table, no investment pointer and no entry in the API description", async () => {
    const { headers } = await newAdmin(["super_admin"]);
    for (const [method, path] of [["get", "/admin/bank-details/current"], ["get", "/admin/bank-details/history"], ["post", "/admin/bank-details"]] as const) {
      const res = await request(app)[method](path).set(headers).send({});
      expect(res.status).toBe(404);
    }

    const tables = await prisma.$queryRaw<{ name: string | null }[]>`SELECT to_regclass('public.bank_details')::text AS name`;
    expect(tables[0].name).toBeNull();
    const columns = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'investments' AND column_name = 'bank_details_id'`;
    expect(columns).toHaveLength(0);

    const doc = await getOpenApiDocument();
    expect(Object.keys(doc.body.paths).filter((p) => p.includes("bank-details"))).toEqual([]);
    expect(JSON.stringify(doc.body)).not.toContain("Admin Bank Details");
  });

  it("the package's own routes carry the account instead, in the API description", async () => {
    const doc = await getOpenApiDocument();
    const patchBody = doc.body.paths["/admin/packages/{id}"].patch.requestBody.content["application/json"].schema;
    expect(JSON.stringify(patchBody)).toContain("bankDetails");
    const investorDetail = doc.body.paths["/packages/{id}"].get.responses["200"].content["application/json"].schema;
    expect(JSON.stringify(investorDetail)).not.toContain("bankDetails");
  });
});
