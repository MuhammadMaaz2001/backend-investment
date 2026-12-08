import { rfidFilterSchema } from "../investors/rfidFormat";
import { z } from "zod";
import { maturityKindSchema } from "../maturity/kind";
import { InvestmentStatus, PayoutFrequency } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { agreementPartySnapshotEntity } from "./schema";
import { ADMIN_INVESTMENT_DOCUMENT_KINDS } from "./adminDocuments";
import { BRAND } from "../config/brand";

// ==========================================================
// Admin-facing investment reads — see CLAUDE.md's admin-investments entry. Read-only: nothing
// here writes anything (no controller/service function in this file ever calls .create/.update
// on an investment, a ledger row, or anything else — see also src/ledger/adminSchema.ts's own
// header comment on why the ledger read lives as its own route rather than nested here).
// ==========================================================

const investmentStatusEnum = z.enum(Object.values(InvestmentStatus) as [InvestmentStatus, ...InvestmentStatus[]]);
const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);

export const adminInvestmentIdParamSchema = z.object({ id: z.string().uuid() });

export const listInvestmentsAdminQuerySchema = z.object({
  status: optionalString(investmentStatusEnum),
  rfid: optionalString(rfidFilterSchema),
  // "true" = only investments where the investor has said money is on its way and it has not
  // arrived yet: pending_funding with a payment declaration, or funding_shortfall with a top-up
  // declaration. Shortfall top-ups first (the longest wait), then oldest declaration first. Any
  // other value is rejected.
  paymentDeclared: optionalString(z.literal("true")),
  // "true" = only activated investments whose overpaid excess is still set aside with no refund
  // raised for it — the ones an admin has to decide about. Any other value is rejected.
  overpaymentToRefund: optionalString(z.literal("true")),
  // Longest-waiting-since-signing first (oldest signedAt, nulls — never signed — last). Works
  // alongside any status filter, not just pending_funding — e.g. awaiting-funds screens that
  // still want the oldest case first regardless of exactly which status they're showing.
  sort: optionalString(z.literal("daysWaiting")),
  // Only investments in pending_funding whose agreement was signed MORE than this many days ago (the same
  // count `daysWaiting` shows). Narrows any status filter further, so a status other than pending_funding
  // matches nothing. The admin dashboard's "awaiting funds for over N days" item links here.
  waitingOverDays: optionalString(z.coerce.number().int().min(1).max(3650)),
  // "true" = only investments whose payout account is missing or not validated by Airwallex: no account
  // linked, or the linked one's validation status is not_validated or refused. Combine with status=active
  // for the dashboard's "active investments whose bank details are not validated".
  bankNotValidated: optionalString(z.literal("true")),
  // Pooled investments (pools/). "unassigned" = the investor accepted pooling and no pool has the investment yet, signed and not yet activated or closed
  // (the screen's Unassigned filter, and the admin dashboard's "waiting for a pool" count); "assigned" = in some pool.
  pool: optionalString(z.enum(["unassigned", "assigned"])),
  poolId: optionalString(z.string().uuid()),
  packageId: optionalString(z.string().uuid()),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListInvestmentsAdminQueryInput = z.infer<typeof listInvestmentsAdminQuerySchema>;

// ---------- Response shapes ----------

const investorSummaryEntity = z.object({
  id: z.string().uuid(),
  fullName: z.string(),
  rfid: z.string().nullable().meta({ description: "The investor's RFID (BX-RFID-xxxxxx), generated at their first activation; null until then." }),
  email: z.string(),
});

const packageSummaryEntity = z.object({
  id: z.string().uuid(),
  name: z.string(),
  isDynamic: z.boolean(),
  tenureYears: z.number().int().nullable(),
});

// List row — item 1: "the investor, the package, the committed principal, the amount received
// where it exists, the status, and when it was committed." Deliberately lighter than the detail
// entity below (no allocations/esign/dates-once-active) — a list screen's own row doesn't need
// them, and computing the esign/allocation joins for every row on a paginated list would be
// unnecessary work the detail read (one row) doesn't mind doing.
export const adminInvestmentListItemEntity = z.object({
  id: z.string().uuid(),
  investor: investorSummaryEntity,
  package: packageSummaryEntity,
  principal: z.string(),
  amountReceived: z.string().nullable(),
  currency: z.string(),
  status: investmentStatusEnum,
  maturityKind: maturityKindSchema.nullable(),
  internalRef: z.string(),
  // When the investor said they had sent their payment — a statement, not proof. Only meaningful
  // for chasing while status is pending_funding; kept afterwards as history.
  paymentSentAt: z.string().nullable(),
  // Investor's "I've sent the difference" on a funding_shortfall investment.
  topUpSentAt: z.string().nullable(),
  createdAt: z.string(),
  // The signed agreement's completion date (the e-sign envelope's completedDate) — null until
  // signing finishes. Not the same as createdAt (committed) or paymentSentAt (declared sent).
  signedAt: z.string().nullable(),
  // Whole days since signedAt, as of now — null whenever signedAt is null (nothing to count
  // from yet). Computed, not stored, so it's always current as of the read.
  daysWaiting: z.number().int().nullable(),
  poolingAccepted: z.boolean().meta({ description: "The investor accepted the pooling disclaimer (the investment is under the package minimum)." }),
  pool: z.object({ id: z.string().uuid(), internalRef: z.string().meta({ description: "The Pool ID column, e.g. BXP-1001." }) }).nullable(),
  statusLabel: z.string().nullable().meta({ description: 'For a pooled investment whose money is in and whose pool is not activated: "Funded — waiting for pool". Show it in place of the status; null otherwise.' }),
});

export const listInvestmentsAdminResponseSchema = z.object({
  investments: z.array(adminInvestmentListItemEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

const investmentAllocationEntity = z.object({
  categoryId: z.string().uuid(),
  categoryName: z.string(),
  weight: z.string(),
});

const esignRecipientEntity = z.object({
  id: z.string().uuid(),
  role: z.string().nullable(),
  userId: z.string().uuid().nullable(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  status: z.string(),
  signedDate: z.string().nullable(),
});

const esignEnvelopeEntity = z.object({
  id: z.string().uuid(),
  status: z.string(),
  completedDate: z.string().nullable(),
  documentHash: z.string().nullable(),
  template: z
    .object({ id: z.string().uuid(), name: z.string(), displayName: z.string().nullable(), version: z.number().int() })
    .meta({ description: "The agreement template version this envelope is pinned to (not printed on the signing certificate)." }),
  countersignature: z
    .object({
      uploadedAt: z.string().meta({ description: "When the countersigned copy now on record was uploaded (a replacement upload moves it)." }),
      uploadedBy: actorEntity.nullable().meta({ description: "The admin who uploaded it: show the name, or the email when the name is null." }),
    })
    .nullable()
    .meta({
      description:
        "Whether a countersigned copy of the agreement is on record, without opening it (reading this is not audited). Null when none is recorded, and always null for a viewer who cannot open the copy (only admin and super_admin can). Open it with GET /admin/esign/investments/{investmentId}/countersignature.",
    }),
  createdAt: z.string(),
  recipients: z.array(esignRecipientEntity),
});

// Detail — item 2: everything the list has, plus the terms, the agreement and its signing
// record, the funding reference, the dates once active, and the allocation snapshot. Deliberately
// includes disclaimerAcceptedText here (unlike the investor-facing investmentEntity, which omits
// it — see investments/schema.ts) since an admin reviewing a case needs to be able to see exactly
// what was accepted without a separate call; admin is a trusted internal actor the same way C2's
// admin KYC case detail is more permissive than the investor's own B1 read.
export const adminInvestmentDetailEntity = z.object({
  id: z.string().uuid(),
  investor: investorSummaryEntity,
  package: packageSummaryEntity,
  agentId: z.string().uuid().nullable(),
  principal: z.string(),
  amountReceived: z.string().nullable(),
  shortfall: z.string().nullable(),
  fundingShortfall: z
    .object({
      remainingGap: z.string().meta({ description: "Committed principal minus the amount received so far, in USD to two decimal places." }),
      absorbLimit: z.string().meta({ description: `The largest gap ${BRAND.company} covers automatically, in USD to two decimal places.` }),
      minimumTopUpToProceed: z.string().meta({ description: "The smallest further payment after which the gap is within the limit and the investment can move on: the remaining gap minus the limit, never below zero." }),
    })
    .nullable()
    .meta({ description: "Present only while the investment is waiting on a top-up (status funding_shortfall); null for every other status." }),
  currency: z.string(),
  payoutFrequency: payoutFrequencyEnum.nullable(),
  chosenTenureYears: z.number().int().nullable(),
  internalRef: z.string(),
  status: investmentStatusEnum,
  statusLabel: z.string().nullable().meta({ description: 'For a pooled investment whose money is in and whose pool is not activated: "Funded — waiting for pool". Show it in place of the status; null otherwise.' }),
  poolingAccepted: z.boolean(),
  poolingAcceptedAt: z.string().nullable(),
  poolingAcceptedText: z.string().nullable().meta({ description: "The pooling disclaimer exactly as the investor accepted it. HTML: sanitise before rendering." }),
  pool: z.object({ id: z.string().uuid(), internalRef: z.string(), status: z.enum(["forming", "awaiting_approval", "active", "dissolved"]), memberCount: z.number().int() }).nullable(),
  maturityKind: maturityKindSchema.nullable(),
  paymentSentAt: z.string().nullable(),
  topUpSentAt: z.string().nullable(),
  professionalDeclarationAccepted: z.boolean(),
  professionalDeclarationAcceptedAt: z.string().nullable(),
  disclaimerAcceptedText: z.string().nullable(),
  disclaimerAcceptedAt: z.string().nullable(),
  // Exactly what the signed agreement printed about the parties — identity, next of kin, bank
  // account — frozen at signing; null until then. This is the record for a dispute, never the
  // investor's current profile, which may have moved on since. Personal data: this response is
  // readable by every payments admin role, so treat it like the rest of an investor's file.
  agreementPartySnapshot: agreementPartySnapshotEntity.nullable(),
  startDate: z.string().nullable(),
  maturityDate: z.string().nullable().meta({ description: "When the investment ends: the signed date, or the exit date once an early exit has taken effect." }),
  originalMaturityDate: z.string().nullable().meta({ description: "Read only. The maturity date printed on the signed agreement, kept when an early exit moved `maturityDate` to the exit date. Null for an investment whose date never moved." }),
  lockInEnd: z.string().nullable(),
  createdAt: z.string(),
  refund: z
    .object({ id: z.string().uuid(), status: z.string(), sourceType: z.string() })
    .nullable()
    .meta({ description: "The refund in force for this investment's funded payment (anything but rejected, cancelled or returned), if any. Detail: GET /admin/refunds/{id}. Not the refund of an overpayment's excess — that is `overpayment.refund`." }),
  pendingManualPayment: z
    .object({
      requestId: z.string().uuid().meta({ description: "The approval request waiting for a second administrator (GET /admin/approvals/{id})." }),
      amount: z.string(),
      receivedOn: z.string().meta({ description: "The day the money was received, YYYY-MM-DD." }),
      raisedBy: actorEntity.nullable(),
    })
    .nullable()
    .meta({ description: "A payment recorded as received outside the bank network (POST /admin/investments/{id}/manual-payment) that is waiting for confirmation, or null. While it is set, do not offer to record another: the request is refused (409 MANUAL_PAYMENT_PENDING)." }),
  overpayment: z
    .object({
      excess: z.string().meta({ description: "The amount received above the committed principal, set aside when the investment was activated. The investment itself is unchanged by what happens to it." }),
      state: z.enum(["held", "refund_in_progress", "refunded"]).meta({
        description:
          "held: still set aside, no refund raised — raise one with POST /admin/refunds { sourceType: \"overpayment\", sourceId: <this investment's id> } (GET /admin/refunds/preview says if it can be). refund_in_progress: a refund exists that the bank has not accepted (waiting for approval, being sent, or failed). refunded: the bank has accepted the refund, so the excess is no longer held; `refund.status` says whether it has arrived (sent) or been confirmed (completed).",
      }),
      refund: z.object({ id: z.string().uuid(), status: z.string(), sourceType: z.string() }).nullable().meta({ description: "The refund in force for the excess (anything but rejected, cancelled or returned). Detail: GET /admin/refunds/{id}." }),
    })
    .nullable()
    .meta({ description: "Null when the investment was never overpaid (or is not activated yet, which is when the excess is set aside)." }),
  allocations: z.array(investmentAllocationEntity),
  // The single agreement envelope for this investment, if signing has started — esign_envelopes
  // has at most one PENDING and at most one COMPLETED row per investment (a DB-level partial
  // unique index, see EsignEnvelope's own schema comment), so "the" envelope is well-defined:
  // the completed one if signing finished, otherwise the pending one, otherwise null (signing
  // never started — still status=draft).
  esignEnvelope: esignEnvelopeEntity.nullable(),
});

export const adminInvestmentDetailResponseSchema = z.object({ investment: adminInvestmentDetailEntity });

export const signedAgreementDownloadResponseSchema = z.object({
  url: z.string().meta({ description: "Pre-signed S3 GET url for the signed agreement PDF, short-lived (about five minutes)." }),
  envelopeId: z.string().uuid(),
  documentHash: z.string().nullable().meta({ description: "SHA-256 of the exact PDF that was signed - compare it with a hash of the downloaded file." }),
  signedAt: z.string().nullable(),
});

// The documents written for one investment (investments/adminDocuments.ts): the same files the investor downloads.
export const adminInvestmentDocumentKindEnum = z.enum(ADMIN_INVESTMENT_DOCUMENT_KINDS);

export const adminInvestmentDocumentParamSchema = z.object({ id: z.string().uuid(), documentId: z.string().uuid() });

export const adminInvestmentDocumentEntity = z.object({
  id: z.string().uuid(),
  kind: adminInvestmentDocumentKindEnum,
  title: z.string(),
  generatedAt: z.string(),
  periodStart: z.string().nullable().meta({ description: "The first day the document covers (an investment confirmation: the start date; a withdrawal confirmation: the day paid; a signing certificate: the day signed)." }),
  periodEnd: z.string().nullable(),
  periodNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement: its quarter within the investment year (1 to 4, counted from the start date); an annual statement: its investment year (1, 2 ...). The numbers the PDF prints. Null for every other kind." }),
  yearNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement: the investment year it falls in. Null for every other kind, an annual statement included." }),
  contentHash: z.string().meta({ description: "SHA-256 of the stored file, to check a downloaded copy against." }),
  visibleToInvestor: z.boolean().meta({ description: "False only for a withdrawal confirmation whose payment the bank returned: its investor no longer sees it." }),
  returnedByBank: z.boolean(),
});

export const adminInvestmentDocumentsResponseSchema = z.object({ documents: z.array(adminInvestmentDocumentEntity) });

export const adminInvestmentDocumentDownloadResponseSchema = z.object({
  url: z.string().meta({ description: "A link to the PDF that works for about a minute: ask again rather than storing it." }),
  filename: z.string(),
  expiresInSeconds: z.number().int(),
  kind: adminInvestmentDocumentKindEnum,
  contentHash: z.string(),
});
