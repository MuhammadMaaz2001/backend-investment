import { z } from "zod";
import { ACCOUNT_CLOSURE_REASON_MAX } from "../config/constants";
import { actorEntity } from "../lib/actors";
import { optionalString } from "../lib/zod";

// Account closure (the app stores require an in-app way to ask). The investor asks; an admin or the super admin decides.
// Nothing is ever deleted: approval closes the account and keeps every record.

export const CLOSURE_STATUSES = ["pending", "approved", "rejected", "cancelled"] as const;

// ---------- Investor ----------

export const requestClosureSchema = z.strictObject({
  reason: optionalString(z.string().trim().min(1).max(ACCOUNT_CLOSURE_REASON_MAX)).meta({ description: "Why, in the investor's own words. Optional." }),
});
export type RequestClosureInput = z.infer<typeof requestClosureSchema>;

// ---------- Admin ----------

export const closureIdParamsSchema = z.object({ id: z.string().uuid() });

export const listClosuresQuerySchema = z.object({
  status: z.enum([...CLOSURE_STATUSES, "all"]).default("pending"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListClosuresQuery = z.infer<typeof listClosuresQuerySchema>;

export const rejectClosureSchema = z.strictObject({
  reason: z.string().trim().min(1, "Say why, so the investor knows").max(ACCOUNT_CLOSURE_REASON_MAX).meta({ description: "Shown to the investor on their request. Plain text." }),
});
export type RejectClosureInput = z.infer<typeof rejectClosureSchema>;

// ---------- Response shapes ----------

const statusEnum = z.enum(CLOSURE_STATUSES);

export const ownClosureRequestEntity = z
  .object({
    id: z.string().uuid(),
    status: statusEnum.meta({ description: "pending = waiting for an administrator; approved = the account is closed (you can no longer sign in); rejected = see `decisionReason`; cancelled = you withdrew it." }),
    reason: z.string().nullable().meta({ description: "What the investor wrote when asking." }),
    requestedAt: z.string(),
    decidedAt: z.string().nullable(),
    decisionReason: z.string().nullable().meta({ description: "Why it was rejected. Plain text: escape it when showing it." }),
    cancelledAt: z.string().nullable(),
  })
  .meta({ id: "AccountClosureRequest" });
export const ownClosureResponseSchema = z.object({ request: ownClosureRequestEntity.nullable().meta({ description: "The investor's latest request, or null if they have never made one." }) });
export const requestClosureResponseSchema = z.object({ request: ownClosureRequestEntity });

export const closureBlockerEntity = z
  .object({
    kind: z.enum(["investment_not_closed", "money_owed", "pending_refund", "pending_payout", "pending_withdrawal"]),
    message: z.string().meta({ description: "A sentence for the admin: what stands in the way and what to do." }),
    investmentId: z.string().uuid().nullable(),
    internalRef: z.string().nullable().meta({ description: "The investment's reference, when the blocker belongs to one." }),
    recordId: z.string().uuid().nullable().meta({ description: "The refund, payout or withdrawal behind the blocker." }),
    status: z.string().nullable().meta({ description: "Its current status." }),
    amount: z.string().nullable().meta({ description: "USD to two decimals; set for money owed and for a refund, payout or withdrawal." }),
    owed: z.enum(["to_investor", "by_investor"]).nullable().meta({ description: "For money_owed: which way the balance runs." }),
    ledgerAccount: z.string().nullable().meta({ description: "For money_owed: the investor's ledger account holding it." }),
  })
  .meta({ id: "AccountClosureBlocker" });

export const adminClosureRowEntity = z
  .object({
    id: z.string().uuid(),
    status: statusEnum,
    requestedAt: z.string(),
    decidedAt: z.string().nullable(),
    investor: z.object({
      id: z.string().uuid(),
      fullName: z.string(),
      email: z.string(),
      rfid: z.string().nullable(),
    }),
  })
  .meta({ id: "AccountClosureRow" });
export const listClosuresResponseSchema = z.object({
  requests: z.array(adminClosureRowEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const adminClosureDetailEntity = z
  .object({
    id: z.string().uuid(),
    status: statusEnum,
    reason: z.string().nullable(),
    requestedAt: z.string(),
    decidedAt: z.string().nullable(),
    decidedBy: actorEntity.nullable(),
    decisionReason: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    investor: z.object({
      id: z.string().uuid(),
      fullName: z.string(),
      email: z.string(),
      rfid: z.string().nullable(),
      accountStatus: z.string().meta({ description: "The account's status now (active, pending_kyc, closed...)." }),
    }),
    blockers: z.array(closureBlockerEntity).meta({ description: "Read fresh on every request. For a request that is no longer pending these describe the account today." }),
    canApprove: z.boolean().meta({ description: "True only while pending and with no blockers. Approving re-checks on the server." }),
  })
  .meta({ id: "AccountClosureDetail" });
export const adminClosureDetailResponseSchema = z.object({ request: adminClosureDetailEntity });
