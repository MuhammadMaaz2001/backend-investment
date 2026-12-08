import { z } from "zod";
import { actorEntity } from "../lib/actors";
import { optionalString } from "../lib/zod";
import { POOL_REASON_MAX } from "../config/constants";
import { withDisclaimerLengthLimits } from "../lib/richText";

// Pooled investments (pools/). Administrators group investments whose investors accepted the pooling disclaimer into a pool of one package;
// one approval activates the whole pool. The investor sees none of this: only a marker on their own investment (investments/schema.ts).

export const POOL_STATUSES = ["forming", "awaiting_approval", "active", "dissolved"] as const;
const poolStatusEnum = z.enum(POOL_STATUSES);

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount").refine((v) => parseFloat(v) > 0, "Must be greater than 0");
const reasonField = (what: string) => z.string().trim().min(1, `Say ${what}`).max(POOL_REASON_MAX);

// ---------- Requests ----------

export const poolIdParamsSchema = z.object({ id: z.string().uuid() });
export const poolMemberParamsSchema = z.object({ id: z.string().uuid(), investmentId: z.string().uuid() });

export const listPoolsQuerySchema = z.object({
  status: optionalString(z.enum([...POOL_STATUSES, "all"])).meta({ description: "Defaults to the pools still open: forming and awaiting approval." }),
  packageId: optionalString(z.string().uuid()),
  search: optionalString(z.string().trim().min(1).max(100)).meta({ description: "A pool reference (BXP-1001) or part of a member's investment reference." }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListPoolsQuery = z.infer<typeof listPoolsQuerySchema>;

export const createPoolSchema = z.strictObject({
  investmentIds: z
    .array(z.string().uuid())
    .min(2, "A pool needs at least 2 investments")
    .max(4, "A pool holds at most 4 investments")
    .refine((ids) => new Set(ids).size === ids.length, "Each investment can be named once")
    .meta({ description: "2 or 3 investments; 4 only when the caller is the super admin." }),
});
export type CreatePoolInput = z.infer<typeof createPoolSchema>;

export const addMemberSchema = z.strictObject({ investmentId: z.string().uuid() });
export type AddMemberInput = z.infer<typeof addMemberSchema>;

export const removeMemberSchema = z.strictObject({ reason: reasonField("why the investment is leaving the pool").meta({ description: "Kept in the pool's history." }) });
export type RemoveMemberInput = z.infer<typeof removeMemberSchema>;

export const replaceMemberSchema = z.strictObject({
  removeInvestmentId: z.string().uuid(),
  addInvestmentId: z.string().uuid(),
  reason: reasonField("why the investment is being replaced"),
});
export type ReplaceMemberInput = z.infer<typeof replaceMemberSchema>;

export const dissolvePoolSchema = z.strictObject({ reason: reasonField("why the pool is being dissolved") });
export type DissolvePoolInput = z.infer<typeof dissolvePoolSchema>;

export const savePoolingSettingsSchema = z
  .strictObject({
    minMemberAmount: moneyString.optional().meta({ description: "The smallest amount a pooled member may invest, in USD." }),
    waitingAlertAfterDays: z.number().int().min(1).max(365).optional().meta({ description: "Days a funded, unassigned pooled investment waits before payments admins are alerted." }),
    waitingAlertRepeatDays: z.number().int().min(1).max(365).optional().meta({ description: "Days between repeats of that alert." }),
  })
  .refine((v) => v.minMemberAmount !== undefined || v.waitingAlertAfterDays !== undefined || v.waitingAlertRepeatDays !== undefined, { message: "Provide at least one setting to change" });
export type SavePoolingSettingsInput = z.infer<typeof savePoolingSettingsSchema>;

export const saveDisclaimerSchema = z.strictObject({ html: withDisclaimerLengthLimits(z.string().min(1)).meta({ description: "Rich text. Sanitised when saved. Up to 50,000 characters of visible text; the HTML itself up to 200,000 characters." }) });
export type SaveDisclaimerInput = z.infer<typeof saveDisclaimerSchema>;

// ---------- Responses ----------

const packageSummary = z.object({ id: z.string().uuid(), name: z.string(), isDynamic: z.boolean(), tenureYears: z.number().int().nullable() });

export const poolRowEntity = z
  .object({
    id: z.string().uuid(),
    internalRef: z.string().meta({ description: "The Pool ID shown on the Investments screen, e.g. BXP-1001." }),
    status: poolStatusEnum.meta({ description: "forming = members can change; awaiting_approval = ready, one approval is pending; active = activated; dissolved = ended before activation." }),
    package: packageSummary,
    chosenTenureYears: z.number().int().nullable(),
    memberCount: z.number().int(),
    totalPrincipal: z.string(),
    requiredTotal: z.string().meta({ description: "The larger of $50,000 and the package's minimum." }),
    ready: z.boolean().meta({ description: "Whether nothing stops it being activated right now (see `blockers` on the detail)." }),
    createdBy: actorEntity,
    createdAt: z.string(),
    lastChangedBy: actorEntity,
    lastChangedAt: z.string().meta({ description: "When a person last added, removed or replaced a member." }),
  })
  .meta({ id: "PoolRow" });
export const listPoolsResponseSchema = z.object({ pools: z.array(poolRowEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });

export const poolMemberEntity = z
  .object({
    investmentId: z.string().uuid(),
    internalRef: z.string(),
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), rfid: z.string().nullable(), email: z.string() }),
    principal: z.string(),
    amountReceived: z.string().nullable(),
    shortfall: z.string().nullable().meta({ description: "principal minus received: positive = short." }),
    status: z.string(),
    statusLabel: z.string().nullable().meta({ description: 'Set to "Funded — waiting for pool" while the money is in and the pool is not ready; null otherwise.' }),
    payoutFrequency: z.string().nullable(),
    funding: z.enum(["waiting_for_payment", "funded", "short"]),
  })
  .meta({ id: "PoolMember" });

export const poolBlockerEntity = z
  .object({
    kind: z.enum(["too_few_members", "member_waiting_for_payment", "member_short", "total_too_low", "not_open"]),
    message: z.string(),
    investmentId: z.string().uuid().nullable(),
  })
  .meta({ id: "PoolBlocker" });

export const poolEventEntity = z
  .object({
    id: z.string().uuid(),
    type: z.enum(["created", "member_added", "member_removed", "ready", "approval_withdrawn", "reopened", "activated", "dissolved"]),
    investmentId: z.string().uuid().nullable(),
    investmentRef: z.string().nullable(),
    actor: actorEntity.nullable(),
    actorKind: z.enum(["investor", "admin", "system"]),
    reason: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "PoolEvent" });

export const poolDetailEntity = poolRowEntity
  .extend({
    members: z.array(poolMemberEntity),
    blockers: z.array(poolBlockerEntity).meta({ description: "Empty = ready. Each is a sentence for the administrator." }),
    maxMembers: z.number().int().meta({ description: "How many the CALLER may put in this pool: 3, or 4 for the super admin." }),
    canAddMember: z.boolean(),
    approval: z.object({ id: z.string().uuid(), status: z.string() }).nullable().meta({ description: "The latest activation approval request, if one was ever raised." }),
    activatedAt: z.string().nullable(),
    dissolvedAt: z.string().nullable(),
    dissolvedReason: z.string().nullable(),
    events: z.array(poolEventEntity).meta({ description: "Newest first." }),
  })
  .meta({ id: "PoolDetail" });
export const poolDetailResponseSchema = z.object({ pool: poolDetailEntity });

export const poolingSettingsResponseSchema = z.object({
  settings: z.object({
    disclaimerHtml: z.string().nullable().meta({ description: "HTML. Sanitise before rendering." }),
    disclaimerAuthored: z.boolean().meta({ description: "False until written: investors cannot pool until it is." }),
    version: z.number().int(),
    minMemberAmount: z.string(),
    waitingAlertAfterDays: z.number().int(),
    waitingAlertRepeatDays: z.number().int(),
    updatedAt: z.string().nullable(),
    updatedBy: actorEntity.nullable(),
  }),
});

export const investorPoolingDisclaimerResponseSchema = z.object({
  available: z.boolean().meta({ description: "False until an administrator has written the pooling disclaimer; do not offer pooling then." }),
  html: z.string().nullable().meta({ description: "HTML. Sanitise before rendering." }),
  version: z.number().int().meta({ description: "Send this back as `poolingDisclaimerVersion` with `poolingAccepted: true`; a stale one is refused." }),
  minMemberAmount: z.string().meta({ description: "The smallest amount that can be invested through a pool." }),
});
