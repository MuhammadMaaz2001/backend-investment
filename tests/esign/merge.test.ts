import { describe, expect, it } from "vitest";
import { buildMergeContext, ESIGN_DATA_BINDINGS, isKnownDataBinding, resolveMergeValues } from "../../src/esign/merge";
import { createApprovedBusinessInvestor, createApprovedInvestor } from "../factories/users";
import { TEST_ROI_TIERS, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createValidatedAccount } from "../factories/bank";
import * as investorsService from "../../src/investors/service";
import * as investmentsService from "../../src/investments/service";

describe("E-sign data bindings (esign/merge.ts)", () => {
  it("every registered binding is discoverable via isKnownDataBinding", () => {
    for (const key of Object.keys(ESIGN_DATA_BINDINGS)) {
      expect(isKnownDataBinding(key)).toBe(true);
    }
    expect(isKnownDataBinding("not.a.real.key")).toBe(false);
  });

  it("individual investor: identity/nationality/tax bindings resolve from the individual fields, company bindings stay null", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await investorsService.updateAgreementProfile(investorProfile.id, {
      identityDocumentType: "passport",
      identityDocumentNumber: "P9988776",
      nextOfKin: { name: "Sam Sibling", relationship: "Sister", phone: "+1000", email: undefined, address: undefined },
    });
    await createValidatedAccount(investorProfile.id, investorProfile.fullName, { bankDetails: { bankName: "First Bank", country: "US", accountNumber: "0099887766" } });

    const pkg = await createPublishedPackageWithAllocations();
    const commitRes = await request_commit(user.id, pkg.package.id);

    const ctx = await buildMergeContext(investorProfile.id, commitRes.id);
    const values = resolveMergeValues(ctx);

    expect(values["investor.fullName"]).toBe(investorProfile.fullName);
    expect(values["investor.primaryIdentityNumber"]).toBe("P9988776");
    expect(values["investor.nextOfKinSummary"]).toContain("Sam Sibling");
    expect(values["investor.nextOfKinSummary"]).toContain("Sister");
    expect(values["investor.bankAccountSummary"]).toContain("First Bank");
    expect(values["investor.bankAccountSummary"]).toContain("0099887766");
    expect(values["company.name"]).toBeNull();
    expect(values["company.regNumber"]).toBeNull();
    // The amount only: the agreement prints "USD" itself, in front of the blank.
    expect(values["investment.principal"]).toBe("50,000.00");
    expect(values["investment.internalRef"]).toBe(commitRes.internalRef);
    expect(values["package.name"]).toBe(pkg.package.name);
    expect(values["agreement.effectiveDate"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("business investor: company bindings resolve from company_kyc, primaryIdentityNumber falls back to the registration number", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const commitRes = await request_commit(user.id, pkg.package.id);

    const ctx = await buildMergeContext(investorProfile.id, commitRes.id);
    const values = resolveMergeValues(ctx);

    expect(values["company.name"]).toBe("Acme Holdings Ltd");
    expect(values["company.jurisdiction"]).toBe("United Arab Emirates");
    expect(values["company.regNumber"]).toBe("REG-998877");
    expect(values["investor.primaryIdentityNumber"]).toBe("REG-998877");
    expect(values["investor.taxId"]).toBe("COMPANY-TAX-1");
    expect(values["investor.nationalityOrJurisdiction"]).toBe("United Arab Emirates");
    expect(values["investor.address"]).toBe("1 Business Bay, Dubai");
  });

  it("dynamic package: lock-in period uses the investment's chosen tenure, not the package's own (null)", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    // Force the package dynamic for this check, bypassing the commit-time invariant tests.
    const { prisma } = await import("../../src/lib/prisma");
    await prisma.package.update({ where: { id: pkg.package.id }, data: { isDynamic: true, tenureYears: null } });
    await prisma.packageRoiTier.createMany({ data: TEST_ROI_TIERS.map((t) => ({ packageId: pkg.package.id, ...t })) });

    const { investment } = await investmentsService.commit(user.id, {
      packageId: pkg.package.id,
      principal: "50000.00",
      payoutFrequency: "yearly" as never,
      chosenTenureYears: 4,
      professionalDeclarationAccepted: true,
      disclaimerAccepted: true,
    });

    const ctx = await buildMergeContext(investorProfile.id, investment.id);
    const values = resolveMergeValues(ctx);
    expect(values["package.lockInPeriod"]).toBe("4 years (Investor Choice)");
    // The agreement prints the range for the tenure chosen (4 years: 21-24%), not one range for every tenure.
    expect(values["package.roiRange"]).toBe("21.00% – 24.00%");
  });

  it("a fixed package prints its own range, and a package with no terms prints a blank", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const fixed = await createPublishedPackageWithAllocations();
    const { prisma } = await import("../../src/lib/prisma");
    const inv = await createTestInvestment({ investorId: investorProfile.id, packageId: fixed.package.id });
    expect(resolveMergeValues(await buildMergeContext(investorProfile.id, inv.id))["package.roiRange"]).toBe("14.00% – 17.00%");
    await prisma.package.update({ where: { id: fixed.package.id }, data: { roiMin: null, roiMax: null } });
    expect(resolveMergeValues(await buildMergeContext(investorProfile.id, inv.id))["package.roiRange"]).toBeNull();
  });
});

async function request_commit(userId: string, packageId: string) {
  const { investment } = await investmentsService.commit(userId, {
    packageId,
    principal: "50000.00",
    payoutFrequency: "yearly" as never,
    professionalDeclarationAccepted: true,
    disclaimerAccepted: true,
  });
  return investment;
}
