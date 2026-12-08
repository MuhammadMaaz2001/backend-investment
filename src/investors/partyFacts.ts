import { CompanyKyc, InvestorProfile, KycIndividualDetails, KycProfile } from "../generated/prisma/client";

// ==========================================================
// The one place that decides which value the agreement prints for each party detail.
//
// An INDIVIDUAL investor's own current value (investor_profiles) wins when they have one; until
// then the KYC-approved value is used. A BUSINESS investor's company facts (jurisdiction,
// registration number, registered address, tax id) always come from the approved KYB record —
// they are facts about the company, not something a signatory corrects at signing. Both the
// merged document and the frozen snapshot read these, so they cannot disagree.
// ==========================================================

export interface PartyFactsSource {
  investor: InvestorProfile & { user: { email: string } };
  kycProfile: (KycProfile & { individualDetails: KycIndividualDetails | null; companyKyc: CompanyKyc | null }) | null;
}

export interface PartyFacts {
  partyType: "individual" | "business";
  fullName: string;
  email: string;
  phone: string;
  nationalityOrJurisdiction: string | null;
  // Row 1 on the agreement ("Passport / Registration No."): the investor's identity document
  // number, or the company's registration number.
  primaryIdentityNumber: string | null;
  taxId: string | null;
  address: string | null;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function resolvePartyFacts({ investor, kycProfile }: PartyFactsSource): PartyFacts {
  const email = investor.user.email;

  if (kycProfile?.kycType === "business") {
    const company = kycProfile.companyKyc;
    return {
      partyType: "business",
      fullName: investor.fullName,
      email,
      phone: investor.phone,
      nationalityOrJurisdiction: clean(company?.jurisdiction),
      primaryIdentityNumber: clean(company?.regNumber),
      taxId: clean(company?.taxId),
      address: clean(company?.registeredAddress),
    };
  }

  return {
    partyType: "individual",
    fullName: investor.fullName,
    email,
    phone: investor.phone,
    nationalityOrJurisdiction: clean(investor.nationality) ?? clean(kycProfile?.nationality),
    primaryIdentityNumber: clean(investor.identityDocumentNumber),
    taxId: clean(investor.taxId) ?? clean(kycProfile?.taxId),
    address: clean(investor.address) ?? clean(kycProfile?.individualDetails?.residentialAddress),
  };
}

// The correctable fields a company's signatory can NOT change on the agreement (they are the
// company's own registered details). Named as in the corrections API.
export const COMPANY_LOCKED_FIELDS = [
  "nationality",
  "address",
  "taxId",
  "identityDocumentType",
  "identityDocumentNumber",
] as const;

// What a business investor can't change on the document, and why — shown by the client next to
// each locked field. The reasons are written for the investor.
export const COMPANY_FACT_LOCKED_REASON =
  "This is your company's registered detail, verified when your company was approved. To change it, please contact support.";
export const EMAIL_LOCKED_REASON =
  "This is the email address you sign in with, so it can't be changed while signing. To change it, please contact support.";
