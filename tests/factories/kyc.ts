import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import {
  KycDecision,
  KycDocCategory,
  KycDocOwnerType,
  KycDocumentType,
  KycEventType,
  ScreeningResultValue,
  ScreeningSubjectType,
  ScreeningType,
} from "../../src/generated/prisma/client";

export async function ensureKycProfile(investorId: string, overrides: Record<string, unknown> = {}) {
  const existing = await prisma.kycProfile.findUnique({ where: { investorId } });
  if (existing) {
    if (Object.keys(overrides).length === 0) return existing;
    return prisma.kycProfile.update({ where: { id: existing.id }, data: overrides });
  }
  return prisma.kycProfile.create({
    data: { investorId, status: "draft", currentStep: "basic_info", updatedAt: new Date(), ...overrides },
  });
}

interface CreateKycDocumentOptions {
  ownerType?: KycDocOwnerType;
  ownerId?: string;
  documentType?: KycDocumentType;
  category?: KycDocCategory;
  fileUrl?: string;
  notes?: string;
}

export async function createKycDocument(investorId: string, overrides: CreateKycDocumentOptions = {}) {
  const profile = await ensureKycProfile(investorId);
  return prisma.kycDocument.create({
    data: {
      kycProfileId: profile.id,
      ownerType: overrides.ownerType ?? KycDocOwnerType.applicant,
      ownerId: overrides.ownerId ?? investorId,
      documentType: overrides.documentType ?? KycDocumentType.passport,
      category: overrides.category ?? KycDocCategory.identity,
      fileUrl: overrides.fileUrl ?? `kyc/${investorId}/applicant/identity/${randomUUID()}-test-doc.jpg`,
      status: "pending",
      uploadedAt: new Date(),
      notes: overrides.notes,
    },
  });
}

interface CreateKycReviewOptions {
  reviewer?: string;
  decision?: KycDecision;
  notes?: string;
  // kyc_reviews is append-only: everything a review carries is given when it is written.
  highRiskJustification?: string;
}

export async function createKycReview(kycProfileId: string, overrides: CreateKycReviewOptions = {}) {
  return prisma.kycReview.create({
    data: {
      kycProfileId,
      reviewer: overrides.reviewer ?? randomUUID(),
      decision: overrides.decision ?? KycDecision.approve,
      notes: overrides.notes ?? "Looks good",
      highRiskJustification: overrides.highRiskJustification ?? null,
      createdAt: new Date(),
    },
  });
}

export async function createKycEvent(kycProfileId: string, type: KycEventType = "submitted") {
  return prisma.kycEvent.create({ data: { kycProfileId, type, createdAt: new Date() } });
}

// Business-branch fixtures for the screening safety net (section 1/3) — a minimal
// business KYC profile with a company, one director, and one UBO, ready for screening tests
// without driving the full B3/B4b wizard.
export async function createBusinessKycWithCompany(
  investorId: string,
  overrides: { actingOnBehalf?: boolean; status?: string } = {},
) {
  const profile = await ensureKycProfile(investorId, {
    kycType: "business",
    actingOnBehalf: overrides.actingOnBehalf ?? false,
    ...(overrides.status ? { status: overrides.status } : {}),
  });
  const companyKyc = await prisma.companyKyc.create({
    data: { kycProfileId: profile.id, companyName: "Test Co Ltd" },
  });
  return { profile, companyKyc };
}

export async function createDirector(companyKycId: string, fullName = "Test Director") {
  return prisma.companyDirector.create({ data: { companyKycId, fullName } });
}

export async function createUboRecord(companyKycId: string, fullName = "Test UBO") {
  return prisma.uboRecord.create({ data: { companyKycId, fullName, ownershipPercentage: "30" } });
}

export async function createBeneficialOwner(kycProfileId: string, fullName = "Test Beneficial Owner") {
  return prisma.beneficialOwner.create({ data: { kycProfileId, fullName } });
}

interface CreateScreeningResultOptions {
  subjectType?: ScreeningSubjectType;
  subjectId?: string | null;
  screeningType?: ScreeningType;
  result?: ScreeningResultValue;
  reviewedBy?: string;
  createdAt?: Date;
}

// A fully complete individual KYC case, ready for a real B9 submit() call — every
// COMPLETENESS_DOC_REQUIREMENTS entry for the individual branch satisfied (basic info fields,
// individualDetails, sourceOfFunds, and the 3 required documents), status left at "draft" so
// the caller drives submit() itself. Used by tests/notifications/* to exercise the real
// submit()/recordDecision() code paths rather than seeding a profile mid-flow.
export async function createSubmittableIndividualKyc(investorId: string) {
  const profile = await ensureKycProfile(investorId, {
    kycType: "individual",
    fullLegalName: "Test Investor",
    dateOfBirth: new Date("1990-01-01"),
    nationality: "US",
    countryOfResidence: "US",
    countryOfCitizenship: "US",
    expectedInvestmentAmount: "50000",
    currentStep: "review",
  });

  await prisma.kycIndividualDetails.upsert({
    where: { kycProfileId: profile.id },
    update: {},
    create: { kycProfileId: profile.id, residentialAddress: "123 Test St" },
  });

  await prisma.sourceOfFunds.upsert({
    where: { kycProfileId: profile.id },
    update: {},
    create: { kycProfileId: profile.id, primarySource: "salary", createdAt: new Date() },
  });

  await createKycDocument(investorId, { category: KycDocCategory.identity, documentType: KycDocumentType.passport });
  await createKycDocument(investorId, { category: KycDocCategory.address, documentType: KycDocumentType.proof_of_address });
  await createKycDocument(investorId, {
    category: KycDocCategory.source_of_funds,
    documentType: KycDocumentType.bank_statement,
  });

  return profile;
}

export async function createScreeningResult(kycProfileId: string, overrides: CreateScreeningResultOptions = {}) {
  return prisma.screeningResult.create({
    data: {
      kycProfileId,
      subjectType: overrides.subjectType ?? ScreeningSubjectType.applicant,
      subjectId: overrides.subjectId ?? null,
      screeningType: overrides.screeningType ?? ScreeningType.sanctions,
      provider: "manual",
      result: overrides.result ?? ScreeningResultValue.clear,
      reviewedBy: overrides.reviewedBy,
      reviewedAt: new Date(),
      createdAt: overrides.createdAt ?? new Date(),
    },
  });
}
