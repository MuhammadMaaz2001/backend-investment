import { prisma } from "../lib/prisma";
import { BadRequestError, EmailNotVerifiedError, NotFoundError } from "../errors/AppError";
import { Prisma } from "../generated/prisma/client";
import { CorrectPartyDetailsInput, UpdateAgreementProfileInput } from "./schema";
import { COMPANY_FACT_LOCKED_REASON, COMPANY_LOCKED_FIELDS } from "./partyFacts";
import { evaluateAgreementRequirements } from "./agreementRequirements";
import { bankAccountView, bankDetailsForRead, maskReference, pendingChangeView } from "./bank/account";
import { findLivePendingChange, submitBankAccountChange } from "./bank/changes";
import { hasBankChange, type BankChangeInput } from "./bank/changeTypes";
import { auditLog } from "../lib/auditLog";
import { enqueueDispatch } from "../notifications/service";
import { flagIdentityChangeInTx, isScreenedDetailChange } from "../kyc/rescreen";

export { bankDetailsForRead };

/**
 * Resolves the caller's own investor_profiles row from req.user.sub — never from a
 * body/URL id (anti-IDOR, see CLAUDE.md security rule #1). Every /kyc/* and
 * /kyc/documents/* handler goes through this.
 */
export async function resolveOwnInvestorProfile(userId: string) {
  const investorProfile = await prisma.investorProfile.findUnique({
    where: { userId },
    include: { user: true },
  });
  if (!investorProfile) throw new NotFoundError("Investor profile");
  if (!investorProfile.user.emailVerified) {
    throw new EmailNotVerifiedError();
  }
  return investorProfile;
}

// ==========================================================
// Invest-flow data (Slice 3, 6.2) — "current", mutable, carry-forward investor fields the
// signed agreement needs: identity document number, next of kin, bank account for
// distributions. See CLAUDE.md's invest-flow-data entry for the full design writeup.
//
// These are deliberately NOT ownership-parameterized by an id from the request — every
// function here takes only the caller's own investorId (resolved from the access token via
// resolveOwnInvestorProfile), the same anti-IDOR discipline as kyc/service.ts.
// ==========================================================

async function getInvestingAccount(investorId: string, db: Prisma.TransactionClient = prisma) {
  // Only one investing account is ever created per investor today (a single KYC type per
  // investor — see CLAUDE.md) — orderBy/take guards against ever surfacing more than one if
  // that assumption changes later, rather than an arbitrary findFirst.
  return db.investingAccount.findFirst({
    where: { investorId },
    orderBy: { createdAt: "desc" },
  });
}

export async function getAgreementProfile(investorId: string) {
  const investor = await prisma.investorProfile.findUniqueOrThrow({
    where: { id: investorId },
    include: { kycProfile: { select: { kycType: true } } },
  });
  const investingAccount = await getInvestingAccount(investorId);
  const pending = await findLivePendingChange(investorId);

  return {
    requirements: evaluateAgreementRequirements({
      partyType: investor.kycProfile?.kycType === "business" ? "business" : "individual",
      identityDocumentType: investor.identityDocumentType,
      identityDocumentNumber: investor.identityDocumentNumber,
      bankAccount: investingAccount
        ? {
            legalName: investingAccount.legalName,
            details: bankDetailsForRead(investingAccount.bankDetails),
            firstName: investingAccount.firstName,
            lastName: investingAccount.lastName,
            address: {
              street: investingAccount.addressStreet,
              city: investingAccount.addressCity,
              state: investingAccount.addressState,
              postcode: investingAccount.addressPostcode,
              country: investingAccount.addressCountry,
            },
          }
        : null,
    }),
    agreementProfile: {
      identityDocumentType: investor.identityDocumentType,
      // Shown as its last four characters only. The whole number stays on the record, on the agreement the investor signs, and
      // in the signing step where they can correct it.
      identityDocumentNumber: maskReference(investor.identityDocumentNumber),
      nextOfKin: investor.nextOfKinName
        ? {
            name: investor.nextOfKinName,
            relationship: investor.nextOfKinRelationship,
            phone: investor.nextOfKinPhone,
            email: investor.nextOfKinEmail,
            address: investor.nextOfKinAddress,
          }
        : null,
      investingAccount: investingAccount ? bankAccountView(investingAccount) : null,
    },
    pendingBankChange: pending ? pendingChangeView(pending) : null,
    bankAccountChange: null,
  };
}

/**
 * Applies an agreement-profile update inside the caller's transaction. Shared by
 * PATCH /investors/me/agreement-profile and the corrections made while signing
 * (correctPartyDetails below), so the two can never apply the same field differently.
 */
export async function applyAgreementProfileUpdate(
  tx: Prisma.TransactionClient,
  investorId: string,
  input: Omit<UpdateAgreementProfileInput, "legalName" | keyof BankChangeInput>,
  extraProfileData: Prisma.InvestorProfileUpdateInput = {},
) {
  const profileData: Prisma.InvestorProfileUpdateInput = { ...extraProfileData, updatedAt: new Date() };

  if (input.identityDocumentType !== undefined) {
    profileData.identityDocumentType = input.identityDocumentType;
  }
  if (input.identityDocumentNumber !== undefined) {
    profileData.identityDocumentNumber = input.identityDocumentNumber;
  }
  if (input.nextOfKin !== undefined) {
    profileData.nextOfKinName = input.nextOfKin?.name ?? null;
    profileData.nextOfKinRelationship = input.nextOfKin?.relationship ?? null;
    profileData.nextOfKinPhone = input.nextOfKin?.phone ?? null;
    profileData.nextOfKinEmail = input.nextOfKin?.email ?? null;
    profileData.nextOfKinAddress = input.nextOfKin?.address ?? null;
  }
  await tx.investorProfile.update({ where: { id: investorId }, data: profileData });
}

export async function updateAgreementProfile(investorId: string, input: UpdateAgreementProfileInput, meta: { ip?: string | null } = {}) {
  const { accountHolder, accountAddress, bankDetails, legalName: _refused, ...rest } = input;
  const notificationIds = await prisma.$transaction(async (tx) => {
    const before = await tx.investorProfile.findUniqueOrThrow({ where: { id: investorId } });
    await applyAgreementProfileUpdate(tx, investorId, rest);
    const after = await tx.investorProfile.findUniqueOrThrow({ where: { id: investorId } });
    // The identity document is a detail the investor was screened on: a change to a stored one is audited (the number as its last four
    // characters only) and flags the investor for re-screening (kyc/rescreen.ts); giving one for the first time is neither. Nothing about it
    // is shown to the investor.
    const fields = [
      ...(isScreenedDetailChange(before.identityDocumentType, after.identityDocumentType) ? ["identityDocumentType"] : []),
      ...(isScreenedDetailChange(before.identityDocumentNumber, after.identityDocumentNumber) ? ["identityDocumentNumber"] : []),
    ];
    if (fields.length === 0) return [];
    await auditLog(tx, {
      actor: before.userId,
      action: "investor_identity_details_changed",
      entity: "investor_profile",
      entityId: investorId,
      details: {
        fields,
        identityDocumentTypeBefore: before.identityDocumentType,
        identityDocumentTypeAfter: after.identityDocumentType,
        identityDocumentNumberBefore: maskReference(before.identityDocumentNumber),
        identityDocumentNumberAfter: maskReference(after.identityDocumentNumber),
      },
      ip: meta.ip ?? undefined,
    });
    return flagIdentityChangeInTx(tx, { investorId, fields, actorUserId: before.userId, ip: meta.ip });
  });
  await enqueueDispatch(notificationIds);

  // Everything above applied at once. The bank account never does: it becomes a change the investor
  // confirms with an emailed code (investors/bank/changes.ts).
  const bank: BankChangeInput = { accountHolder, accountAddress, bankDetails };
  const outcome = hasBankChange(bank) ? await submitBankAccountChange({ investorId, ip: meta.ip }, bank) : null;
  return { ...(await getAgreementProfile(investorId)), bankAccountChange: outcome };
}

// ==========================================================
// Corrections made while signing the agreement (CLAUDE.md's agreement-corrections entry).
// The investor's own record is updated — one value, so the document and the record can't
// disagree — and the caller (esign/service.ts) re-reads it into the document. What may be
// corrected depends on who is signing:
//   - an individual: name, phone, nationality, address, tax id, identity document, next of kin,
//     bank account for distributions;
//   - a company's signatory: name, phone, next of kin, bank account. The company's own registered
//     details (jurisdiction, registration number, address, tax id) are KYB facts and are refused
//     here, in plain words, rather than silently ignored.
// Nothing here ever touches the KYC records: they stay as compliance approved them.
// ==========================================================

/** Applies the corrections inside the caller's transaction. Writes to the investor's own record only. */
export async function applyPartyCorrections(
  tx: Prisma.TransactionClient,
  investorId: string,
  input: CorrectPartyDetailsInput,
) {
  const kyc = await tx.kycProfile.findUnique({ where: { investorId }, select: { kycType: true } });
  const isBusiness = kyc?.kycType === "business";

  if (isBusiness) {
    const refused = COMPANY_LOCKED_FIELDS.filter((f) => input[f] !== undefined);
    if (refused.length > 0) {
      throw new BadRequestError(COMPANY_FACT_LOCKED_REASON, { fields: refused });
    }
  }

  const { fullName, phone, nationality, address, taxId, legalName: _refused, accountHolder: _h, accountAddress: _a, bankDetails: _b, ...profileInput } = input;
  await applyAgreementProfileUpdate(tx, investorId, profileInput, {
    ...(fullName !== undefined && { fullName }),
    ...(phone !== undefined && { phone }),
    ...(nationality !== undefined && { nationality }),
    ...(address !== undefined && { address }),
    ...(taxId !== undefined && { taxId }),
  });
}
