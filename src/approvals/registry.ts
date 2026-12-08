import { Prisma } from "../generated/prisma/client";
import type { ApprovalEntityType } from "../generated/prisma/client";
import type { NotificationEventType } from "../notifications/events";
import type { prisma } from "../lib/prisma";

/** A plain (non-transactional) Prisma client, or one scoped to an in-flight transaction — the
 * same "either works" shape notifications/recipients.ts's getPaymentsAdminRecipientUserIds
 * already uses. resolveSubjects is called with `tx` from inside the raise/decide transaction
 * (where the entity it describes may have been created earlier in that SAME transaction — a
 * plain `prisma` read there would miss it) and with plain `prisma` from the read-only list/
 * detail/history routes. */
export type ApprovalDb = Prisma.TransactionClient | typeof prisma;

/**
 * Slice 3, 6.8 "Maker-checker" — the declaration side of the framework. See CLAUDE.md's
 * approvals entry for the full design writeup; this file only holds the registry mechanics.
 *
 * Adding a new approvable action means calling `registerApprovalAction` once (module load
 * time, e.g. at the top of the module that owns the action) with its entity type, action
 * name, who may raise it, who may approve it, an optional threshold rule, and what to run on
 * approval. Nothing in approvals/service.ts, controller.ts, or routes.ts ever needs to change
 * to add a new action — see the example registrations under tests/helpers/approvalActions.ts
 * for the shape this takes (no real action is registered by the running app yet — investment
 * activation and refunds are a later task, built against this framework).
 */

export interface ApprovalExecutionContext {
  requestId: string;
  entityId: string;
  payload: unknown;
  requestedAmount: Prisma.Decimal | null;
}

/**
 * Who a request is ABOUT, for the approvals list/history/detail reads (Slice 3/4 gap-closing
 * work — see CLAUDE.md's approvals entry). Every field is nullable because a request genuinely
 * has no investor sometimes (an unidentified deposit's refund) — null there is correct, not
 * missing data. Investor fields and investment fields are independent: a request can name an
 * investment with no resolvable investor only in a data-corruption scenario, so in practice
 * they travel together, but nothing here assumes that.
 */
export interface ApprovalSubject {
  investorId: string | null;
  investorName: string | null;
  investorEmail: string | null;
  /** The investor's RFID (BX-RFID-xxxxxx); null until their first activation, and where no investor is named. */
  investorRfid: string | null;
  investmentId: string | null;
  internalRef: string | null;
  packageName: string | null;
  /** The last four characters of a receiving account's number, for a request about a bank account
   * (never the whole number — it must be safe to show in any list). Null for every other request. */
  accountLast4: string | null;
  /** For a request that sends money to an investor's own bank account: when its details last changed (as they
   * were when the request was raised), a plain sentence about it, and whether they changed again after the
   * request was raised. Null for every other request. */
  accountDetailsChangedAt: string | null;
  accountDetailsNote: string | null;
  accountChangedAfterRaised: boolean | null;
  amount: string | null;
  currency: string | null;
}

export const NULL_APPROVAL_SUBJECT: ApprovalSubject = {
  investorId: null,
  investorName: null,
  investorEmail: null,
  investorRfid: null,
  investmentId: null,
  internalRef: null,
  packageName: null,
  accountLast4: null,
  accountDetailsChangedAt: null,
  accountDetailsNote: null,
  accountChangedAfterRaised: null,
  amount: null,
  currency: null,
};

export interface ApprovalSubjectEntry {
  /** The approval request's own id — what the returned Map must be keyed by, NOT entityId.
   * Two requests can share an entityId with different payloads (e.g. a rejected manual-match
   * proposal followed by a new one naming a different investment on the same reconciliation);
   * keying by entityId alone would silently show one of them the other's subject. */
  key: string;
  entityId: string;
  payload: unknown;
}

export interface ApprovalThresholdRule {
  /** requestedAmount >= this switches the approver rule below into effect. */
  amount: Prisma.Decimal;
  approverRoles: string[];
  /** Defaults to 1 (still a single approval, just from a different/stricter role set) — set
   * to 2+ for genuine dual control (e.g. the KYC high-risk two-person confirmation). */
  requiredApprovals?: number;
}

export interface ApprovalActionDefinition {
  entityType: ApprovalEntityType;
  /** Free-form, unique together with entityType — e.g. "activate", "send". */
  action: string;
  /**
   * One-sentence, human-readable description of what approving this action TYPE actually does —
   * static, action-level metadata (e.g. "Deploys an investment's principal across its category
   * allocations and locks it in"), distinct from the optional `describe` callback below (which
   * describes one SPECIFIC request's payload, e.g. "deposit $50,000 -> investment BX-100234").
   * Exposed generically via GET /admin/approvals/actions (approvals/service.ts's
   * listApprovalActionDescriptions) so a frontend never has to hardcode what an action type
   * means — see CLAUDE.md's admin-investments entry. Optional only so a test's throwaway
   * registration doesn't need one; every real action registered by the running app should set
   * this.
   */
  summary?: string;
  /**
   * Whether executing this action moves money (a ledger posting, an outgoing transfer). REQUIRED, enforced at registration, so a
   * new action has to say. When the super admin takes such an action directly - raising it (which executes at once) or approving
   * it alone - the request must carry a fresh authenticator code and an alert goes to SECURITY_ALERT_EMAILS
   * (approvals/directAction.ts). It changes nothing for any other role.
   */
  movesMoney: boolean;
  /**
   * An action that moves no money but which the super admin may still take alone only with a fresh authenticator code, exactly as a money action
   * (approving a High-risk KYC case). No security alert email: that one is about money. Listed in openapi/stepUpOperations.ts like a money action.
   */
  superAdminStepUp?: boolean;
  /**
   * Whether the generic `POST /admin/approvals` may raise this action. Defaults to false: an action is raised by the module that
   * owns it, from its own endpoint, with its own validation and records (a refund row, a payout batch, ...). A request raised
   * through the generic route would carry whatever payload the caller wrote and skip all of that, so an action must opt in.
   * No production action does today.
   */
  allowGenericRaise?: boolean;
  /**
   * Users who may NOT decide a request of this action although they hold an approver role, read from the request's own payload
   * (so it is fixed when the request is raised). The maker rule, widened for an action whose maker is the system but whose preparation was
   * done by people (a pool: whoever built it or last changed its members). Never applies to the super admin, who is exempt from
   * maker-checker for every action. `viewerReason` completes "you cannot decide this: ..." on reads; `errorMessage` is the refusal.
   */
  excludedDeciders?: { ids: (payload: unknown) => string[]; viewerReason: string; errorMessage: string };
  /** Roles allowed to raise (create) a request of this type. */
  raiserRoles: string[];
  /** Roles allowed to approve/reject when requestedAmount is below the threshold (or no
   * threshold is configured, or the request carries no amount at all). */
  approverRoles: string[];
  threshold?: ApprovalThresholdRule;
  /**
   * Optional staleness guard: a short deterministic summary of whatever's relevant about the
   * referenced entity right now (e.g. its status + amount). Computed once at raise time and
   * stored on the request; re-computed and compared at the terminal approval. A mismatch
   * means the entity changed underneath the pending request, and the approval is refused
   * (ConflictError) — the request must be cancelled and re-raised against the new state.
   * Omit for an action with nothing meaningful to fingerprint.
   *
   * Takes the caller's `tx`, not the bare `prisma` client — raiseApprovalRequestInTx calls this
   * from inside the SAME transaction that may still be making the entity's state that this
   * fingerprint needs to see (e.g. investments/activation.ts's recordFundsReceived changes
   * investment.status and raises the request in one transaction) — reading through a separate
   * connection there would see the PRE-transaction state and produce a fingerprint that never
   * matches what's actually committed, false-failing every later approval. decideApprovalRequest
   * passes its own `tx` for the same reason: a fresh, correctly-isolated read of current state.
   */
  computeFingerprint?: (tx: Prisma.TransactionClient, entityId: string) => Promise<string>;
  /** Optional human-readable summary for list/detail reads (e.g. investment principal, package
   * name) — purely additive to the raw stored fields. */
  describe?: (entityId: string, payload: unknown, opts?: { reveal?: boolean }) => Promise<Record<string, unknown> | null>;
  /**
   * What the stored payload shows when a request is read (list and detail alike). The payload keeps whatever
   * the action needs to run; this strips what no response may carry — a refund's account number and IBAN,
   * which are masked to their last four characters. Absent = the payload is shown as stored. `reveal` is true
   * only on the single request's detail, for a viewer who can decide it or raised it (never in a list), and
   * lets the action show what it otherwise strips.
   */
  redactPayload?: (payload: unknown, opts?: { reveal?: boolean }) => unknown;
  /**
   * Resolves who each of the given requests is about, in ONE batch call per page — never a
   * per-row query (approvals/service.ts's list and history reads group rows by (entityType,
   * action) and call this once per group with every row's key/entityId/payload). Returns a Map
   * keyed by each entry's own `key` (the approval request's id) — NOT entityId, since two
   * requests can share an entityId with different payloads (see ApprovalSubjectEntry). A key with
   * nothing to resolve (e.g. its entity no longer exists) is simply absent from the map — the
   * caller falls back to NULL_APPROVAL_SUBJECT, never throws. Required at registration (see
   * registerApprovalAction) so a future action — payout batches, Slice 4 — cannot ship without
   * investor-identifying fields on the Approval Center.
   */
  resolveSubjects: (db: ApprovalDb, entries: ApprovalSubjectEntry[]) => Promise<Map<string, ApprovalSubject>>;
  /**
   * The notification type fired, once per eligible approver (minus the maker), when a request of
   * this type is raised — see approvals/service.ts's raiseApprovalRequestInTx. Defaults to the
   * generic "approvals.request_raised" when omitted; an action already served by a nicer, more
   * specific template (e.g. refund:send's "payments.refund_awaiting_approval") can name it here
   * instead, so raising never fires two differently-worded emails for the same event.
   */
  raiseNotificationType?: NotificationEventType;
  /**
   * Runs inside the SAME database transaction as the terminal (threshold-crossing) approval
   * decision — see approvals/service.ts's decide(). Throwing here rolls back that entire
   * transaction, including the decision record that was about to make this request approved:
   * nothing is left half-done, and the checker simply has to approve again. This function
   * should do its own fresh precondition checks against the entity's current state (it's
   * already inside a transaction that will commit atomically with those checks) rather than
   * relying solely on the fingerprint guard above, which is a generic best-effort net, not a
   * substitute for the action's own business validation.
   *
   * May optionally return `{ notificationIds }` — ids of `notifications` rows it wrote via
   * notifications/service.ts's `notify`/`notifyMany` (passed this same `tx`, per that module's
   * own transactional rule). approvals/service.ts's decideApprovalRequest collects these and
   * calls `enqueueDispatch` itself, exactly once, AFTER the whole outer transaction commits —
   * an action's execute() must never call enqueueDispatch itself, since it runs from inside a
   * transaction it doesn't own the boundary of (see Slice 3, 6.9's investment activation for
   * the first real use of this).
   */
  execute: (tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext) => Promise<ApprovalExecutionResult | void>;
  /**
   * What to do when the maker withdraws a still-pending request (approvals/service.ts's
   * withdrawApprovalRequest) — runs inside the SAME transaction as the status change, under the same
   * row lock, so a failure leaves the request pending. **An action that defines no hook cannot be
   * withdrawn** (409): withdrawing would otherwise leave whatever the request was holding in place
   * with nothing left to decide it (investment:activate is the example — its investment would sit
   * in pending_approval with no request). An action whose raise changed nothing (a manual match, an
   * unmatch) defines a hook that does nothing and says so. May return notification ids, like
   * execute().
   */
  onWithdrawn?: (tx: Prisma.TransactionClient, ctx: ApprovalWithdrawalContext) => Promise<ApprovalExecutionResult | void>;
  /**
   * Runs in the SAME transaction as a rejecting decision, after the request's row lock (so in the same lock order as `execute()` and
   * `onWithdrawn`). For an action whose record has a status many readers show, which must not wait for a lazy settle (a KYC case waiting
   * for its second approver goes back to under review at once). Every other action settles lazily, as before. A throw rolls the rejection back.
   */
  onRejected?: (tx: Prisma.TransactionClient, ctx: ApprovalRejectionContext) => Promise<ApprovalExecutionResult | void>;
}

export interface ApprovalRejectionContext {
  requestId: string;
  entityId: string;
  payload: unknown;
  rejectedBy: string;
}

export interface ApprovalWithdrawalContext {
  requestId: string;
  entityId: string;
  payload: unknown;
  withdrawnBy: string;
}

/**
 * A request type this app no longer raises, kept only so rows that still exist can be read with a
 * proper subject and without leaking what they carry (the retired `bank_details:update`). It is not a
 * registered action: nothing can raise or decide it, `registered` stays false and only a super_admin
 * reads its contents — the resolver only fills in `subject`, and `redactPayload` strips what must
 * never appear in a list.
 */
export interface RetiredApprovalAction {
  entityType: ApprovalEntityType;
  action: string;
  resolveSubjects: (db: ApprovalDb, entries: ApprovalSubjectEntry[]) => Promise<Map<string, ApprovalSubject>>;
  /** The payload as it may appear in a list (never a full account number). */
  redactPayload?: (payload: unknown) => unknown;
}

export interface ApprovalExecutionResult {
  notificationIds?: string[];
  /**
   * Work that must happen only once the transaction `execute()` ran in has COMMITTED - enqueueing a background
   * job that reads what execute() wrote, say. execute() itself must never do it: it runs inside a transaction it
   * does not own. approvals/service.ts runs it exactly once, after commit, for a decision and for the super
   * admin's direct path alike; never when the transaction rolls back. A failure in it is logged and never undoes
   * the decision (the action must have a backstop - a sweeper - for the rare case it does not run). A caller
   * that owns the transaction itself (raiseApprovalRequestInTx) is handed it and runs it after its own commit.
   * No action that does not return one is affected.
   */
  afterCommit?: () => Promise<void>;
}

export interface ResolvedApprovalRequirement {
  approverRoles: string[];
  requiredApprovals: number;
}

const registry = new Map<string, ApprovalActionDefinition>();

function registryKey(entityType: ApprovalEntityType, action: string): string {
  return `${entityType}:${action}`;
}

/** Registering the same (entityType, action) twice overwrites the previous definition —
 * deliberately not an error, so a module can be safely re-imported (e.g. under Vitest's
 * module graph) without needing special-case guards. `resolveSubjects` is required, not
 * optional — enforced here, not by convention, so a future action (payout batches, Slice 4)
 * cannot register without one and silently show up with no investor-identifying fields on the
 * Approval Center. */
export function registerApprovalAction(definition: ApprovalActionDefinition): void {
  if (typeof definition.resolveSubjects !== "function") {
    throw new Error(
      `registerApprovalAction("${definition.entityType}:${definition.action}") must provide resolveSubjects — every registered action needs a way to show who a request is about.`,
    );
  }
  if (typeof definition.movesMoney !== "boolean") {
    throw new Error(`registerApprovalAction("${definition.entityType}:${definition.action}") must say whether it movesMoney (true/false) - it decides whether the super admin needs a step-up code to take it directly.`);
  }
  registry.set(registryKey(definition.entityType, definition.action), definition);
}

export function getApprovalAction(entityType: ApprovalEntityType, action: string): ApprovalActionDefinition | undefined {
  return registry.get(registryKey(entityType, action));
}

/** Whether the super admin taking this action alone (raising it, which runs it at once, or approving it) needs a fresh authenticator code. */
export function needsSuperAdminStepUp(definition: Pick<ApprovalActionDefinition, "movesMoney" | "superAdminStepUp">): boolean {
  return definition.movesMoney || definition.superAdminStepUp === true;
}

export function listApprovalActions(): ApprovalActionDefinition[] {
  return Array.from(registry.values());
}

const retiredRegistry = new Map<string, RetiredApprovalAction>();

export function registerRetiredApprovalAction(definition: RetiredApprovalAction): void {
  retiredRegistry.set(registryKey(definition.entityType, definition.action), definition);
}

export function getRetiredApprovalAction(entityType: ApprovalEntityType, action: string): RetiredApprovalAction | undefined {
  return retiredRegistry.get(registryKey(entityType, action));
}

/** Never called from application code — test-only hygiene so one test file's dummy
 * registrations can't leak into another's assertions about "what's registered". */
export function __clearApprovalRegistryForTests(): void {
  registry.clear();
}

/**
 * Resolves which roles may decide on a request and how many distinct approvals it needs,
 * given the definition's base/threshold rule and the request's own requestedAmount. Called
 * once, at raise time, and the result is snapshotted onto the request row (approverRoles/
 * requiredApprovals) — see CLAUDE.md for why this is a snapshot rather than re-derived live.
 */
export function resolveApprovalRequirement(
  definition: ApprovalActionDefinition,
  requestedAmount: Prisma.Decimal | null,
): ResolvedApprovalRequirement {
  if (definition.threshold && requestedAmount !== null && requestedAmount.gte(definition.threshold.amount)) {
    return {
      approverRoles: definition.threshold.approverRoles,
      requiredApprovals: definition.threshold.requiredApprovals ?? 1,
    };
  }
  return { approverRoles: definition.approverRoles, requiredApprovals: 1 };
}
