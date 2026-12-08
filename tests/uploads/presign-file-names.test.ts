import { describe, expect, it } from "vitest";
import { assertSafeObjectKey } from "../../src/uploads/verify";
import * as packagesService from "../../src/packages/service";
import * as documentsService from "../../src/documents/service";
import * as esignAdmin from "../../src/esign/adminService";
import * as overview from "../../src/dashboard/overviewService";
import { createAdmin, createApprovedInvestor, createUser } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";

// A person's file name like "scan..pdf" or "a/../b.pdf" must mint a key that registration accepts: assertSafeObjectKey refuses ".." as a
// path trick, so a presign that kept the dots minted a key its own upload could never be registered under.
const AWKWARD_NAMES = ["scan..pdf", "my...file..png", "..hidden.jpg", "a/../b.png", "weird\..\name.pdf"];

function expectUsable(objectKey: string, prefix: string): void {
  expect(objectKey.startsWith(prefix)).toBe(true);
  expect(objectKey).not.toContain("..");
  expect(() => assertSafeObjectKey(objectKey)).not.toThrow();
}

describe("Presigned keys minted from a typed file name are always registrable", () => {
  it.each(AWKWARD_NAMES)("KYC document presign: %s", async (fileName) => {
    // An investor still filling in their KYC: an approved case takes no new uploads (documents/service.ts).
    const { user, investorProfile } = await createUser();
    const res = await documentsService.presignUpload(user.id, {
      documentType: "passport", category: "identity", ownerType: "applicant", fileName, mimeType: "image/jpeg", sizeBytes: 1024,
    } as never);
    expectUsable(res.objectKey, `kyc/${investorProfile.id}/`);
  });

  it.each(AWKWARD_NAMES)("package media presign: %s", async (fileName) => {
    const pkg = await createDraftPackage();
    const res = await packagesService.presignPackageUpload(pkg.id, { kind: "cover_image", fileName, mimeType: "image/png", sizeBytes: 2048 });
    expectUsable(res.objectKey, `packages/${pkg.id}/`);
  });

  it.each(AWKWARD_NAMES)("package update image presign: %s", async (fileName) => {
    const pkg = await createDraftPackage();
    const res = await packagesService.presignPackageUpload(pkg.id, { kind: "update_image", fileName, mimeType: "image/png", sizeBytes: 2048 });
    expectUsable(res.objectKey, `packages/${pkg.id}/update_image/`);
  });

  it.each(AWKWARD_NAMES)("e-sign template presign: %s", async (fileName) => {
    const res = await esignAdmin.presignTemplateUpload({ fileName, sizeBytes: 1000 } as never);
    expectUsable(res.objectKey, "esign/templates/");
  });

  it.each(AWKWARD_NAMES)("countersignature presign: %s", async (fileName) => {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createDraftPackage();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id });
    const res = await esignAdmin.presignCountersignatureUpload(investment.id, { fileName, mimeType: "application/pdf", sizeBytes: 1000 } as never);
    expectUsable(res.objectKey, `agreements/${investment.id}/countersigned/`);
  });

  it.each(AWKWARD_NAMES)("dashboard overview image presign: %s", async (fileName) => {
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const res = await overview.presignOverviewImage({ actorId: admin.id, ip: null }, { fileName, mimeType: "image/png", sizeBytes: 1000 } as never);
    expectUsable(res.objectKey, "dashboard-overview/");
  });
});
