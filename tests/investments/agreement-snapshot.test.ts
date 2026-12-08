import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import * as investorsService from "../../src/investors/service";
import * as packagesService from "../../src/packages/service";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations, createDraftPackage } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createValidatedAccount } from "../factories/bank";

describe("Invest-flow data — agreement party snapshot (no retrospective change)", () => {
  it("a second investment pre-fills from current data; editing afterward leaves the first investment's snapshot untouched", async () => {
    const { investorProfile } = await createApprovedInvestor();
    // Two distinct packages, not one — a partial unique index (added alongside the commit
    // endpoint, see CLAUDE.md) now forbids two draft investments in the SAME package per
    // investor; this test is about snapshot independence across investments generally, not
    // about that rule specifically (tests/investments/commit.test.ts covers that).
    const pkg1 = await createPublishedPackageWithAllocations();
    const pkg2 = await createPublishedPackageWithAllocations();

    await investorsService.updateAgreementProfile(investorProfile.id, {
      identityDocumentType: "passport",
      identityDocumentNumber: "OLD1111111",
      nextOfKin: { name: "Old Kin", relationship: "Parent" },
    });
    await createValidatedAccount(investorProfile.id, "Old Legal Name", { bankDetails: { bankName: "Old Bank", country: "US", accountNumber: "OLD-ACC" } });

    const investment1 = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg1.package.id,
    });
    expect((investment1.agreementPartySnapshot as any).identityDocumentNumber).toBe("OLD1111111");
    expect((investment1.agreementPartySnapshot as any).bankDetails.legalName).toBe("Old Legal Name");

    // Editing "current" data — as if the investor updated their details before their next
    // investment.
    await investorsService.updateAgreementProfile(investorProfile.id, {
      identityDocumentNumber: "NEW2222222",
      nextOfKin: { name: "New Kin", relationship: "Sibling" },
    });
    await prisma.investingAccount.updateMany({ where: { investorId: investorProfile.id }, data: { legalName: "New Legal Name", bankDetails: { bankName: "New Bank", country: "AE", iban: "AE070331234567890123456" } } });

    const investment2 = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg2.package.id,
    });
    expect((investment2.agreementPartySnapshot as any).identityDocumentNumber).toBe("NEW2222222");
    expect((investment2.agreementPartySnapshot as any).bankDetails.legalName).toBe("New Legal Name");

    // The first investment's own stored snapshot must be completely untouched by the edit.
    const reFetched1 = await prisma.investment.findUniqueOrThrow({ where: { id: investment1.id } });
    expect((reFetched1.agreementPartySnapshot as any).identityDocumentNumber).toBe("OLD1111111");
    expect((reFetched1.agreementPartySnapshot as any).nextOfKin.name).toBe("Old Kin");
    expect((reFetched1.agreementPartySnapshot as any).bankDetails.legalName).toBe("Old Legal Name");
    expect((reFetched1.agreementPartySnapshot as any).bankDetails.details.bankName).toBe("Old Bank");
  });

  it("stores the chosen MAF tenure and the professional declaration acceptance on the investment itself", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const dynamicPkg = await createDraftPackage({ isDynamic: true });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: dynamicPkg.id,
      chosenTenureYears: 3,
      professionalDeclarationAccepted: true,
    });

    expect(investment.chosenTenureYears).toBe(3);
    expect(investment.professionalDeclarationAccepted).toBe(true);
    expect(investment.professionalDeclarationAcceptedAt).not.toBeNull();
  });

  it("an accepted disclaimer keeps its text after the package's disclaimer is edited", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const { package: pkg } = await packagesService.createPackage({
      name: "Disclaimer Test Package",
      isDynamic: false,
      tenureYears: 2,
      minInvestment: "50000.00",
      disclaimerText: "Version 1 disclaimer text",
    });

    const investment = await createTestInvestment({
      investorId: investorProfile.id,
      packageId: pkg.id,
      disclaimerAcceptedText: "Version 1 disclaimer text",
    });

    await packagesService.updatePackage(pkg.id, { disclaimerText: "Version 2 — materially different text" });

    const reFetchedPackage = await packagesService.getPackage(pkg.id);
    expect(reFetchedPackage.package.disclaimerText).toBe("Version 2 — materially different text");

    const reFetchedInvestment = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(reFetchedInvestment.disclaimerAcceptedText).toBe("Version 1 disclaimer text");
    expect(reFetchedInvestment.disclaimerAcceptedAt).not.toBeNull();
  });
});
