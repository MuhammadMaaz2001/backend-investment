import { randomUUID } from "crypto";
import { applyPartyCorrections, resolveOwnInvestorProfile } from "../investors/service";
import { flagIdentityChangeInTx, screenedDetailsChanged } from "../kyc/rescreen";
import { COMPANY_FACT_LOCKED_REASON, COMPANY_LOCKED_FIELDS, EMAIL_LOCKED_REASON } from "../investors/partyFacts";
import { CorrectPartyDetailsInput } from "../investors/schema";
import { assertAgreementRequirementsMet, evaluateAgreementRequirements } from "../investors/agreementRequirements";
import { assertNoPendingBankChange, findLivePendingChange, submitBankAccountChange } from "../investors/bank/changes";
import { hasBankChange } from "../investors/bank/changeTypes";
import { maskedBankDetails, maskReference, pendingChangeView, storedDetailsOf } from "../investors/bank/account";
import { AgreementPartySnapshot, applyDraftUpdate, buildAgreementPartySnapshot } from "../investments/service";
import { PACKAGE_TERMS_INCOMPLETE_MESSAGE, resolveRoiRange, sameRange } from "../returns/terms";
import { investorEventActor, transitionInvestment } from "../investments/events";
import { newestInvestingAccountId } from "../investments/investingAccountLink";
import { getPackagePayoutOptions } from "../packages/service";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { assertKeyUnder, verifyUploadedObject } from "../uploads/verify";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { getObjectBytes, getPresignedGetUrl, getPresignedPutUrl, putObject } from "../lib/s3";
import { AppError, BadRequestError, ConflictError, NotFoundError, UnsupportedCharactersError, ValidationError } from "../errors/AppError";
import { INVESTOR_SIGNER_KEY, additionalSigners, signerKeyOf, signerLabelOf, signerRequired, signerView } from "../lib/esignSigners";
import { env } from "../config/env";
import { UnsupportedTextError } from "../lib/pdfFonts";
import { emailAddress } from "../lib/zod";
import { normalizePhoneNumber } from "../lib/phone";
import { NAME_NOT_LATIN, isLatinName } from "../lib/latinName";
import { formatOf } from "./palette";
import { ESIGN_SIGNATURE_MAX_SIZE_BYTES, PLATFORM_CURRENCY, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { agreementTemplateNameFor } from "./packageAgreement";
import { EsignField, EsignRecipient, EsignTemplateRole, IdentityDocumentType, PayoutFrequency, Prisma, SignatureType } from "../generated/prisma/client";
import { ESIGN_DATA_BINDINGS, buildMergeContext, resolveMergeValues } from "./merge";
import { esignFieldPositionSchema } from "./fieldPosition";
import { FieldRender, hashPdfBytes, stampFields } from "./pdf";
import { renderTypedSignatureSvg } from "./signatureImage";
import { enqueueSigningCertificate } from "../jobs/statements";
import {
  AMOUNT_LOCKED_REASON,
  CorrectAgreementTermsInput,
  FIXED_TENURE_LOCKED_REASON,
  PACKAGE_LOCKED_REASON,
  SignaturePresignInput,
  SignEnvelopeInput,
} from "./schema";

interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

const TYPED_SIGNATURE_LABEL = "Your typed signature";

function fieldLabel(field: { label: string | null; dataBinding: string | null }): string {
  return field.label ?? (field.dataBinding ? ESIGN_DATA_BINDINGS[field.dataBinding]?.label : undefined) ?? "A field on the agreement";
}

/**
 * The agreement is a legal document: a name printed with question marks in place of characters
 * we can't draw would be a signed record that misidentifies the party, and the signed PDF can
 * never be corrected afterward. So text that can't be printed is REFUSED, before anything is
 * signed, stored or hashed — never substituted. (Latin letters beyond Latin-1, like ş or ł, ARE
 * printable; this only fires for other scripts such as Arabic or Urdu — see lib/pdfFonts.ts and
 * CLAUDE.md.) The message is written for the investor; the field names are in details.
 */
async function stampOrRefuse(templateBytes: Buffer, renders: FieldRender[]): Promise<Uint8Array> {
  try {
    return await stampFields(templateBytes, renders);
  } catch (err) {
    if (!(err instanceof UnsupportedTextError)) throw err;
    const fields = [...new Set(err.items.map((i) => i.label ?? "A field on the agreement"))];
    const drawInstead = fields.includes(TYPED_SIGNATURE_LABEL) ? " You can draw your signature instead of typing it." : "";
    throw new UnsupportedCharactersError(
      `We can't prepare your agreement yet because some of your details use characters our agreement can't print (${fields.join(", ")}). Nothing has been signed and your details are unchanged.${drawInstead} Please contact us at ${env.SUPPORT_EMAIL} and we'll help you complete your agreement.`,
      { fields },
    );
  }
}

// Serialises everything that decides what an unsigned envelope's document says: signing and
// corrections to the party details both take this row lock (same idiom as approvals/service.ts).
async function lockEnvelope(tx: Prisma.TransactionClient, envelopeId: string) {
  await tx.$queryRaw`SELECT id FROM esign_envelopes WHERE id = ${envelopeId}::uuid FOR UPDATE`;
}

async function resolveOwnInvestmentDraft(investorId: string, investmentId: string) {
  const investment = await prisma.investment.findFirst({ where: { id: investmentId, investorId } });
  if (!investment) throw new NotFoundError("Investment");
  return investment;
}

// The live version of the agreement the investment's package uses (esign/packageAgreement.ts: the package's own template name, else the
// default). The envelope pins that version for good: a version published later reaches only new envelopes.
async function getActiveTemplateOrThrow(packageId: string) {
  const name = await agreementTemplateNameFor(prisma, packageId);
  const template = await prisma.esignTemplate.findFirst({ where: { name, status: "active" } });
  if (!template) throw new ConflictError("The agreement for this investment isn't ready yet, so it can't be signed. Please try again later or contact us.");
  return template;
}

async function loadEnvelopeFull(envelopeId: string, investorId: string) {
  const envelope = await prisma.esignEnvelope.findFirst({
    where: { id: envelopeId, investment: { investorId } },
    include: {
      investment: true,
      template: { include: { fields: true, roles: true } },
      recipients: true,
    },
  });
  if (!envelope) throw new NotFoundError("Envelope");
  return envelope;
}

// What the agreement still needs from the investor, read from the details it would print. Returned
// wherever the investor reaches or works on the document so they are told BEFORE they try to sign;
// signing itself refuses on the same check (signEnvelope).
async function requirementsFromSnapshot(snapshot: AgreementPartySnapshot) {
  return evaluateAgreementRequirements({
    partyType: snapshot.partyType,
    identityDocumentType: snapshot.identityDocumentType,
    identityDocumentNumber: snapshot.identityDocumentNumber,
    bankAccount: snapshot.bankDetails,
  });
}

function shapeFieldForInvestor(field: EsignField, roles: EsignTemplateRole[]) {
  const role = roles.find((r) => r.id === field.templateRoleId);
  return {
    id: field.id,
    type: field.type,
    fillMode: field.fillMode,
    label: field.label,
    dataBinding: field.dataBinding,
    page: field.page,
    position: esignFieldPositionSchema.parse(field.position),
    required: field.required,
    options: field.options,
    format: formatOf(field),
    templateRoleKey: role?.roleKey ?? null,
    signerKey: role ? signerKeyOf(role) : null,
  };
}

/** The signers besides the investor, as the investor app asks about them (lib/esignSigners.ts). */
function signersForInvestor(roles: EsignTemplateRole[]) {
  return additionalSigners(roles).map(signerView);
}

// ==========================================================
// 6.4 item 1/start — get-or-create the caller's PENDING envelope for one of their own draft
// investments, idempotently (same "resume" idiom as investments/service.ts's commit()).
// ==========================================================
export async function startOrResumeEnvelope(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await resolveOwnInvestmentDraft(investor.id, investmentId);

  if (investment.status !== "draft") {
    throw new ConflictError(`Cannot start signing — investment status is "${investment.status}", not "draft"`);
  }

  const existing = await prisma.esignEnvelope.findFirst({
    where: { investmentId, status: "pending" },
    include: { template: { include: { fields: true, roles: true } } },
  });
  // Not a gate: opening the document is allowed with details missing, because the document screen
  // is where they can be corrected in place. The investor is told what's missing here instead.
  const requirements = await requirementsFromSnapshot(await buildAgreementPartySnapshot(investor.id));

  if (existing) {
    return {
      envelope: existing,
      fields: existing.template.fields.map((f) => shapeFieldForInvestor(f, existing.template.roles)),
      signers: signersForInvestor(existing.template.roles),
      requirements,
    };
  }

  const template = await getActiveTemplateOrThrow(investment.packageId);
  const roles = await prisma.esignTemplateRole.findMany({ where: { templateId: template.id } });
  const fields = await prisma.esignField.findMany({ where: { templateId: template.id } });
  const investorRole = roles.find((r) => r.roleKey === "investor");

  const envelope = await prisma.esignEnvelope.create({
    data: {
      templateId: template.id,
      investmentId,
      status: "pending",
      createdAt: new Date(),
      recipients: {
        create: {
          role: "investor",
          userId: investor.userId,
          email: investor.user.email,
          status: "pending",
          signingOrder: investorRole?.signingOrder ?? 1,
        },
      },
    },
  });

  return { envelope, fields: fields.map((f) => shapeFieldForInvestor(f, roles)), signers: signersForInvestor(roles), requirements };
}

// ==========================================================
// Preview — the REAL filled document (auto fields only), generated the exact same way the
// final signed PDF will be (stampFields), never a separate "summary" rendering path. A
// required auto field with no data yet renders as a bracketed placeholder rather than blocking
// preview — see CLAUDE.md for why blocking only happens at actual signing.
// ==========================================================
export async function renderPreview(userId: string, envelopeId: string): Promise<Buffer> {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadEnvelopeFull(envelopeId, investor.id);
  if (!envelope.investmentId) throw new NotFoundError("Envelope");

  const ctx = await buildMergeContext(investor.id, envelope.investmentId);
  const values = resolveMergeValues(ctx);

  const renders: FieldRender[] = [];
  for (const field of envelope.template.fields) {
    if (field.fillMode !== "auto") continue;
    const raw = field.dataBinding ? values[field.dataBinding] : null;
    const text = raw ?? (field.required ? "[Not yet provided]" : "");
    if (!text) continue;
    renders.push({ kind: "text", page: field.page, position: esignFieldPositionSchema.parse(field.position), text, label: fieldLabel(field) });
  }

  const templateBytes = await getObjectBytes(envelope.template.baseFileUrl);
  const finalBytes = await stampOrRefuse(templateBytes, renders);
  return Buffer.from(finalBytes);
}

export async function presignSignatureUpload(userId: string, envelopeId: string, input: SignaturePresignInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadEnvelopeFull(envelopeId, investor.id);
  if (envelope.status !== "pending") {
    throw new ConflictError(`Cannot upload a signature — envelope status is "${envelope.status}"`);
  }

  const objectKey = `esign/signatures/${envelopeId}/${randomUUID()}.png`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

// ==========================================================
// Sign — the core operation. See CLAUDE.md's e-sign entry for the full field-by-field
// validation/rendering/persistence design this implements.
// ==========================================================

/** The signer key of whoever fills a field (lib/esignSigners.ts); a field with no role is the investor's. */
function signerKeyForField(field: EsignField, roles: EsignTemplateRole[]): string {
  const role = field.templateRoleId ? roles.find((r) => r.id === field.templateRoleId) : undefined;
  return role ? signerKeyOf(role) : INVESTOR_SIGNER_KEY;
}

/** A field applies when its signer signs: the investor always, any other signer only when present. */
function fieldApplies(field: EsignField, roles: EsignTemplateRole[], present: Set<string>): boolean {
  const key = signerKeyForField(field, roles);
  return key === INVESTOR_SIGNER_KEY || present.has(key);
}

/**
 * Who signs besides the investor, from the request: `presentRoles` (the keys of every other signer signing now), or, from an app that
 * hasn't switched yet, `witnessPresent` (the witness only). Every required signer must be present (422 ROLE_REQUIRED); a key that isn't
 * one of this version's signers is refused (422 ROLE_UNKNOWN); both given must agree about the witness (422 PRESENT_ROLES_CONFLICT).
 */
function resolvePresentSigners(roles: EsignTemplateRole[], input: SignEnvelopeInput): Set<string> {
  const others = additionalSigners(roles);
  const keys = new Set(others.map(signerKeyOf));
  if (input.witnessPresent && !keys.has("witness")) throw new BadRequestError("This template has no witness role configured");
  let present: Set<string>;
  if (input.presentRoles !== undefined) {
    const unknown = input.presentRoles.filter((k) => !keys.has(k));
    if (unknown.length > 0) throw new AppError(422, "ROLE_UNKNOWN", "Some of the people named as signing aren't signers of this agreement.", { roles: unknown });
    present = new Set(input.presentRoles);
    if (input.witnessPresent !== undefined && keys.has("witness") && present.has("witness") !== input.witnessPresent) {
      throw new AppError(422, "PRESENT_ROLES_CONFLICT", "Whether the witness is signing was given two different ways. Please try again.");
    }
  } else {
    present = new Set(input.witnessPresent ? ["witness"] : []);
  }
  const missing = others.filter((r) => signerRequired(r) && !present.has(signerKeyOf(r)));
  if (missing.length > 0) {
    throw new AppError(422, "ROLE_REQUIRED", `This agreement must also be signed by the ${missing.map(signerLabelOf).join(", ")}, on this device, after you.`, { roles: missing.map(signerKeyOf) });
  }
  return present;
}

function validateSignerEnteredValue(field: EsignField, raw: string): string {
  const trimmed = raw.trim();
  const options = (field.options ?? null) as { choices?: string[]; maxLength?: number } | null;

  switch (field.type) {
    case "checkbox":
      if (trimmed !== "true" && trimmed !== "false") {
        throw new ValidationError({ fieldId: field.id, message: 'checkbox value must be "true" or "false"' });
      }
      return trimmed;
    case "dropdown":
    case "radio_group": {
      const choices = options?.choices ?? [];
      if (!choices.includes(trimmed)) {
        throw new ValidationError({ fieldId: field.id, message: `Must be one of: ${choices.join(", ")}` });
      }
      return trimmed;
    }
    case "date_signed":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        throw new ValidationError({ fieldId: field.id, message: "Must be YYYY-MM-DD" });
      }
      return trimmed;
    default: {
      // A typed box is checked by its format (esign/palette.ts): an email and a phone number by the registration rules, a name in Latin letters.
      const format = formatOf(field) ?? "text";
      if (format === "email") {
        const email = emailAddress.safeParse(trimmed);
        if (!email.success) throw new ValidationError({ fieldId: field.id, message: "Enter a valid email address, such as name@example.com." });
        return email.data;
      }
      if (format === "phone") {
        const phone = normalizePhoneNumber(trimmed);
        if (!phone) throw new ValidationError({ fieldId: field.id, message: "Enter the phone number with its country code, such as +971 50 123 4567." });
        return phone;
      }
      const maxLength = options?.maxLength ?? 2000;
      if (trimmed.length < 1) throw new ValidationError({ fieldId: field.id, message: "Required" });
      if (trimmed.length > maxLength) {
        throw new ValidationError({ fieldId: field.id, message: `Must be at most ${maxLength} characters` });
      }
      if (field.type === "full_name" && !isLatinName(trimmed)) {
        throw new ValidationError({ fieldId: field.id, message: "Enter the name in Latin letters (A-Z; accented letters such as é or ñ are fine)." }, NAME_NOT_LATIN);
      }
      return trimmed;
    }
  }
}

interface PlannedFieldValue {
  fieldId: string;
  /** The signer key of whoever filled it (lib/esignSigners.ts). */
  roleKey: string;
  value: string | null;
  signature: {
    method: "drawn" | "typed";
    imageBytes?: Buffer;
    typedText?: string;
    signatureType: SignatureType;
  } | null;
}

export async function signEnvelope(
  userId: string,
  envelopeId: string,
  input: SignEnvelopeInput,
  meta: RequestMeta,
) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadEnvelopeFull(envelopeId, investor.id);

  if (envelope.status !== "pending") {
    throw new ConflictError(`This envelope is already "${envelope.status}" — signing twice is not allowed`);
  }
  if (!envelope.investmentId || envelope.investment?.status !== "draft") {
    throw new ConflictError("This investment is no longer in a signable state");
  }
  // A bank-details change still waiting for its code would leave the agreement printing the old details.
  await assertNoPendingBankChange(investor.id);

  const { fields, roles } = envelope.template;
  const present = resolvePresentSigners(roles, input);

  const knownFieldIds = new Set(fields.map((f) => f.id));
  const unknownIds = input.values.filter((v) => !knownFieldIds.has(v.fieldId)).map((v) => v.fieldId);
  if (unknownIds.length > 0) {
    throw new BadRequestError(`Unknown fieldId(s): ${unknownIds.join(", ")}`);
  }
  const submittedByFieldId = new Map(input.values.map((v) => [v.fieldId, v]));

  const ctx = await buildMergeContext(investor.id, envelope.investmentId);
  // The agreement freezes the investment's ROI range, so a package without return terms cannot be signed.
  if (!ctx.roi) throw new ConflictError(PACKAGE_TERMS_INCOMPLETE_MESSAGE);
  const roi = ctx.roi;
  // Before anything else about the document: the details the agreement and the investor's payouts
  // depend on. Checked on the very snapshot that is about to be printed and frozen, so what is
  // signed and what was checked are the same values. Names each missing detail for the investor.
  assertAgreementRequirementsMet({
    partyType: ctx.partySnapshot.partyType,
    identityDocumentType: ctx.partySnapshot.identityDocumentType,
    identityDocumentNumber: ctx.partySnapshot.identityDocumentNumber,
    bankAccount: ctx.partySnapshot.bankDetails,
  });
  const mergeValues = resolveMergeValues(ctx);

  const missing: { fieldId: string; label: string }[] = [];
  const renders: FieldRender[] = [];
  const planned: PlannedFieldValue[] = [];

  for (const field of fields) {
    if (!fieldApplies(field, roles, present)) continue;
    const roleKey = signerKeyForField(field, roles);
    const position = esignFieldPositionSchema.parse(field.position);
    const submitted = submittedByFieldId.get(field.id);

    if (field.fillMode === "auto") {
      const value = field.dataBinding ? mergeValues[field.dataBinding] : null;
      if (value == null) {
        if (field.required) missing.push({ fieldId: field.id, label: field.label ?? field.dataBinding ?? field.id });
        continue;
      }
      renders.push({ kind: "text", page: field.page, position, text: value, label: fieldLabel(field) });
      planned.push({ fieldId: field.id, roleKey, value, signature: null });
    } else if (field.fillMode === "signer_entered") {
      if (!submitted || submitted.value === undefined) {
        if (field.required) missing.push({ fieldId: field.id, label: field.label ?? field.type });
        continue;
      }
      const normalized = validateSignerEnteredValue(field, submitted.value);
      if (field.type === "checkbox") {
        renders.push({ kind: "checkbox", page: field.page, position, checked: normalized === "true" });
      } else {
        renders.push({ kind: "text", page: field.page, position, text: normalized, label: fieldLabel(field) });
      }
      planned.push({ fieldId: field.id, roleKey, value: normalized, signature: null });
    } else {
      // fillMode === "signature" — type is signature or initials
      if (!submitted || submitted.signature === undefined) {
        if (field.required) missing.push({ fieldId: field.id, label: field.label ?? "Signature" });
        continue;
      }
      const sig = submitted.signature;
      const signatureType: SignatureType = field.type === "initials" ? SignatureType.initials : SignatureType.signature;

      if (sig.method === "drawn") {
        const expectedPrefix = `esign/signatures/${envelopeId}/`;
        try {
          assertKeyUnder(sig.objectKey, expectedPrefix);
        } catch {
          throw new BadRequestError("Invalid signature objectKey — upload it via this envelope's own presign endpoint first");
        }
        await verifyUploadedObject(sig.objectKey, { allowedMimeTypes: ["image/png"], maxBytes: ESIGN_SIGNATURE_MAX_SIZE_BYTES });
        const imageBytes = await getObjectBytes(sig.objectKey);
        renders.push({ kind: "signature", page: field.page, position, method: "drawn", imageBytes });
        planned.push({ fieldId: field.id, roleKey, value: null, signature: { method: "drawn", imageBytes, signatureType } });
      } else {
        renders.push({ kind: "signature", page: field.page, position, method: "typed", typedText: sig.text, label: TYPED_SIGNATURE_LABEL });
        planned.push({ fieldId: field.id, roleKey, value: null, signature: { method: "typed", typedText: sig.text, signatureType } });
      }
    }
  }

  if (missing.length > 0) {
    throw new ValidationError({ missing });
  }

  // Each other signer present, for their recipient row: the name and email they typed into their own boxes (the first name box and
  // the first email box of their role, as checked above). Whether a box is mandatory is its own `required` flag (the publish rules
  // make every signer's name and signature required), so the admin's configuration stays the one source of what is required.
  const typedValueOf = (roleId: string, match: (f: EsignField) => boolean) => {
    const field = fields.find((f) => f.templateRoleId === roleId && f.fillMode === "signer_entered" && match(f));
    return field ? (planned.find((p) => p.fieldId === field.id)?.value ?? null) : null;
  };
  const otherSigners = additionalSigners(roles)
    .filter((r) => present.has(signerKeyOf(r)))
    .map((r, i) => ({
      key: signerKeyOf(r),
      signingOrder: r.signingOrder ?? i + 2,
      displayName: typedValueOf(r.id, (f) => f.type === "full_name"),
      email: typedValueOf(r.id, (f) => formatOf(f) === "email"),
    }));

  const templateBytes = await getObjectBytes(envelope.template.baseFileUrl);
  const finalPdfBytes = Buffer.from(await stampOrRefuse(templateBytes, renders));
  const documentHash = hashPdfBytes(finalPdfBytes);
  const finalPdfKey = `esign/envelopes/${envelopeId}/signed.pdf`;
  await putObject(finalPdfKey, finalPdfBytes, "application/pdf");

  // Every S3 write happens BEFORE the DB transaction opens — external I/O has no place inside
  // a Prisma transaction (it would hold the transaction open for however long S3 takes, and a
  // failure partway through would leave the DB transaction in an awkward half-done state for
  // no reason). A drawn signature's PNG is already sitting at the objectKey the client PUT it
  // to (S3.presign flow), so it needs no re-upload — only a typed signature's generated SVG
  // preview is new content this step has to write.
  const signatureImageUrls = new Map<string, { imageUrl: string; typedText: string | null }>();
  for (const item of planned) {
    if (!item.signature) continue;
    if (item.signature.method === "drawn") {
      const matching = input.values.find((v) => v.fieldId === item.fieldId);
      const objectKey = matching?.signature && matching.signature.method === "drawn" ? matching.signature.objectKey : "";
      signatureImageUrls.set(item.fieldId, { imageUrl: objectKey, typedText: null });
    } else {
      const typedText = item.signature.typedText ?? "";
      const svg = renderTypedSignatureSvg(typedText);
      const imageUrl = `esign/signatures/${envelopeId}/typed-${item.fieldId}.svg`;
      await putObject(imageUrl, Buffer.from(svg, "utf-8"), "image/svg+xml");
      signatureImageUrls.set(item.fieldId, { imageUrl, typedText });
    }
  }

  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    // Lock the envelope first, so a correction to the investor's details (which takes the same
    // lock) can't slip in between the details being read into the document above and this write.
    // Whoever gets the lock first wins: a correction that lands first is caught by the comparison
    // below (nothing is signed, the investor reviews again); one that arrives after finds the
    // envelope completed and is refused. Either way the signed document and the record agree.
    await lockEnvelope(tx, envelopeId);
    const locked = await tx.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId }, select: { status: true } });
    if (locked.status !== "pending") {
      throw new ConflictError(`This envelope is already "${locked.status}" — signing twice is not allowed`);
    }
    const current = await buildAgreementPartySnapshot(investor.id, tx);
    if (JSON.stringify(current) !== JSON.stringify(ctx.partySnapshot)) {
      throw new ConflictError(
        "Your details changed while your agreement was being prepared, so nothing has been signed. Please review the agreement again and then sign.",
      );
    }
    // The commercial terms too: the investment can be edited from its own terms step while an
    // agreement is open, and the document was merged before this lock was taken.
    const terms = await tx.investment.findUniqueOrThrow({
      where: { id: envelope.investmentId! },
      select: { principal: true, payoutFrequency: true, chosenTenureYears: true },
    });
    const merged = ctx.investment;
    if (
      !terms.principal.equals(merged.principal) ||
      terms.payoutFrequency !== merged.payoutFrequency ||
      terms.chosenTenureYears !== merged.chosenTenureYears
    ) {
      throw new ConflictError(
        "The terms of your investment changed while your agreement was being prepared, so nothing has been signed. Please review the agreement again and then sign.",
      );
    }
    // The ROI range printed on the document is the one frozen onto the investment: compared here, under the
    // lock, with what the package gives it now, so the printed and the stored range can never differ.
    const roiNow = ctx.investment.roiMinAnnual !== null && ctx.investment.roiMaxAnnual !== null
      ? { min: ctx.investment.roiMinAnnual, max: ctx.investment.roiMaxAnnual }
      : await resolveRoiRange(tx, ctx.pkg, terms.chosenTenureYears);
    if (!sameRange(roi, roiNow)) {
      throw new ConflictError(
        "The return terms of this package changed while your agreement was being prepared, so nothing has been signed. Please review the agreement again and then sign.",
      );
    }

    let investorRecipient: EsignRecipient | undefined = envelope.recipients.find((r) => r.role === "investor");
    investorRecipient = investorRecipient
      ? await tx.esignRecipient.update({
          where: { id: investorRecipient.id },
          data: {
            status: "signed",
            signedDate: now,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            documentHash,
            displayName: ctx.investor.fullName,
          },
        })
      : await tx.esignRecipient.create({
          data: {
            envelopeId,
            role: "investor",
            userId: investor.userId,
            email: ctx.userEmail,
            status: "signed",
            signedDate: now,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            documentHash,
            displayName: ctx.investor.fullName,
          },
        });

    // One recipient per other signer present: no account and never emailed (they sign here, in person), on the same device and session.
    const otherRecipients: EsignRecipient[] = [];
    for (const signer of otherSigners) {
      otherRecipients.push(
        await tx.esignRecipient.create({
          data: {
            envelopeId,
            role: signer.key,
            userId: null,
            email: signer.email,
            status: "signed",
            signedDate: now,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            documentHash,
            displayName: signer.displayName,
            signingOrder: signer.signingOrder,
          },
        }),
      );
    }

    const recipientIdFor = (key: string) => (key === INVESTOR_SIGNER_KEY ? investorRecipient!.id : otherRecipients.find((r) => r.role === key)!.id);

    for (const item of planned) {
      if (item.signature) {
        const precomputed = signatureImageUrls.get(item.fieldId)!;

        const signatureRow = await tx.userSignature.create({
          data: {
            userId: item.roleKey === "investor" ? investor.userId : null,
            type: item.signature.signatureType,
            imageUrl: precomputed.imageUrl,
            method: item.signature.method,
            typedText: precomputed.typedText,
            isDefault: item.roleKey === "investor",
            createdAt: now,
          },
        });

        await tx.esignFieldValue.create({
          data: {
            envelopeId,
            fieldId: item.fieldId,
            recipientId: recipientIdFor(item.roleKey),
            value: null,
            signatureId: signatureRow.id,
          },
        });
      } else {
        await tx.esignFieldValue.create({
          data: {
            envelopeId,
            fieldId: item.fieldId,
            recipientId: recipientIdFor(item.roleKey),
            value: item.value,
            signatureId: null,
          },
        });
      }
    }

    const updatedEnvelope = await tx.esignEnvelope.update({
      where: { id: envelopeId },
      data: { status: "completed", finalPdfUrl: finalPdfKey, documentHash, completedDate: now },
    });

    // The account link is set in the very update that freezes the agreement's copy of the bank
    // details, by the same "newest account" rule, so the two always name the same account. Signing
    // requires bank details, so an account exists by now even if the investor had none at commit.
    const signed = await transitionInvestment(tx, {
      investmentId: envelope.investmentId!,
      from: ["draft"],
      to: "docs_signed",
      type: "agreement_signed",
      actor: investorEventActor(investor.userId),
      data: {
        agreementPartySnapshot: ctx.partySnapshot as unknown as Prisma.InputJsonValue,
        investingAccountId: await newestInvestingAccountId(tx, investor.id),
        // Frozen from the merged context, the same figures the document was printed with.
        roiMinAnnual: roi.min,
        roiMaxAnnual: roi.max,
      },
      metadata: { envelopeId },
    });
    if (!signed.changed) throw new ConflictError("This investment is no longer in a signable state");

    await auditLog(tx, {
      actor: investor.userId,
      action: "esign_completed",
      entity: "investment",
      entityId: envelope.investmentId!,
      ip: meta.ip ?? undefined,
      details: { envelopeId, documentHash, witnessPresent: present.has("witness"), signers: otherSigners.map((s) => s.key) },
    });

    // Tell the investor the agreement is signed — written in this transaction (so it exists only
    // if the signing does) and dispatched below once it has committed. No details in the email.
    const notified = await notify(tx, {
      type: "investment.agreement_signed",
      userId: investor.userId,
      payload: { investmentId: envelope.investmentId! },
    });

    // A reinvestment waits for an admin to fund and activate it from the matured principal: tell the payments admins it is signed.
    const notificationIds = [...notified.notificationIds];
    if (signed.investment.reinvestedFromInvestmentId) {
      notificationIds.push(
        ...(await notifyMany(tx, { type: "maturity.reinvestment_ready_to_fund", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { investmentId: envelope.investmentId! } })).notificationIds,
      );
    }

    const recipients = [investorRecipient!, ...otherRecipients];
    return { envelope: updatedEnvelope, recipients, notificationIds };
  });

  await enqueueDispatch(result.notificationIds);
  // The signing certificate is written by a background job once the signing has committed (never inside it); the sweep is its backstop.
  await enqueueSigningCertificate(envelopeId);
  return { envelope: result.envelope, recipients: result.recipients };
}

export async function getDownloadUrl(userId: string, envelopeId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await prisma.esignEnvelope.findFirst({ where: { id: envelopeId, investment: { investorId: investor.id } } });
  if (!envelope) throw new NotFoundError("Envelope");
  if (envelope.status !== "completed" || !envelope.finalPdfUrl) {
    throw new ConflictError("This envelope has not been signed yet");
  }
  const url = await getPresignedGetUrl(envelope.finalPdfUrl, S3_PRESIGN_EXPIRY_SECONDS);
  return { url };
}

// ==========================================================
// Correcting the party details on the agreement while signing (CLAUDE.md's agreement-corrections
// entry). The investor may fix their name, contact, nationality, identity number, address, tax id,
// next of kin and bank account right up to signing — the last moment they see them before they are
// frozen. The correction is written to their own record (never to the KYC records), and the
// document re-merges from that record, so the agreement and the record are one value, not two.
// Only party details: the commercial terms are corrected through their own endpoint (below) and
// anything derived (package, reference) is not correctable at all, so one value can't be changed
// from two places.
// ==========================================================

function shapePartyDetails(envelopeId: string, editable: boolean, snapshot: AgreementPartySnapshot, requirements: Awaited<ReturnType<typeof requirementsFromSnapshot>>, pendingBankChange: ReturnType<typeof pendingChangeView> | null) {
  const business = snapshot.partyType === "business";
  return {
    envelopeId,
    editable,
    partyType: snapshot.partyType,
    fullName: snapshot.fullName,
    email: snapshot.email,
    phone: snapshot.phone,
    nationality: snapshot.nationalityOrJurisdiction,
    address: snapshot.address,
    taxId: snapshot.taxId,
    identityDocumentType: business ? null : (snapshot.identityDocumentType as IdentityDocumentType | null),
    identityDocumentNumber: snapshot.primaryIdentityNumber,
    nextOfKin: snapshot.nextOfKin,
    // The investor's own account, masked: the number and IBAN show only their last four characters.
    bankAccount: snapshot.bankDetails
      ? {
          legalName: snapshot.bankDetails.legalName,
          firstName: snapshot.bankDetails.firstName ?? null,
          lastName: snapshot.bankDetails.lastName ?? null,
          currency: PLATFORM_CURRENCY,
          address: snapshot.bankDetails.address ?? null,
          details: maskedBankDetails(storedDetailsOf({ bankDetails: snapshot.bankDetails.details })),
        }
      : null,
    pendingBankChange,
    requirements,
    readOnlyFields: [
      { field: "email", reason: EMAIL_LOCKED_REASON },
      ...(business ? COMPANY_LOCKED_FIELDS.map((field) => ({ field, reason: COMPANY_FACT_LOCKED_REASON })) : []),
    ],
  };
}

async function loadOwnEnvelopeForCorrection(investorId: string, envelopeId: string) {
  const envelope = await prisma.esignEnvelope.findFirst({
    where: { id: envelopeId, investment: { investorId } },
    include: { investment: true },
  });
  if (!envelope || !envelope.investmentId || !envelope.investment) throw new NotFoundError("Envelope");
  return { ...envelope, investmentId: envelope.investmentId, investment: envelope.investment };
}

function isOpenForCorrections(envelope: { status: string; investment: { status: string } }): boolean {
  return envelope.status === "pending" && envelope.investment.status === "draft";
}

export async function getPartyDetails(userId: string, envelopeId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadOwnEnvelopeForCorrection(investor.id, envelopeId);
  const snapshot = await buildAgreementPartySnapshot(investor.id);
  const pending = await findLivePendingChange(investor.id);
  return {
    partyDetails: shapePartyDetails(envelopeId, isOpenForCorrections(envelope), snapshot, await requirementsFromSnapshot(snapshot), pending ? pendingChangeView(pending) : null),
  };
}

// What the agreement would now print, field by field, before vs after a correction. Compared on
// the resolved values (not the raw columns) so "changed" always means "the document changed".
function diffPartyDetails(before: AgreementPartySnapshot, after: AgreementPartySnapshot) {
  const pick = (s: AgreementPartySnapshot): Record<string, unknown> => ({
    fullName: s.fullName,
    phone: s.phone,
    nationality: s.nationalityOrJurisdiction,
    address: s.address,
    taxId: s.taxId,
    identityDocumentType: s.identityDocumentType,
    identityDocumentNumber: s.identityDocumentNumber,
    nextOfKin: s.nextOfKin,
  });
  const b = pick(before);
  const a = pick(after);
  return Object.keys(a)
    .filter((field) => JSON.stringify(b[field]) !== JSON.stringify(a[field]))
    .map((field) => ({ field, from: b[field], to: a[field] }));
}

// The audit log is permanent, so a whole identity or tax number must never be written into it: those two fields keep only their last four
// characters in the before/after (enough to tell two values apart, never enough to use). Every other field is recorded as it was.
const AUDIT_MASKED_FIELDS = new Set(["identityDocumentNumber", "taxId"]);
function auditSafeChanges(changes: ReturnType<typeof diffPartyDetails>) {
  const mask = (value: unknown) => (typeof value === "string" ? maskReference(value) : value);
  return changes.map((c) => (AUDIT_MASKED_FIELDS.has(c.field) ? { field: c.field, from: mask(c.from), to: mask(c.to) } : c));
}

export async function correctPartyDetails(
  userId: string,
  envelopeId: string,
  input: CorrectPartyDetailsInput,
  meta: RequestMeta,
) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadOwnEnvelopeForCorrection(investor.id, envelopeId);

  // The bank-account parts never apply here: they become a change the investor confirms with an
  // emailed code. Everything else applies at once, as before.
  const { accountHolder, accountAddress, bankDetails, ...corrections } = input;
  const bank = { accountHolder, accountAddress, bankDetails };

  const { after, changes, notificationIds } = await prisma.$transaction(async (tx) => {
    // Same lock signing takes — see lockEnvelope. The status is re-read under it: the agreement
    // may have been signed since the read above.
    await lockEnvelope(tx, envelopeId);
    const locked = await tx.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId }, include: { investment: true } });
    if (!isOpenForCorrections({ status: locked.status, investment: locked.investment! })) {
      throw new ConflictError(
        locked.status === "completed"
          ? "This agreement has already been signed, so its details can no longer be changed."
          : "This agreement is no longer open for changes.",
      );
    }

    const before = await buildAgreementPartySnapshot(investor.id, tx);
    await applyPartyCorrections(tx, investor.id, corrections as CorrectPartyDetailsInput);
    const afterSnapshot = await buildAgreementPartySnapshot(investor.id, tx);
    const diff = diffPartyDetails(before, afterSnapshot);
    let notificationIds: string[] = [];

    if (diff.length > 0) {
      // These values were verified during KYC. The case's status is recorded so a reviewer can
      // tell whether a change touched an approved case; the KYC records themselves are untouched,
      // so what was verified can always be compared with what it was corrected to.
      const kyc = await tx.kycProfile.findUnique({ where: { investorId: investor.id }, select: { status: true } });
      await auditLog(tx, {
        actor: investor.userId,
        action: "agreement_details_corrected",
        entity: "investment",
        entityId: envelope.investmentId,
        ip: meta.ip ?? undefined,
        details: { envelopeId, kycStatus: kyc?.status ?? null, changes: auditSafeChanges(diff) },
      });
      // A detail the investor was screened on (name, identity document, nationality, tax ID) flags them for re-screening: compliance is told,
      // signing goes on, and the investor is told nothing (kyc/rescreen.ts).
      notificationIds = await flagIdentityChangeInTx(tx, {
        investorId: investor.id,
        fields: screenedDetailsChanged(before, afterSnapshot),
        actorUserId: investor.userId,
        ip: meta.ip,
        investmentId: envelope.investmentId,
        envelopeId,
      });
    }
    return { after: afterSnapshot, changes: diff, notificationIds };
  });
  await enqueueDispatch(notificationIds);

  const bankAccountChange = hasBankChange(bank) ? await submitBankAccountChange({ investorId: investor.id, ip: meta.ip }, bank) : null;
  const pending = await findLivePendingChange(investor.id);
  // Details saved for the first time apply at once, so the document's view of the party must include them.
  const shown = bankAccountChange?.status === "applied" ? await buildAgreementPartySnapshot(investor.id) : after;

  return {
    partyDetails: shapePartyDetails(envelopeId, true, shown, await requirementsFromSnapshot(shown), pending ? pendingChangeView(pending) : null),
    changed: changes.map((c) => c.field),
    bankAccountChange,
  };
}

// ==========================================================
// Correcting the commercial terms on the agreement while signing. The investor may change the
// payout frequency and — on a package where they choose it — the lock-in period, right up to
// signing. It goes through investments/service.ts's applyDraftUpdate, the same code the terms step
// uses, so the rules are the same in both places (the frequency must be one the package offers; a
// tenure is required for a dynamic package and refused for a fixed one); the document re-merges
// from the investment. The AMOUNT is view-only here: the funding reference and payment
// instructions are built from it, so changing it belongs in the terms step, before signing.
// Same lock, same "only while unsigned", same ownership scoping and audit as the party details.
// ==========================================================

const TENURE_RANGE = { min: 1, max: 5 } as const;

async function shapeTerms(
  envelopeId: string,
  editable: boolean,
  investment: { principal: { toString(): string }; currency: string; payoutFrequency: PayoutFrequency | null; chosenTenureYears: number | null; packageId: string },
  db: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const pkg = await db.package.findUniqueOrThrow({ where: { id: investment.packageId } });
  const payoutOptions = await getPackagePayoutOptions(pkg.id);
  return {
    envelopeId,
    editable,
    packageName: pkg.name,
    amount: { value: investment.principal.toString(), currency: investment.currency },
    payoutFrequency: investment.payoutFrequency,
    payoutOptions,
    tenureEditable: pkg.isDynamic,
    chosenTenureYears: investment.chosenTenureYears,
    fixedTenureYears: pkg.isDynamic ? null : pkg.tenureYears,
    tenureRange: TENURE_RANGE,
    readOnlyFields: [
      { field: "amount", reason: AMOUNT_LOCKED_REASON },
      { field: "packageName", reason: PACKAGE_LOCKED_REASON },
      ...(pkg.isDynamic ? [] : [{ field: "tenure", reason: FIXED_TENURE_LOCKED_REASON }]),
    ],
  };
}

export async function getAgreementTerms(userId: string, envelopeId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadOwnEnvelopeForCorrection(investor.id, envelopeId);
  return { terms: await shapeTerms(envelopeId, isOpenForCorrections(envelope), envelope.investment) };
}

export async function correctAgreementTerms(
  userId: string,
  envelopeId: string,
  input: CorrectAgreementTermsInput,
  meta: RequestMeta,
) {
  const investor = await resolveOwnInvestorProfile(userId);
  const envelope = await loadOwnEnvelopeForCorrection(investor.id, envelopeId);

  const { terms, changes } = await prisma.$transaction(async (tx) => {
    await lockEnvelope(tx, envelopeId);
    const locked = await tx.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId }, include: { investment: true } });
    if (!isOpenForCorrections({ status: locked.status, investment: locked.investment! })) {
      throw new ConflictError(
        locked.status === "completed"
          ? "This agreement has already been signed, so its terms can no longer be changed."
          : "This agreement is no longer open for changes.",
      );
    }

    const before = locked.investment!;
    const updated = await applyDraftUpdate(tx, before, input);
    const diff = (["payoutFrequency", "chosenTenureYears"] as const)
      .filter((field) => before[field] !== updated[field])
      .map((field) => ({ field, from: before[field], to: updated[field] }));

    if (diff.length > 0) {
      await auditLog(tx, {
        actor: investor.userId,
        action: "agreement_terms_corrected",
        entity: "investment",
        entityId: envelope.investmentId,
        ip: meta.ip ?? undefined,
        details: { envelopeId, changes: diff },
      });
    }
    return { terms: await shapeTerms(envelopeId, true, updated, tx), changes: diff };
  });

  return { terms, changed: changes.map((c) => c.field) };
}
