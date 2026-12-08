import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { resolvePartyFacts } from "../../src/investors/partyFacts";
import { createApprovedBusinessInvestor, createApprovedInvestor } from "../factories/users";

// Which value the agreement prints for each party detail: the investor's own current value for an
// individual (falling back to what KYC approved), the approved company record for a business.

async function load(investorId: string) {
  const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId }, include: { user: true } });
  const kycProfile = await prisma.kycProfile.findUnique({
    where: { investorId },
    include: { individualDetails: true, companyKyc: true },
  });
  return resolvePartyFacts({ investor, kycProfile });
}

describe("resolvePartyFacts", () => {
  it("an individual who has corrected nothing gets the KYC-approved nationality, address and tax id", async () => {
    const { investorProfile, kycProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { nationality: "" } }); // as sign-up leaves it
    await prisma.kycProfile.update({ where: { id: kycProfile.id }, data: { nationality: "Pakistani", taxId: "TAX-1" } });
    await prisma.kycIndividualDetails.create({ data: { kycProfileId: kycProfile.id, residentialAddress: "1 Approved Road" } });

    expect(await load(investorProfile.id)).toMatchObject({
      partyType: "individual",
      nationalityOrJurisdiction: "Pakistani",
      taxId: "TAX-1",
      address: "1 Approved Road",
    });
  });

  it("an individual's own corrected value wins over the KYC one", async () => {
    const { investorProfile, kycProfile } = await createApprovedInvestor();
    await prisma.kycProfile.update({ where: { id: kycProfile.id }, data: { nationality: "Pakistani", taxId: "TAX-1" } });
    await prisma.kycIndividualDetails.create({ data: { kycProfileId: kycProfile.id, residentialAddress: "1 Approved Road" } });
    await prisma.investorProfile.update({
      where: { id: investorProfile.id },
      data: { nationality: "British", taxId: "TAX-2", address: "2 Corrected Road", identityDocumentNumber: "P999" },
    });

    expect(await load(investorProfile.id)).toMatchObject({
      nationalityOrJurisdiction: "British",
      taxId: "TAX-2",
      address: "2 Corrected Road",
      primaryIdentityNumber: "P999",
    });
  });

  it("a blank or whitespace-only value is treated as not provided (the KYC value, if any, applies)", async () => {
    const { investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { address: "   ", taxId: "", nationality: "" } });
    expect(await load(investorProfile.id)).toMatchObject({ address: null, taxId: null, nationalityOrJurisdiction: "US" });
  });

  it("a business always prints the approved company record, whatever the signatory has on their own profile", async () => {
    const { investorProfile } = await createApprovedBusinessInvestor();
    await prisma.investorProfile.update({
      where: { id: investorProfile.id },
      data: { nationality: "British", taxId: "TAX-2", address: "Somewhere Else", identityDocumentNumber: "P999" },
    });
    expect(await load(investorProfile.id)).toMatchObject({
      partyType: "business",
      nationalityOrJurisdiction: "AE",
      primaryIdentityNumber: "REG-998877",
      taxId: "COMPANY-TAX-1",
      address: "1 Business Bay, Dubai",
    });
  });
});
