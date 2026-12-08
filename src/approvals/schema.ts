import { z } from "zod";
import { ApprovalEntityType, ApprovalStatus, ApprovalDecisionType } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { rfidFilterSchema } from "../investors/rfidFormat";
import { BRAND } from "../config/brand";

const approvalEntityTypeEnum = z.enum(Object.values(ApprovalEntityType) as [ApprovalEntityType, ...ApprovalEntityType[]]);
const approvalStatusEnum = z.enum(Object.values(ApprovalStatus) as [ApprovalStatus, ...ApprovalStatus[]]);
const approvalDecisionTypeEnum = z.enum(Object.values(ApprovalDecisionType) as [ApprovalDecisionType, ...ApprovalDecisionType[]]);

// Same shape as investments/packages' own copies — kept local rather than shared, per this
// codebase's convention of not coupling unrelated modules for one primitive.
const moneyDecimalString = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount")
  .refine((v) => parseFloat(v) > 0, "Must be greater than 0");

export const approvalRequestIdParamSchema = z.object({ id: z.string().uuid() });

export const listApprovalsQuerySchema = z.object({
  entityType: optionalString(approvalEntityTypeEnum),
  rfid: optionalString(rfidFilterSchema),
});
export type ListApprovalsQueryInput = z.infer<typeof listApprovalsQuerySchema>;

// Item 5 — decided approvals history. status is restricted to the two DECIDED terminal values
// (approved/rejected) — "pending" isn't history yet, and there is no other ApprovalStatus value
// today (see the ApprovalStatus enum) — paginated the same way every other admin list in this
// codebase is.
const decidedApprovalStatusEnum = z.enum(["approved", "rejected", "withdrawn"]);
export const listDecidedApprovalsQuerySchema = z.object({
  entityType: optionalString(approvalEntityTypeEnum),
  status: optionalString(decidedApprovalStatusEnum),
  rfid: optionalString(rfidFilterSchema),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListDecidedApprovalsQueryInput = z.infer<typeof listDecidedApprovalsQuerySchema>;

// "Raised by me" — the caller's own pending requests plus the ones decided in the last recentDays.
export const listMyApprovalsQuerySchema = z.object({
  entityType: optionalString(approvalEntityTypeEnum),
  recentDays: z.coerce.number().int().min(1).max(365).default(30),
});
export type ListMyApprovalsQueryInput = z.infer<typeof listMyApprovalsQuerySchema>;

export const withdrawApprovalRequestSchema = z.object({
  reason: z.string().trim().min(1).max(2000).optional(),
}).default({});
export type WithdrawApprovalRequestInput = z.infer<typeof withdrawApprovalRequestSchema>;

export const raiseApprovalRequestSchema = z.object({
  entityType: approvalEntityTypeEnum,
  action: z.string().min(1).max(100),
  entityId: z.string().uuid(),
  payload: z.unknown().optional(),
  requestedAmount: optionalString(moneyDecimalString),
  remarks: z.string().min(1).max(2000).optional(),
});
export type RaiseApprovalRequestInput = z.infer<typeof raiseApprovalRequestSchema>;

export const approveApprovalRequestSchema = z.object({
  remarks: z.string().min(1).max(2000).optional(),
});
export type ApproveApprovalRequestInput = z.infer<typeof approveApprovalRequestSchema>;

// Rejecting always needs a stated reason — enforced again in the service (the authoritative
// check), but rejecting here too gives a clean 422 instead of the service's 400.
export const rejectApprovalRequestSchema = z.object({
  remarks: z.string().min(1, "A reason is required to reject an approval request").max(2000),
});
export type RejectApprovalRequestInput = z.infer<typeof rejectApprovalRequestSchema>;

// Who a request is about — see approvals/registry.ts's ApprovalSubject. Every field is null
// where the request genuinely has no investor (e.g. an unidentified deposit's refund), not
// where data is merely missing.
export const approvalSubjectEntity = z.object({
  investorId: z.string().uuid().nullable(),
  investorName: z.string().nullable(),
  investorEmail: z.string().nullable(),
  investorRfid: z.string().nullable().meta({ description: "The investor's RFID (BX-RFID-xxxxxx); null until their first investment is activated, and for a request that names no investor." }),
  investmentId: z.string().uuid().nullable(),
  internalRef: z.string().nullable(),
  packageName: z.string().nullable(),
  accountLast4: z.string().nullable().meta({ description: "Only for a request about a receiving bank account: the last four characters of its number. Never the whole number." }),
  accountDetailsChangedAt: z.string().nullable().meta({ description: "Only for a request that sends money to an investor's own bank account: when its details last changed, as they were when it was raised. Null when it was not recorded, and for every other request." }),
  accountDetailsNote: z.string().nullable().meta({ description: "A plain sentence for the approver about that change (\"changed 3 days ago\", and whether it changed again after the request was raised). Show as-is." }),
  accountChangedAfterRaised: z.boolean().nullable().meta({ description: "True when the investor changed their bank details after this request was raised; the request still goes to the details it was raised with." }),
  amount: z.string().nullable(),
  currency: z.string().nullable(),
});

// Every admin named on an approval is `{id, name, email}` (lib/actors.ts): the maker, the checker,
// each decision's decider, whoever withdrew it. The system actor is name "System".
export const approvalMakerEntity = actorEntity;

// Response shapes
export const approvalRequestEntity = z
  .object({
    id: z.string().uuid(),
    entityType: approvalEntityTypeEnum,
    entityId: z.string().uuid(),
    action: z.string(),
    maker: approvalMakerEntity.nullable(),
    checker: actorEntity.nullable(),
    status: approvalStatusEnum,
    directBySuperAdmin: z.boolean().meta({
      description: "True when the super admin raised and executed this in one step, with no second person: maker and checker are then the same person and status is approved.",
    }),
    withdrawal: z
      .object({ by: actorEntity.nullable(), reason: z.string().nullable(), at: z.string().nullable() })
      .nullable()
      .meta({ description: "Set when status is withdrawn (the maker took it back, or the system cancelled one that had become moot). A withdrawn request is never shown as rejected." }),
    threshold: z.string().nullable(),
    remarks: z.string().nullable(),
    payload: z.unknown().nullable(),
    requestedAmount: z.string().nullable(),
    subject: approvalSubjectEntity,
    viewerCanDecide: z.boolean(),
    viewerCannotDecideReason: z.string().nullable(),
    viewerCanWithdraw: z.boolean().meta({ description: "True for the maker of a pending request whose action can be withdrawn." }),
    movesMoney: z.boolean().meta({ description: "True when approving this request moves money (activation, payouts, refunds, withdrawals...); false for e.g. a statement batch or a High-risk KYC approval." }),
    viewerNeedsStepUp: z.boolean().meta({
      description: "True when YOUR approval of this request must carry X-Step-Up-Code: you are the super admin, you can decide it, and it moves money (or is held to the same protection: confirming a High-risk KYC approval). Ask for the authenticator code only when this is true; otherwise approve without the header.",
    }),
    requiredApprovals: z.number().int(),
    approverRoles: z.array(z.string()),
    createdAt: z.string(),
    decidedAt: z.string().nullable(),
    executedAt: z.string().nullable(),
    registered: z.boolean(),
    contentRedacted: z.boolean(),
  })
  .meta({
    description:
      `contentRedacted is true when the caller's roles could not read what this request is about through the owning module's own endpoints: payload, remarks, requestedAmount and subject are then null (subject's fields all null), as are each decision's remarks and the detail's description. Who can read a request's contents is derived from its action's raiser and approver roles, plus super_admin. For an investment:activate request, description.fundingGap is {difference, kind: short|exact|over, absorbed} - what was received minus the agreed amount (negative when short, formatted to cents), computed by the same rule activation applies, null until a deposit is recorded; absorbed is true when a short deposit is within the limit ${BRAND.company} covers as bank charges. registered is false if the action this request names is no longer registered by the running app (e.g. after a deploy that dropped it) — such a request can still be viewed but can no longer be decided on. viewerCanDecide/viewerCannotDecideReason are computed from the exact same rules the decide endpoint enforces (not gated by contentRedacted — they reflect role eligibility, which is already visible via approverRoles).`,
  });

export const approvalDecisionEntity = z.object({
  id: z.string().uuid(),
  decidedBy: actorEntity,
  decision: approvalDecisionTypeEnum,
  remarks: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.string(),
});

export const approvalRequestResponseSchema = z.object({ approvalRequest: approvalRequestEntity });

export const approvalRequestDetailResponseSchema = z.object({
  approvalRequest: approvalRequestEntity,
  description: z
    .record(z.string(), z.unknown())
    .nullable()
    .meta({
      description:
        "What this request is about, shaped by its action. For statement_batch:publish: {reference, kind (monthly|periodic|follow_up|correction), series (monthly|periodic), month, week, periodStart, periodEnd, followsReference, counts {generated, failed, excluded}, failed[], excluded[], corrections[]}. A monthly-series batch has month (YYYY-MM) and week null; a periodic-series batch has week (the Monday, YYYY-MM-DD) and month null; periodStart/periodEnd are the batch's first and last day either way. A follow-up or correction batch carries its source's period: for a periodic correction, the week the corrected statements were first issued in, not a week they cover. Each row of failed/excluded/corrections is {investorName, investorRfid, internalRef, statementKind, periodStart, periodEnd, periodNumber, yearNumber} plus error, reason, or newVersion and reason: in a periodic batch periodStart/periodEnd are that statement's own window and periodNumber/yearNumber its quarter and investment year (an annual one: periodNumber is the year, yearNumber null); all null in a monthly batch. For esign_template:publish: {template {id, name, title, version, status}, label (e.g. \"Draft version 9\"), discarded, kind (first|new_version|rollback), replaces {id, version, displayName} or null, pageCount, fieldCount, packages [{id, name}] (whose investors sign this agreement), uploadedBy, now}; while it waits, now = {contentUnchanged, blockers} worked out again at read time: approving refuses with 409 when the version changed since it was raised (TEMPLATE_CHANGED) or blockers is not empty (TEMPLATE_NOT_READY); null once decided. A draft discarded after its request was withdrawn or rejected: discarded true, label \"Draft version 9 (discarded)\", template.status, pageCount, fieldCount and uploadedBy null, packages empty. For package_performance:publish: {package {id, name}, year, from, to, partial, label, performanceStatus, averageAnnualReturnPct (one decimal), investorCount, minInvestors, creditedTotal, capitalDays, rangeMinPct, rangeMaxPct, madeBy, raisedAt, now}; while it waits, now = {averageAnnualReturnPct, inputsUnchanged, blockers} is the year worked out again at read time: approving refuses with 409 when inputsUnchanged is false (PERFORMANCE_INPUTS_CHANGED) or blockers is not empty (PERFORMANCE_NOT_READY); null once decided.",
    }),
  decisions: z.array(approvalDecisionEntity),
});

export const listApprovalsResponseSchema = z.object({
  approvalRequests: z.array(approvalRequestEntity),
});

export const listMyApprovalsResponseSchema = z.object({
  approvalRequests: z.array(approvalRequestEntity.extend({ decisions: z.array(approvalDecisionEntity) })),
});

// Item 5 — decided history. Same approvalRequestEntity plus its full decision trail, so a caller
// doesn't need a second round trip per request to see who decided, when, and why.
export const decidedApprovalEntity = approvalRequestEntity.extend({
  decisions: z.array(approvalDecisionEntity),
});

export const listDecidedApprovalsResponseSchema = z.object({
  approvalRequests: z.array(decidedApprovalEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

// Item 4 — describe an approval action TYPE (static registry metadata), not one specific
// request's payload (that's the existing per-request `description` on
// approvalRequestDetailResponseSchema, driven by an action's optional describe() callback).
export const approvalActionThresholdEntity = z.object({
  amount: z.string(),
  approverRoles: z.array(z.string()),
  requiredApprovals: z.number().int(),
});

export const approvalActionDescriptionEntity = z.object({
  entityType: approvalEntityTypeEnum,
  action: z.string(),
  summary: z.string().nullable(),
  raiserRoles: z.array(z.string()),
  approverRoles: z.array(z.string()),
  requiredApprovals: z.number().int(),
  canBeWithdrawn: z.boolean(),
  threshold: approvalActionThresholdEntity.nullable(),
});

export const listApprovalActionsResponseSchema = z.object({
  actions: z.array(approvalActionDescriptionEntity),
});
