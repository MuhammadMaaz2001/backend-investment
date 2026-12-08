import { prisma } from "../lib/prisma";
import { resolveOwnInvestorProfile } from "../investors/service";
import { recomputeSuggestedRiskLevel } from "./risk";
import { notify, notifyMany, enqueueDispatch } from "../notifications/service";
import { getComplianceRecipientUserIds } from "./adminService";
import { INVESTOR_SAFE_DOCUMENT_FIELDS, INVESTOR_SAFE_PROFILE_FIELDS, investorKycStatus } from "./investorSafeFields";
import { BadRequestError, ConflictError, ValidationError } from "../errors/AppError";
import { isCountryCode } from "../lib/country";
import {
  KycDocCategory,
  KycDocOwnerType,
  KycDocumentType,
  KycEventType,
  KycProfileStatus,
  KycStep,
  Prisma,
} from "../generated/prisma/client";
import {
  BasicInfoInput,
  CompanyInput,
  IndividualDetailsInput,
  InvestorTypeInput,
  SourceOfFundsInput,
  SubmitInput,
} from "./schema";

// Exported — B10 (documents/service.ts's deleteDocument) reuses this exact list rather than
// maintaining a second copy that could drift from what B2-B9 actually treat as editable.
export const EDITABLE_STATUSES: KycProfileStatus[] = ["draft", "more_info_requested"];

async function getOrCreateKycProfile(investorId: string) {
  const existing = await prisma.kycProfile.findUnique({ where: { investorId } });
  if (existing) return existing;
  return prisma.kycProfile.create({
    data: { investorId, status: "draft", currentStep: "basic_info", updatedAt: new Date() },
  });
}

// What a second submit says when the case has already gone in: the application is with compliance (or decided), not editable.
function alreadySubmitted() {
  return new BadRequestError("This application has already been submitted and is waiting for review.");
}

function assertEditable(status: KycProfileStatus) {
  if (!EDITABLE_STATUSES.includes(status)) {
    throw new BadRequestError(`Cannot edit KYC profile while status is "${status}"`);
  }
}

// ALLOWLIST projection, not a denylist — see kyc/investorSafeFields.ts for the full rationale
// (a near-miss prompted this: two new risk columns had to be remembered and added to the old
// denylist by hand). `profile` may carry extra keys (relations, or a future admin-only
// column) — anything not named in INVESTOR_SAFE_PROFILE_FIELDS is simply never copied over,
// with no action required when a new column is added to kyc_profiles later.
function pickAllowlisted<T extends object, K extends readonly (keyof T)[]>(obj: T, fields: K): Pick<T, K[number]> {
  const safe = {} as Pick<T, K[number]>;
  for (const field of fields) {
    safe[field] = obj[field];
  }
  return safe;
}

function toInvestorSafeProfile<T extends Record<(typeof INVESTOR_SAFE_PROFILE_FIELDS)[number], unknown>>(
  profile: T,
): Pick<T, (typeof INVESTOR_SAFE_PROFILE_FIELDS)[number]> {
  const picked = pickAllowlisted(profile, INVESTOR_SAFE_PROFILE_FIELDS);
  // The internal second-approval step is never shown: it reads as under_review.
  return typeof picked.status === "string" ? { ...picked, status: investorKycStatus(picked.status) } : picked;
}

// Exported — documents/service.ts's registerDocument (B6) reuses this exact projection rather
// than maintaining a second copy. See kyc/investorSafeFields.ts for the allowlist and why
// `notes` (an admin-internal free-text field on kyc_documents, distinct from
// `rejectionReason`, which IS investor-facing) is the one column left off it.
export function toInvestorSafeDocument<T extends Record<(typeof INVESTOR_SAFE_DOCUMENT_FIELDS)[number], unknown>>(
  doc: T,
): Pick<T, (typeof INVESTOR_SAFE_DOCUMENT_FIELDS)[number]> {
  return pickAllowlisted(doc, INVESTOR_SAFE_DOCUMENT_FIELDS);
}

// current_step must only ever advance — an investor editing an earlier step from the review
// screen (or landing on "review" after a B11 restart, which intentionally jumps there with
// every step's data already intact) must never have the wizard regress and force them back
// through steps they've already completed. Every step-setting endpoint routes its target step
// through this instead of assigning it unconditionally. A null current (shouldn't happen post-
// creation — getOrCreateKycProfile always seeds "basic_info") is treated as earliest so the
// very first transition still applies normally.
const STEP_ORDER: KycStep[] = [
  "basic_info",
  "investor_type",
  "identity",
  "face",
  "address",
  "source_of_funds",
  "review",
];

function advanceStep(current: KycStep | null, target: KycStep): KycStep {
  const currentIndex = current ? STEP_ORDER.indexOf(current) : -1;
  const targetIndex = STEP_ORDER.indexOf(target);
  return targetIndex > currentIndex ? target : (current ?? target);
}

interface DocRequirement {
  category: KycDocCategory;
  // Omit to accept any documentType that carries this category; give an allowlist to also
  // pin the specific documentType (e.g. a "company" doc must be a reg cert, not a UBO
  // declaration — both share category=company, see COMPLETENESS_DOC_REQUIREMENTS below).
  documentTypes?: KycDocumentType[];
}

// Every document requirement the B9 completeness check enforces, keyed by a stable name.
// `category`/`documentTypes` reference the real KycDocCategory/KycDocumentType enum objects
// directly, not string literals, so a typo/rename fails the TypeScript build instead of
// silently reintroducing the "no submission can ever pass" class of bug (see CLAUDE.md's B9
// audit note for the incident this discipline comes from — the business branch once checked
// category="identity" instead of "company" and permanently blocked every business case).
// scripts/verify-kyc-completeness-categories.ts asserts every category/documentType here is
// a real enum member as a second, explicit line of defense on top of the type system.
//
// investor-web's upload slots must match this list exactly — see CLAUDE.md's "Slice 1 KYC
// document requirements" note for the full table and the reasoning behind each entry
// (particularly why UBO Declaration Form is category=company, not authorization).
export const COMPLETENESS_DOC_REQUIREMENTS: Record<string, DocRequirement> = {
  // individual (ownerType=applicant)
  individualIdentity: { category: KycDocCategory.identity },
  individualAddress: { category: KycDocCategory.address },
  individualSourceOfFunds: {
    category: KycDocCategory.source_of_funds,
    documentTypes: [
      KycDocumentType.bank_statement,
      KycDocumentType.salary_slip,
      KycDocumentType.financial_statements,
      KycDocumentType.property_deed,
      KycDocumentType.inheritance_doc,
    ],
  },
  // business — company-level (ownerType=company, ownerId=companyKyc.id)
  companyRegistration: {
    category: KycDocCategory.company,
    documentTypes: [KycDocumentType.company_reg_cert, KycDocumentType.trade_license, KycDocumentType.moa_aoa],
  },
  companyUboDeclaration: {
    category: KycDocCategory.company,
    documentTypes: [KycDocumentType.ubo_declaration],
  },
  companyAuthorization: {
    category: KycDocCategory.authorization,
    documentTypes: [KycDocumentType.board_resolution, KycDocumentType.power_of_attorney],
  },
  companySourceOfFunds: {
    category: KycDocCategory.source_of_funds,
    documentTypes: [KycDocumentType.bank_statement, KycDocumentType.financial_statements],
  },
  // business — per-director (ownerType=director, ownerId=director.id)
  directorIdentity: {
    category: KycDocCategory.identity,
    documentTypes: [KycDocumentType.passport, KycDocumentType.national_id, KycDocumentType.driving_license],
  },
  directorAddress: { category: KycDocCategory.address },
  // business — per-UBO (ownerType=ubo, ownerId=uboRecord.id)
  uboIdentity: {
    category: KycDocCategory.identity,
    documentTypes: [KycDocumentType.passport, KycDocumentType.national_id, KycDocumentType.driving_license],
  },
};

type KycDocumentRow = {
  category: KycDocCategory;
  documentType: KycDocumentType;
  ownerType: KycDocOwnerType;
  ownerId: string;
};

function hasRequiredDoc(
  documents: KycDocumentRow[],
  requirement: DocRequirement,
  ownerType: KycDocOwnerType,
  ownerId: string,
): boolean {
  return documents.some(
    (d) =>
      d.category === requirement.category &&
      d.ownerType === ownerType &&
      d.ownerId === ownerId &&
      (!requirement.documentTypes || requirement.documentTypes.includes(d.documentType)),
  );
}

async function getMissingRequirements(kycProfileId: string): Promise<string[]> {
  const profile = await prisma.kycProfile.findUniqueOrThrow({
    where: { id: kycProfileId },
    include: {
      individualDetails: true,
      companyKyc: { include: { directors: true, uboRecords: true } },
      documents: true,
      sourceOfFunds: true,
      beneficialOwners: true,
    },
  });

  const missing: string[] = [];
  const req = COMPLETENESS_DOC_REQUIREMENTS;

  if (
    !profile.fullLegalName ||
    !profile.dateOfBirth ||
    !profile.nationality ||
    !profile.countryOfResidence ||
    !profile.countryOfCitizenship ||
    !profile.expectedInvestmentAmount ||
    // A case saved before countries were held as ISO codes goes back to the form rather than being submitted with free text.
    !isCountryCode(profile.nationality) ||
    !isCountryCode(profile.countryOfResidence) ||
    !isCountryCode(profile.countryOfCitizenship)
  ) {
    missing.push("basic_info");
  }

  if (profile.kycType === "individual") {
    if (!profile.individualDetails) missing.push("individual_details");
    if (!hasRequiredDoc(profile.documents, req.individualIdentity, KycDocOwnerType.applicant, profile.investorId)) {
      missing.push("identity_document");
    }
    if (!hasRequiredDoc(profile.documents, req.individualAddress, KycDocOwnerType.applicant, profile.investorId)) {
      missing.push("address_document");
    }
    if (
      !hasRequiredDoc(profile.documents, req.individualSourceOfFunds, KycDocOwnerType.applicant, profile.investorId)
    ) {
      missing.push("source_of_funds_document");
    }
  } else if (profile.kycType === "business") {
    if (!profile.companyKyc) {
      missing.push("company_details");
    } else {
      // Same for the country of incorporation saved as free text.
      if (!isCountryCode(profile.companyKyc.jurisdiction ?? "")) missing.push("company_details");
      const companyKycId = profile.companyKyc.id;
      if (!profile.companyKyc.directors.length) missing.push("company_directors");

      if (!hasRequiredDoc(profile.documents, req.companyRegistration, KycDocOwnerType.company, companyKycId)) {
        missing.push("company_identity_document");
      }
      if (!hasRequiredDoc(profile.documents, req.companyUboDeclaration, KycDocOwnerType.company, companyKycId)) {
        missing.push("ubo_declaration_document");
      }
      if (!hasRequiredDoc(profile.documents, req.companyAuthorization, KycDocOwnerType.company, companyKycId)) {
        missing.push("authorization_document");
      }
      if (!hasRequiredDoc(profile.documents, req.companySourceOfFunds, KycDocOwnerType.company, companyKycId)) {
        missing.push("company_source_of_funds_document");
      }

      for (const director of profile.companyKyc.directors) {
        if (!hasRequiredDoc(profile.documents, req.directorIdentity, KycDocOwnerType.director, director.id)) {
          missing.push(`director_identity_document:${director.id}`);
        }
        if (!hasRequiredDoc(profile.documents, req.directorAddress, KycDocOwnerType.director, director.id)) {
          missing.push(`director_address_document:${director.id}`);
        }
      }

      // Every row in uboRecords is >=25% ownership by definition of that table — a company
      // with no UBO rows at all isn't blocked here, only rows that exist without a doc.
      for (const ubo of profile.companyKyc.uboRecords) {
        if (!hasRequiredDoc(profile.documents, req.uboIdentity, KycDocOwnerType.ubo, ubo.id)) {
          missing.push(`ubo_identity_document:${ubo.id}`);
        }
      }
    }

    if (profile.actingOnBehalf && !profile.beneficialOwners.length) missing.push("beneficial_owners");
  } else {
    missing.push("investor_type");
  }

  if (!profile.sourceOfFunds) missing.push("source_of_funds");

  return missing;
}

// B1 — reviews[] is the investor-safe review history (decision + notes + createdAt only,
// chronologically ordered) surfaced for investor-web's "track history" timeline. events[] is
// the milestone log (submitted/resubmitted/under_review/restarted — see kyc_events in
// prisma/schema.prisma), same investor-safe shape (type + createdAt only). Screening results,
// risk score/level, and reviewer identity are never included — see toInvestorSafeProfile and
// the requestedDocs omission below.
export async function getMyKyc(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const created = await getOrCreateKycProfile(investor.id);

  const full = await prisma.kycProfile.findUniqueOrThrow({
    where: { id: created.id },
    include: {
      individualDetails: true,
      companyKyc: { include: { directors: true, uboRecords: true } },
      documents: true,
      sourceOfFunds: true,
      beneficialOwners: true,
      reviews: { orderBy: { createdAt: "asc" } },
      events: { orderBy: { createdAt: "asc" } },
    },
  });

  const { individualDetails, companyKyc, documents, sourceOfFunds, beneficialOwners, reviews, events, ...rest } =
    full;
  const kycProfile = toInvestorSafeProfile(rest);

  return {
    kycProfile,
    individualDetails,
    companyKyc: companyKyc ? { ...companyKyc, beneficialOwners } : companyKyc,
    documents: documents.map(toInvestorSafeDocument),
    sourceOfFunds,
    reviews: reviews.map((r) => ({ decision: r.decision, notes: r.notes, createdAt: r.createdAt })),
    events: events.map((e) => ({ type: e.type, createdAt: e.createdAt })),
    currentStep: kycProfile.currentStep,
    status: kycProfile.status,
  };
}

// B2 — isPep and expectedInvestmentAmount both feed the risk-level suggestion (section 4), so
// every save here must recompute it (kyc/risk.ts) — wrapped in the same transaction as the
// field update for consistency. The investor never sees the result (toInvestorSafeProfile
// strips it below), but the computation must stay current for admin/C4 regardless.
export async function updateBasicInfo(userId: string, input: BasicInfoInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  assertEditable(profile.status);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.kycProfile.update({
      where: { id: profile.id },
      data: {
        fullLegalName: input.fullLegalName,
        dateOfBirth: new Date(input.dateOfBirth),
        nationality: input.nationality,
        countryOfResidence: input.countryOfResidence,
        countryOfCitizenship: input.countryOfCitizenship,
        expectedInvestmentAmount: input.expectedInvestmentAmount,
        taxId: input.taxId,
        isPep: input.isPep,
        pepDetails: input.pepDetails,
        heardAboutUs: input.heardAboutUs,
        currentStep: advanceStep(profile.currentStep, "investor_type"),
        updatedAt: new Date(),
      },
    });
    await recomputeSuggestedRiskLevel(tx, profile.id);
    return tx.kycProfile.findUniqueOrThrow({ where: { id: profile.id } });
  });

  return { kycProfile: toInvestorSafeProfile(updated) };
}

// B3 — switching kycType (individual <-> business) does NOT reset currentStep backward even
// though the new branch's required data (company details/directors/documents vs individual
// details/documents) is entirely different from what was previously completed. This is a
// known UX rough edge, not a safety gap: B9's completeness check (getMissingRequirements)
// validates the real underlying data for whatever kycType is currently set, never currentStep
// — so a case that looks "at review" after a type switch still correctly blocks submission
// until the new branch's actual requirements are met (verified live, see CLAUDE.md). Flagged
// as a judgment call: if product wants a type switch to visibly route the investor back to
// "identity" for the new branch, that would need an explicit exception to the forward-only
// rule here, not the generic advanceStep() used by every other step endpoint.
export async function setInvestorType(userId: string, input: InvestorTypeInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  assertEditable(profile.status);

  const updated = await prisma.kycProfile.update({
    where: { id: profile.id },
    data: {
      kycType: input.kycType,
      actingOnBehalf: input.actingOnBehalf,
      currentStep: advanceStep(profile.currentStep, "identity"),
      updatedAt: new Date(),
    },
  });

  return { kycProfile: toInvestorSafeProfile(updated) };
}

// B4a
export async function upsertIndividualDetails(userId: string, input: IndividualDetailsInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  assertEditable(profile.status);
  if (profile.kycType !== "individual") {
    throw new BadRequestError('Set investor type to "individual" first (B3)');
  }

  const details = await prisma.kycIndividualDetails.upsert({
    where: { kycProfileId: profile.id },
    update: { ...input },
    create: { kycProfileId: profile.id, ...input },
  });

  return { individualDetails: details };
}

// Blocks removing a director/UBO/beneficial-owner row that still has a kyc_documents row
// pointing at it (owner_type + owner_id) — deleting it would silently orphan that document.
async function assertNoAttachedDocs(
  tx: Prisma.TransactionClient,
  ownerType: (typeof KycDocOwnerType)[keyof typeof KycDocOwnerType],
  removedIds: string[],
  label: string,
) {
  if (!removedIds.length) return;
  const attached = await tx.kycDocument.count({
    where: { ownerType, ownerId: { in: removedIds } },
  });
  if (attached > 0) {
    throw new BadRequestError(
      `Cannot remove a ${label} that has an uploaded document attached — remove the document first`,
    );
  }
}

// B4b
export async function upsertCompany(userId: string, input: CompanyInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  assertEditable(profile.status);
  if (profile.kycType !== "business") {
    throw new BadRequestError('Set investor type to "business" first (B3)');
  }

  return prisma.$transaction(async (tx) => {
    const companyKyc = await tx.companyKyc.upsert({
      where: { kycProfileId: profile.id },
      update: {
        companyName: input.companyName,
        regNumber: input.regNumber,
        jurisdiction: input.jurisdiction,
        incorporationDate: input.incorporationDate ? new Date(input.incorporationDate) : null,
        natureOfBusiness: input.natureOfBusiness,
        registeredAddress: input.registeredAddress,
        taxId: input.taxId,
        bankDetails: input.bankDetails as Prisma.InputJsonValue | undefined,
      },
      create: {
        kycProfileId: profile.id,
        companyName: input.companyName,
        regNumber: input.regNumber,
        jurisdiction: input.jurisdiction,
        incorporationDate: input.incorporationDate ? new Date(input.incorporationDate) : null,
        natureOfBusiness: input.natureOfBusiness,
        registeredAddress: input.registeredAddress,
        taxId: input.taxId,
        bankDetails: input.bankDetails as Prisma.InputJsonValue | undefined,
      },
    });

    // --- directors: update rows that carry an id we recognize, create the rest, remove
    // whatever was dropped from the array (unless a document is attached to it) ---
    const existingDirectors = await tx.companyDirector.findMany({
      where: { companyKycId: companyKyc.id },
    });
    const existingDirectorIds = new Set(existingDirectors.map((d) => d.id));
    for (const d of input.directors) {
      if (d.id && !existingDirectorIds.has(d.id)) {
        throw new BadRequestError(`Unknown director id: ${d.id}`);
      }
    }
    const incomingDirectorIds = new Set(input.directors.filter((d) => d.id).map((d) => d.id!));
    const removedDirectorIds = existingDirectors
      .map((d) => d.id)
      .filter((id) => !incomingDirectorIds.has(id));
    await assertNoAttachedDocs(tx, KycDocOwnerType.director, removedDirectorIds, "director");
    if (removedDirectorIds.length) {
      await tx.companyDirector.deleteMany({ where: { id: { in: removedDirectorIds } } });
    }
    for (const d of input.directors) {
      const data = {
        companyKycId: companyKyc.id,
        fullName: d.fullName,
        nationality: d.nationality,
        designation: d.designation,
        isAuthorizedSignatory: d.isAuthorizedSignatory ?? false,
      };
      if (d.id) {
        await tx.companyDirector.update({ where: { id: d.id }, data });
      } else {
        await tx.companyDirector.create({ data });
      }
    }

    // --- UBOs: same reconciliation ---
    const uboInputs = input.uboRecords ?? [];
    const existingUbos = await tx.uboRecord.findMany({ where: { companyKycId: companyKyc.id } });
    const existingUboIds = new Set(existingUbos.map((u) => u.id));
    for (const u of uboInputs) {
      if (u.id && !existingUboIds.has(u.id)) {
        throw new BadRequestError(`Unknown UBO id: ${u.id}`);
      }
    }
    const incomingUboIds = new Set(uboInputs.filter((u) => u.id).map((u) => u.id!));
    const removedUboIds = existingUbos.map((u) => u.id).filter((id) => !incomingUboIds.has(id));
    await assertNoAttachedDocs(tx, KycDocOwnerType.ubo, removedUboIds, "UBO");
    if (removedUboIds.length) {
      await tx.uboRecord.deleteMany({ where: { id: { in: removedUboIds } } });
    }
    for (const u of uboInputs) {
      const data = {
        companyKycId: companyKyc.id,
        fullName: u.fullName,
        nationality: u.nationality,
        ownershipPercentage: u.ownershipPercentage,
        isPep: u.isPep ?? false,
      };
      if (u.id) {
        await tx.uboRecord.update({ where: { id: u.id }, data });
      } else {
        await tx.uboRecord.create({ data });
      }
    }

    // --- beneficial owners: only apply when actingOnBehalf; same reconciliation otherwise
    // treat the desired set as empty (drops existing rows through the same guarded path) ---
    const beneficialOwnerInputs = profile.actingOnBehalf ? input.beneficialOwners ?? [] : [];
    const existingBeneficialOwners = await tx.beneficialOwner.findMany({
      where: { kycProfileId: profile.id },
    });
    const existingBeneficialOwnerIds = new Set(existingBeneficialOwners.map((b) => b.id));
    for (const b of beneficialOwnerInputs) {
      if (b.id && !existingBeneficialOwnerIds.has(b.id)) {
        throw new BadRequestError(`Unknown beneficial owner id: ${b.id}`);
      }
    }
    const incomingBeneficialOwnerIds = new Set(
      beneficialOwnerInputs.filter((b) => b.id).map((b) => b.id!),
    );
    const removedBeneficialOwnerIds = existingBeneficialOwners
      .map((b) => b.id)
      .filter((id) => !incomingBeneficialOwnerIds.has(id));
    await assertNoAttachedDocs(
      tx,
      KycDocOwnerType.beneficial_owner,
      removedBeneficialOwnerIds,
      "beneficial owner",
    );
    if (removedBeneficialOwnerIds.length) {
      await tx.beneficialOwner.deleteMany({ where: { id: { in: removedBeneficialOwnerIds } } });
    }
    for (const b of beneficialOwnerInputs) {
      const data = {
        kycProfileId: profile.id,
        fullName: b.fullName,
        nationality: b.nationality,
        relationship: b.relationship,
      };
      if (b.id) {
        await tx.beneficialOwner.update({ where: { id: b.id }, data });
      } else {
        await tx.beneficialOwner.create({ data });
      }
    }

    const [directors, uboRecords, beneficialOwners] = await Promise.all([
      tx.companyDirector.findMany({ where: { companyKycId: companyKyc.id } }),
      tx.uboRecord.findMany({ where: { companyKycId: companyKyc.id } }),
      tx.beneficialOwner.findMany({ where: { kycProfileId: profile.id } }),
    ]);

    return { companyKyc, directors, uboRecords, beneficialOwners };
  });
}

// B8
export async function upsertSourceOfFunds(userId: string, input: SourceOfFundsInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  assertEditable(profile.status);

  return prisma.$transaction(async (tx) => {
    const sourceOfFunds = await tx.sourceOfFunds.upsert({
      where: { kycProfileId: profile.id },
      update: {
        primarySource: input.primarySource,
        sourceOfWealth: input.sourceOfWealth,
        annualIncome: input.annualIncome,
        currency: input.currency,
        explanation: input.explanation,
      },
      create: {
        kycProfileId: profile.id,
        primarySource: input.primarySource,
        sourceOfWealth: input.sourceOfWealth,
        annualIncome: input.annualIncome,
        currency: input.currency,
        explanation: input.explanation,
        createdAt: new Date(),
      },
    });

    await tx.kycProfile.update({
      where: { id: profile.id },
      data: { currentStep: advanceStep(profile.currentStep, "review"), updatedAt: new Date() },
    });

    return { sourceOfFunds };
  });
}

// B9 — post-spec revision: used to set status=submitted then immediately flip to
// under_review in the same operation. Reverted per updated product direction: B9 now stops at
// submitted and stays there — under_review is set separately, as a side effect of an admin
// actually opening the case (see getCase/C2 in kyc/adminService.ts). This makes under_review
// mean "an admin has started looking at this," not just "was submitted."
export async function submit(userId: string, input: SubmitInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);
  if (!EDITABLE_STATUSES.includes(profile.status)) throw alreadySubmitted();

  if (!input.declarationAccepted) {
    throw new BadRequestError("Declaration must be accepted to submit");
  }

  const missing = await getMissingRequirements(profile.id);
  if (missing.length > 0) {
    throw new ValidationError({ missing });
  }

  // "Has this case been submitted before?" — profile.submittedAt is the value from BEFORE
  // this call overwrites it below. submittedAt is set on every submit() and is never cleared
  // by anything else (not by a more_info_requested decision, not by B11 restart), so a
  // non-null value here reliably means at least one earlier submission happened — no separate
  // query needed to detect a resubmission.
  const eventType: KycEventType = profile.submittedAt ? "resubmitted" : "submitted";

  const now = new Date();
  const { notificationIds } = await prisma.$transaction(async (tx) => {
    // The status check above read the case before this transaction, so two submits at the same moment (a double tap) both pass it.
    // This update is the real gate: it only matches while the case is still editable, so exactly one of them gets through and the
    // other changes nothing - no second event, no second notification.
    const claimed = await tx.kycProfile.updateMany({
      where: { id: profile.id, status: { in: [...EDITABLE_STATUSES] } },
      data: {
        declarationAccepted: true,
        declarationAcceptedAt: now,
        submittedAt: now,
        status: "submitted",
        updatedAt: now,
      },
    });
    if (claimed.count !== 1) throw alreadySubmitted();
    await tx.investorProfile.update({
      where: { id: investor.id },
      data: { kycStatus: "submitted", updatedAt: now },
    });
    // Same transaction as the status/submittedAt change above — an event can never exist
    // without its transition, or vice versa.
    await tx.kycEvent.create({
      data: { kycProfileId: profile.id, type: eventType, createdAt: now },
    });

    // Investor confirmation — one shared "submitted" template covers both a first submission
    // and a resubmission (the task's 4 investor events don't distinguish the two, and the
    // investor already knows which one they just did).
    const investorNotified = await notify(tx, {
      type: "kyc.submitted",
      userId,
      payload: { kycId: profile.id },
    });

    // Compliance — fires on EVERY successful submit, including a resubmission after
    // more_info_requested: eventType only decides the kyc_events row above, never whether
    // compliance gets told a case needs a fresh look.
    const complianceUserIds = await getComplianceRecipientUserIds(tx);
    const complianceNotified = await notifyMany(tx, {
      type: "kyc.case_awaiting_review",
      userIds: complianceUserIds,
      payload: { kycId: profile.id },
    });

    return {
      notificationIds: [...investorNotified.notificationIds, ...complianceNotified.notificationIds],
    };
  });

  await enqueueDispatch(notificationIds);

  return { status: "submitted" };
}

// B11 — post-spec addition: lets an investor restart after a full rejection (C4
// decision=reject), rather than being permanently stuck once a case is rejected. Only allowed
// from status="rejected" — this isn't a general "re-open my case" escape hatch, and
// deliberately doesn't overlap with `assertEditable`'s draft/more_info_requested gate (a case
// already in one of those states doesn't need "restarting").
//
// All existing profile data (basic info, individual/company details, source of funds,
// documents) is kept intact — the investor almost always just needs to fix whatever caused
// the rejection, not redo everything from zero. `kyc_reviews` (the rejection decision itself)
// is never touched here — this is a fresh attempt, not an erasure of what happened; the
// rejection stays visible in the case's review history (investor-web's/admin-web's History
// tab) after this call.
export async function restart(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const profile = await getOrCreateKycProfile(investor.id);

  if (profile.status !== "rejected") {
    throw new ConflictError(`Cannot restart while KYC status is "${profile.status}" (only allowed after a rejection)`);
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const kycProfile = await tx.kycProfile.update({
      where: { id: profile.id },
      data: {
        status: "draft",
        declarationAccepted: false,
        declarationAcceptedAt: null,
        // currentStep -> "review", not "basic_info": since every field/child record/document
        // survives this reset intact, the investor should land on a full review screen where
        // they can jump straight to whatever needs fixing, not be routed back through a
        // multi-step wizard as if starting from a blank slate.
        currentStep: "review",
        updatedAt: now,
      },
    });
    await tx.investorProfile.update({
      where: { id: investor.id },
      data: { kycStatus: "draft", updatedAt: now },
    });
    // Same transaction as the status change above — an event can never exist without its
    // transition, or vice versa.
    await tx.kycEvent.create({
      data: { kycProfileId: profile.id, type: "restarted", createdAt: now },
    });
    return kycProfile;
  });

  return { kycProfile: toInvestorSafeProfile(updated) };
}
