import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { ApprovalEntityType, ApprovalStatus } from "../generated/prisma/client";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { authoriseDirectAction, sendDirectActionAlert, type DirectActionAuthorisation } from "./directAction";
import { normalizeRfidFilter } from "../investors/rfidFormat";
import {
  getApprovalAction,
  getRetiredApprovalAction,
  listApprovalActions,
  needsSuperAdminStepUp,
  resolveApprovalRequirement,
  NULL_APPROVAL_SUBJECT,
  type ApprovalActionDefinition,
  type ApprovalDb,
  type ApprovalExecutionResult,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "./registry";
import type { ListDecidedApprovalsQueryInput, ListMyApprovalsQueryInput } from "./schema";

/**
 * Slice 3, 6.8 "Maker-checker" — the framework's runtime: raise/approve/reject/withdraw a request,
 * and the reads. See CLAUDE.md's approvals entry for the full design writeup (exactly-once
 * execution under concurrency, atomicity, staleness, the super admin's exemption, audit
 * requirements). registry.ts holds the declaration side (what an action type is); this file never
 * hardcodes a specific action.
 *
 * Every read resolves, beyond the stored row:
 *   - `subject` — investor/investment/package/amount, from the owning action's own
 *     `resolveSubjects` (batched per page, never per row).
 *   - actors — maker, checker, each decision's decider and whoever withdrew a request as
 *     `{id, name, email}` (lib/actors.ts), never a bare id.
 *   - `viewerCanDecide`/`viewerCannotDecideReason`/`viewerCanWithdraw` — computed from the exact
 *     same predicates decideApprovalRequest/withdrawApprovalRequest enforce, never a second copy of
 *     the rule.
 */

export const SUPER_ADMIN_ROLE = "super_admin";

/** The one place "is this the super admin" is decided for the approvals framework. */
function holdsSuperAdmin(roles: string[]): boolean {
  return roles.includes(SUPER_ADMIN_ROLE);
}

/** Every request, across every entityType/action, resolved in as few queries as possible: one
 * query per distinct (entityType, action) pair on the page. `db` is `tx` when called from inside the
 * raise/decide transaction, plain `prisma` from a read route. Keyed by the request's own id. */
async function resolveSubjectsForRows(
  db: ApprovalDb,
  rows: { id: string; entityType: ApprovalEntityType; action: string; entityId: string; payload: unknown }[],
): Promise<Map<string, ApprovalSubject>> {
  const byAction = new Map<
    string,
    { resolve: (db: ApprovalDb, entries: ApprovalSubjectEntry[]) => Promise<Map<string, ApprovalSubject>>; entries: ApprovalSubjectEntry[] }
  >();

  for (const row of rows) {
    // A retired action still has a subject resolver (registry.ts's RetiredApprovalAction); an
    // action that is neither registered nor retired has none, and its subject stays null.
    const resolve = (getApprovalAction(row.entityType, row.action) ?? getRetiredApprovalAction(row.entityType, row.action))?.resolveSubjects;
    if (!resolve) continue;
    const groupKey = `${row.entityType}:${row.action}`;
    let group = byAction.get(groupKey);
    if (!group) {
      group = { resolve, entries: [] };
      byAction.set(groupKey, group);
    }
    group.entries.push({ key: row.id, entityId: row.entityId, payload: row.payload });
  }

  const result = new Map<string, ApprovalSubject>();
  for (const group of byAction.values()) {
    const subjectsByKey = await group.resolve(db, group.entries);
    for (const entry of group.entries) {
      result.set(entry.key, subjectsByKey.get(entry.key) ?? NULL_APPROVAL_SUBJECT);
    }
  }
  return result;
}

interface ActorRow {
  maker: string | null;
  checker: string | null;
  withdrawnBy: string | null;
}

/** Resolves every actor a page of rows (and their decisions) names, in one query. */
async function resolveActorsForRows(db: ApprovalDb, rows: (ActorRow & { decisions?: { decidedBy: string }[] })[]): Promise<Map<string, ActorRef>> {
  return resolveActors(db, rows.flatMap((r) => [r.maker, r.checker, r.withdrawnBy, ...(r.decisions ?? []).map((d) => d.decidedBy)]));
}

// The exact predicates the decide/withdraw paths enforce below — named once, called from both
// there and from the viewer computations, so a read-side "can this viewer act" answer can never
// drift from what an actual call would do.
function isRequestPending(row: { status: ApprovalStatus }): boolean {
  return row.status === "pending";
}
function isMaker(row: { maker: string | null }, viewerId: string): boolean {
  return row.maker === viewerId;
}
function hasApproverRole(row: { approverRoles: string[] }, viewerRoles: string[]): boolean {
  return viewerRoles.some((r) => row.approverRoles.includes(r));
}
/** Whether this viewer may decide a request: the super admin always may (including a request they
 * raised themselves, and whatever the request's approverRoles say); everyone else must not be its
 * maker and must hold one of its approver roles. */
function excludedIds(row: { payload?: unknown }, definition: ApprovalActionDefinition | undefined): string[] {
  return definition?.excludedDeciders?.ids(row.payload) ?? [];
}
function mayDecide(
  row: { maker: string | null; approverRoles: string[]; payload?: unknown },
  viewerId: string,
  viewerRoles: string[],
  definition?: ApprovalActionDefinition,
): { ok: true } | { ok: false; reason: "maker" | "role" | "excluded" } {
  if (holdsSuperAdmin(viewerRoles)) return { ok: true };
  if (isMaker(row, viewerId)) return { ok: false, reason: "maker" };
  if (excludedIds(row, definition).includes(viewerId)) return { ok: false, reason: "excluded" };
  if (!hasApproverRole(row, viewerRoles)) return { ok: false, reason: "role" };
  return { ok: true };
}

interface ViewerDecision {
  viewerCanDecide: boolean;
  viewerCannotDecideReason: string | null;
  viewerCanWithdraw: boolean;
}

function computeViewerDecision(
  row: { status: ApprovalStatus; maker: string | null; approverRoles: string[]; payload?: unknown },
  definition: ApprovalActionDefinition | undefined,
  viewerId: string,
  viewerRoles: string[],
  viewerAlreadyDecided: boolean,
): ViewerDecision {
  const viewerCanWithdraw = isRequestPending(row) && isMaker(row, viewerId) && Boolean(definition?.onWithdrawn);
  const cannot = (reason: string): ViewerDecision => ({ viewerCanDecide: false, viewerCannotDecideReason: reason, viewerCanWithdraw });
  if (!definition) return cannot("this action is no longer available");
  if (!isRequestPending(row)) return cannot(row.status === "withdrawn" ? "this request was withdrawn" : "this request has already been decided");
  const allowed = mayDecide(row, viewerId, viewerRoles, definition);
  if (!allowed.ok) {
    return cannot(allowed.reason === "maker" ? "you raised this request" : allowed.reason === "excluded" ? (definition?.excludedDeciders?.viewerReason ?? "you prepared this request") : "your role cannot approve this action");
  }
  if (viewerAlreadyDecided) return cannot("you have already decided on this request");
  return { viewerCanDecide: true, viewerCannotDecideReason: null, viewerCanWithdraw };
}

/** Batches "has this viewer already recorded a decision" across a page of rows. */
async function viewerDecidedSet(viewerId: string, requestIds: string[]): Promise<Set<string>> {
  if (requestIds.length === 0) return new Set();
  const decided = await prisma.approvalDecision.findMany({
    where: { decidedBy: viewerId, approvalRequestId: { in: requestIds } },
    select: { approvalRequestId: true },
  });
  return new Set(decided.map((d) => d.approvalRequestId));
}

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface RaiseApprovalInput {
  entityType: ApprovalEntityType;
  action: string;
  entityId: string;
  payload?: unknown;
  requestedAmount?: string | null;
  remarks?: string;
  /** Internal callers only (never the HTTP raise schema): the id the request will have, so a caller
   * can link its own record to it BEFORE raising — needed when the raise may execute at once (the
   * super admin's direct path) and the action's execute() reads that link. */
  requestId?: string;
}

interface RawApprovalRow {
  id: string;
  entityType: ApprovalEntityType;
  entityId: string;
  action: string;
  maker: string | null;
  checker: string | null;
  status: ApprovalStatus;
  threshold: string | null;
  remarks: string | null;
  createdAt: Date;
  decidedAt: Date | null;
  payload: unknown;
  requestedAmount: string | null;
  requiredApprovals: number;
  approverRoles: string[];
  raisedIp: string | null;
  raisedUserAgent: string | null;
  stateFingerprint: string | null;
  executedAt: Date | null;
}

function toDecimal(value: string | null): Prisma.Decimal | null {
  return value === null ? null : new Prisma.Decimal(value);
}

/** Everyone who could decide a request of these approver roles — the roles themselves plus the super
 * admin, who may decide anything — minus the maker. */
async function deciderUserIds(tx: Prisma.TransactionClient, approverRoles: string[], makerId: string): Promise<string[]> {
  return (await getUserIdsWithRoles([...new Set([...approverRoles, SUPER_ADMIN_ROLE])], tx)).filter((id) => id !== makerId);
}

function subjectNotificationPayload(requestId: string, subject: ApprovalSubject) {
  return {
    approvalRequestId: requestId,
    investorName: subject.investorName,
    internalRef: subject.internalRef,
    amount: subject.amount,
    currency: subject.currency,
  };
}

/**
 * The composable core of "raise a request" — takes a caller-supplied `tx` instead of opening
 * its own, so a module that needs the raise to commit atomically alongside its OWN writes (e.g.
 * investments/activation.ts's recordFundsReceived, which posts a ledger transaction AND
 * transitions investment.status AND raises the activation request all in one transaction) can
 * call this directly. `raiseApprovalRequest` (below) is the standalone entry point.
 *
 * **When the maker holds super_admin, the request is executed at once in this same transaction**:
 * recorded as an ordinary approval request with the super admin as maker and as its one decider
 * (status approved, `directBySuperAdmin` true), so history shows it was direct. Only the second
 * person is skipped — the staleness check and the action's own execute() (every precondition and
 * lock it takes) run exactly as they do at a decision, and a failure rolls the whole raise back like
 * any refused action. Callers whose own records must be consistent before execute() runs (a refund's
 * link to its request) pass `requestId` and write them before calling this.
 */
export async function raiseApprovalRequestInTx(
  tx: Prisma.TransactionClient,
  makerId: string,
  makerRoles: string[],
  input: RaiseApprovalInput,
  meta: RequestMeta = {},
) {
  const definition = getApprovalAction(input.entityType, input.action);
  if (!definition) {
    throw new BadRequestError(`No approval action is registered for "${input.entityType}:${input.action}"`);
  }

  if (!makerRoles.some((r) => definition.raiserRoles.includes(r))) {
    throw new ForbiddenError("You are not permitted to raise this type of approval request");
  }

  const requestedAmount = input.requestedAmount != null ? new Prisma.Decimal(input.requestedAmount) : null;
  const requirement = resolveApprovalRequirement(definition, requestedAmount);
  const direct = holdsSuperAdmin(makerRoles);
  // The super admin acting alone on an action that moves money (or one held to the same protection, `superAdminStepUp`) needs a fresh
  // authenticator code (security/stepUp.ts), checked before anything is written; a refusal leaves nothing behind.
  const directAuth = direct && needsSuperAdminStepUp(definition) ? await authoriseDirectAction(makerId, requestedAmount) : null;

  // Best-effort snapshot of the entity's current relevant state, for the staleness guard
  // re-checked at the terminal approval (see registry.ts's doc comment on computeFingerprint).
  // Passed THIS tx, not the bare prisma client — see that doc comment for why.
  const stateFingerprint = definition.computeFingerprint ? await definition.computeFingerprint(tx, input.entityId) : null;

  const now = new Date();

  const row = await tx.approvalRequest.create({
    data: {
      ...(input.requestId ? { id: input.requestId } : {}),
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      maker: makerId,
      status: "pending",
      threshold: definition.threshold?.amount ?? null,
      remarks: input.remarks,
      ...(input.payload !== undefined ? { payload: input.payload as Prisma.InputJsonValue } : {}),
      requestedAmount,
      requiredApprovals: requirement.requiredApprovals,
      approverRoles: requirement.approverRoles,
      raisedIp: meta.ip ?? undefined,
      raisedUserAgent: meta.userAgent ?? undefined,
      stateFingerprint,
      directBySuperAdmin: direct,
      createdAt: now,
    },
  });

  await auditLog(tx, {
    actor: makerId,
    action: "approval_requested",
    entity: input.entityType,
    entityId: input.entityId,
    details: {
      requestId: row.id,
      action: input.action,
      requestedAmount: requestedAmount?.toString() ?? null,
      requiredApprovals: requirement.requiredApprovals,
      approverRoles: requirement.approverRoles,
      directBySuperAdmin: direct,
    },
    ip: meta.ip ?? undefined,
  });

  if (direct) {
    return executeDirectly(tx, row, definition, makerId, makerRoles, meta, directAuth);
  }

  const subject = (await resolveSubjectsForRows(tx, [row])).get(row.id) ?? NULL_APPROVAL_SUBJECT;
  const actors = await resolveActorsForRows(tx, [row]);

  // Every registered action emails the users who can decide it, minus the maker — the generic
  // raise-time hook (see registry.ts's doc comment on raiseNotificationType for why an action
  // already served by a nicer, specific template names it there instead of using the fallback
  // below). Written in THIS transaction so a rolled-back raise never emails anyone; dispatched
  // by whoever owns the outer transaction (raiseApprovalRequest below, or a caller using
  // raiseApprovalRequestInTx directly — see e.g. investments/activation.ts).
  const excluded = new Set(excludedIds({ payload: input.payload }, definition));
  const superAdmins = excluded.size > 0 ? new Set(await getUserIdsWithRoles([SUPER_ADMIN_ROLE], tx)) : new Set<string>();
  // Whoever prepared the request (an action's `excludedDeciders`) is not asked to decide it - unless they are the super admin, who may.
  const approverIds = (await deciderUserIds(tx, requirement.approverRoles, makerId)).filter((id) => !excluded.has(id) || superAdmins.has(id));
  const raiseNotified =
    approverIds.length > 0
      ? await notifyMany(tx, {
          type: definition.raiseNotificationType ?? "approvals.request_raised",
          userIds: approverIds,
          payload: subjectNotificationPayload(row.id, subject),
        })
      : { notificationIds: [] };

  return {
    dto: toDTO(row, definition, { id: makerId, roles: makerRoles }, { subject, actors, viewerAlreadyDecided: false }),
    notificationIds: raiseNotified.notificationIds,
    // Only the super admin's direct path executes at raise time, so only it can have any; the caller owns the
    // transaction and runs it (runAfterCommit) once it has committed.
    afterCommit: undefined as (() => Promise<void>) | undefined,
  };
}

/** The super admin's direct path (see raiseApprovalRequestInTx): the same steps a terminal
 * approval runs in decideApprovalRequest, minus waiting for a second person. */
async function executeDirectly(
  tx: Prisma.TransactionClient,
  row: Prisma.ApprovalRequestGetPayload<object>,
  definition: ApprovalActionDefinition,
  makerId: string,
  makerRoles: string[],
  meta: RequestMeta,
  directAuth: DirectActionAuthorisation | null,
) {
  if (row.stateFingerprint !== null && definition.computeFingerprint) {
    const currentFingerprint = await definition.computeFingerprint(tx, row.entityId);
    if (currentFingerprint !== row.stateFingerprint) {
      throw new ConflictError("The record this request refers to has changed since it was raised — please try again");
    }
  }

  const now = new Date();
  // The decision row exists before execute() runs, exactly as it does at a normal decision — an
  // action that reads "who confirmed this" (a manual match records it) finds it.
  await tx.approvalDecision.create({
    data: {
      approvalRequestId: row.id,
      decidedBy: makerId,
      decision: "approved",
      remarks: "Raised and approved in one step by the super admin.",
      ip: meta.ip ?? undefined,
      userAgent: meta.userAgent ?? undefined,
      createdAt: now,
    },
  });
  await auditLog(tx, {
    actor: makerId,
    action: "approval_decision_approved",
    entity: row.entityType,
    entityId: row.entityId,
    details: { requestId: row.id, remarks: null, directBySuperAdmin: true },
    ip: meta.ip ?? undefined,
  });

  const executionResult = await definition.execute(tx, {
    requestId: row.id,
    entityId: row.entityId,
    payload: row.payload,
    requestedAmount: row.requestedAmount,
  });

  const executed = await tx.approvalRequest.update({
    where: { id: row.id },
    data: { status: "approved", checker: makerId, decidedAt: now, executedAt: now },
  });
  await auditLog(tx, {
    actor: makerId,
    action: "approval_executed",
    entity: row.entityType,
    entityId: row.entityId,
    details: { requestId: row.id, directBySuperAdmin: true },
    ip: meta.ip ?? undefined,
  });

  const subject = (await resolveSubjectsForRows(tx, [executed])).get(executed.id) ?? NULL_APPROVAL_SUBJECT;
  const actors = await resolveActorsForRows(tx, [executed]);

  // Told as information, not as a request: nobody is being asked to decide anything. Goes to the
  // users who would have decided it, so they know the super admin acted.
  const deciders = await deciderUserIds(tx, executed.approverRoles, makerId);
  const informed =
    deciders.length > 0
      ? await notifyMany(tx, { type: "approvals.done_by_super_admin", userIds: deciders, payload: subjectNotificationPayload(row.id, subject) })
      : { notificationIds: [] };

  return {
    dto: toDTO(executed, definition, { id: makerId, roles: makerRoles }, { subject, actors, viewerAlreadyDecided: true }),
    notificationIds: [...(executionResult?.notificationIds ?? []), ...informed.notificationIds],
    afterCommit: withDirectActionAlert(executionResult?.afterCommit, definition.movesMoney ? directAuth : null, executed, subject, makerId),
  };
}

/** The action's own after-commit work plus, for a direct money action, the alert to SECURITY_ALERT_EMAILS - both only once the transaction has committed. */
function withDirectActionAlert(
  actionWork: (() => Promise<void>) | undefined,
  directAuth: DirectActionAuthorisation | null,
  request: { entityType: string; entityId: string; action: string; requestedAmount: Prisma.Decimal | null },
  subject: ApprovalSubject,
  actorId: string,
): (() => Promise<void>) | undefined {
  if (!directAuth) return actionWork;
  const at = new Date();
  return async () => {
    if (actionWork) await actionWork();
    await sendDirectActionAlert({
      actorId,
      entityType: request.entityType,
      action: request.action,
      entityRef: subject.internalRef ?? `${request.entityType} ${request.entityId}`,
      amount: request.requestedAmount?.toFixed(2) ?? subject.amount,
      currency: subject.currency,
      ip: directAuth.ip,
      at,
    });
  };
}

/** Runs an action's afterCommit work once its transaction has committed. Never throws: the decision is
 * already final, and an action whose follow-up matters has its own backstop. */
export async function runAfterCommit(work: (() => Promise<void>) | undefined): Promise<void> {
  if (!work) return;
  try {
    await work();
  } catch (err) {
    console.error("[approvals] an action's after-commit work failed:", err instanceof Error ? err.message : err);
  }
}

export async function raiseApprovalRequest(makerId: string, makerRoles: string[], input: RaiseApprovalInput, meta: RequestMeta = {}) {
  // The generic route raises only actions that opted in (registry.ts); the owning module raises the rest from inside its own transaction.
  const definition = getApprovalAction(input.entityType, input.action);
  if (definition && !definition.allowGenericRaise) {
    throw new ForbiddenError("This kind of request cannot be raised from here. Raise it from the screen that handles it.");
  }
  const { dto, notificationIds, afterCommit } = await prisma.$transaction((tx) => raiseApprovalRequestInTx(tx, makerId, makerRoles, input, meta));
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return dto;
}

/** The generic decide-time hook: emails the maker when their request is approved or rejected —
 * never when the maker is the system (an automated raise, e.g. the Airwallex webhook's own
 * activation requests, has no inbox), and never to a maker who decided it themselves (the super
 * admin acting on their own request). */
async function notifyMakerOfDecision(
  tx: Prisma.TransactionClient,
  row: { id: string; entityType: ApprovalEntityType; action: string; entityId: string; payload: unknown; maker: string | null },
  decision: "approved" | "rejected",
  decidedBy: string,
): Promise<string[]> {
  if (!row.maker || row.maker === SYSTEM_ACTOR_ID || row.maker === decidedBy) return [];
  const subject = (await resolveSubjectsForRows(tx, [row])).get(row.id) ?? NULL_APPROVAL_SUBJECT;
  const { notificationIds } = await notify(tx, {
    type: decision === "approved" ? "approvals.request_approved" : "approvals.request_rejected",
    userId: row.maker,
    payload: subjectNotificationPayload(row.id, subject),
  });
  return notificationIds;
}

const LOCK_REQUEST_SQL = (requestId: string) => Prisma.sql`
  SELECT
    id, entity_type AS "entityType", entity_id AS "entityId", action,
    maker, checker, status, threshold, remarks,
    created_at AS "createdAt", decided_at AS "decidedAt",
    payload, requested_amount AS "requestedAmount",
    required_approvals AS "requiredApprovals", approver_roles AS "approverRoles",
    raised_ip AS "raisedIp", raised_user_agent AS "raisedUserAgent",
    state_fingerprint AS "stateFingerprint", executed_at AS "executedAt"
  FROM approval_requests
  WHERE id = ${requestId}::uuid
  FOR UPDATE
`;

/**
 * Approve or reject one pending request. This is the entire safety-critical path — see
 * CLAUDE.md for the full reasoning, summarized here:
 *
 * - `SELECT ... FOR UPDATE` on the request row is taken FIRST, inside this call's own
 *   `prisma.$transaction`, and held until commit/rollback. Any other concurrent decide() call
 *   against the SAME request (two checkers racing, or the same checker double-clicking) blocks
 *   on that lock until this one finishes, then re-reads fresh (committed) state — so a request
 *   that's already terminal, or already has this checker's decision recorded, is caught by the
 *   very next check rather than racing past it.
 * - The decision row and (when this is the terminal approval) the action's own `execute()` are
 *   written in that SAME transaction. If execute() throws, the whole transaction — including
 *   the decision record that would have made this the terminal approval — rolls back. Nothing
 *   is ever left "approved but not executed" or "executed but not recorded as approved".
 * - Maker != checker holds for every role but one: the super admin may decide any pending request,
 *   including one they raised themselves and whatever its approverRoles say, and their single
 *   approval is terminal whatever requiredApprovals says. Every other role, even holding an
 *   approver role, can never decide its own request.
 */
export async function decideApprovalRequest(
  checkerId: string,
  checkerRoles: string[],
  requestId: string,
  decision: "approved" | "rejected",
  input: { remarks?: string },
  meta: RequestMeta = {},
) {
  if (decision === "rejected" && !input.remarks?.trim()) {
    throw new BadRequestError("A reason is required to reject an approval request (remarks)");
  }

  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<RawApprovalRow[]>(LOCK_REQUEST_SQL(requestId));
    const row = rows[0];
    if (!row) throw new NotFoundError("Approval request");

    if (!isRequestPending(row)) {
      throw new ConflictError(`This approval request has already been ${row.status}`);
    }
    const definition = getApprovalAction(row.entityType, row.action);
    const allowed = mayDecide(row, checkerId, checkerRoles, definition);
    if (!allowed.ok && allowed.reason === "maker") {
      throw new ForbiddenError("The maker of a request can never decide on it");
    }
    if (!allowed.ok && allowed.reason === "excluded") {
      throw new ForbiddenError(definition?.excludedDeciders?.errorMessage ?? "You prepared this request, so you cannot decide it");
    }

    if (!definition) {
      throw new ConflictError(`No approval action is registered for "${row.entityType}:${row.action}" anymore`);
    }

    if (!allowed.ok) {
      throw new ForbiddenError("You are not permitted to decide on this approval request");
    }

    const existingDecision = await tx.approvalDecision.findUnique({
      where: { approvalRequestId_decidedBy: { approvalRequestId: requestId, decidedBy: checkerId } },
    });
    if (existingDecision) {
      throw new ForbiddenError("You have already decided on this approval request");
    }

    if (decision === "approved" && row.stateFingerprint !== null && definition.computeFingerprint) {
      const currentFingerprint = await definition.computeFingerprint(tx, row.entityId);
      if (currentFingerprint !== row.stateFingerprint) {
        throw new ConflictError(
          "The record this request refers to has changed since it was raised — cancel and re-raise it before approving",
        );
      }
    }

    // The super admin approving alone an action that moves money: a fresh authenticator code first (see raiseApprovalRequestInTx).
    const directAuth =
      decision === "approved" && holdsSuperAdmin(checkerRoles) && needsSuperAdminStepUp(definition) ? await authoriseDirectAction(checkerId, toDecimal(row.requestedAmount)) : null;

    const now = new Date();

    try {
      await tx.approvalDecision.create({
        data: {
          approvalRequestId: requestId,
          decidedBy: checkerId,
          decision,
          remarks: input.remarks,
          ip: meta.ip ?? undefined,
          userAgent: meta.userAgent ?? undefined,
          createdAt: now,
        },
      });
    } catch (err) {
      // Backstop for the DB-level unique constraint (approval_request_id, decided_by) — under
      // the FOR UPDATE lock above this should never actually fire, but it's a real guarantee
      // independent of the application-level check just above, not redundant with it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ForbiddenError("You have already decided on this approval request");
      }
      throw err;
    }

    await auditLog(tx, {
      actor: checkerId,
      action: decision === "approved" ? "approval_decision_approved" : "approval_decision_rejected",
      entity: row.entityType,
      entityId: row.entityId,
      details: { requestId, remarks: input.remarks ?? null },
      ip: meta.ip ?? undefined,
    });

    const finish = async (updated: Prisma.ApprovalRequestGetPayload<object>, notificationIds: string[], afterCommit?: () => Promise<void>) => {
      const subject = (await resolveSubjectsForRows(tx, [updated])).get(updated.id) ?? NULL_APPROVAL_SUBJECT;
      const actors = await resolveActorsForRows(tx, [updated]);
      return {
        dto: toDTO(updated, definition, { id: checkerId, roles: checkerRoles }, { subject, actors, viewerAlreadyDecided: true }),
        notificationIds,
        afterCommit,
      };
    };

    if (decision === "rejected") {
      const hookResult = definition.onRejected
        ? await definition.onRejected(tx, { requestId, entityId: row.entityId, payload: row.payload, rejectedBy: checkerId })
        : undefined;
      const updated = await tx.approvalRequest.update({
        where: { id: requestId },
        data: { status: "rejected", checker: checkerId, decidedAt: now },
      });
      return finish(updated, [...(hookResult?.notificationIds ?? []), ...(await notifyMakerOfDecision(tx, updated, "rejected", checkerId))]);
    }

    const approvedCount = await tx.approvalDecision.count({
      where: { approvalRequestId: requestId, decision: "approved" },
    });

    // The super admin's approval is terminal whatever the request still needs from others.
    if (approvedCount < row.requiredApprovals && !holdsSuperAdmin(checkerRoles)) {
      // Not enough approvals yet — this decision is recorded, but the request stays pending
      // (and nothing executes) until enough more arrive. Not a terminal decision, so the maker
      // is not emailed yet — only the terminal approval below fires that.
      const stillPending = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      return finish(stillPending, []);
    }

    // Terminal approval — run the action's effect and flip status atomically with it. An
    // action may optionally return notification ids it wrote (via notify()/notifyMany(),
    // passed this same tx) — see registry.ts's doc comment on ApprovalExecutionResult. Those
    // are dispatched below, once, after this whole transaction commits — never from inside
    // execute() itself.
    const executionResult = await definition.execute(tx, {
      requestId,
      entityId: row.entityId,
      payload: row.payload,
      requestedAmount: toDecimal(row.requestedAmount),
    });

    const executed = await tx.approvalRequest.update({
      where: { id: requestId },
      data: { status: "approved", checker: checkerId, decidedAt: now, executedAt: now },
    });

    await auditLog(tx, {
      actor: checkerId,
      action: "approval_executed",
      entity: row.entityType,
      entityId: row.entityId,
      details: { requestId },
      ip: meta.ip ?? undefined,
    });

    const decideNotified = await notifyMakerOfDecision(tx, executed, "approved", checkerId);
    const decisionSubject = (await resolveSubjectsForRows(tx, [executed])).get(executed.id) ?? NULL_APPROVAL_SUBJECT;
    return finish(
      executed,
      [...(executionResult?.notificationIds ?? []), ...decideNotified],
      withDirectActionAlert(executionResult?.afterCommit, definition.movesMoney ? directAuth : null, executed, decisionSubject, checkerId),
    );
  });

  if (notificationIds.length > 0) {
    await enqueueDispatch(notificationIds);
  }
  await runAfterCommit(afterCommit);

  return dto;
}

/**
 * The maker takes their own still-pending request back. Maker only (the super admin too is only
 * ever the maker's own withdrawer, never someone else's), pending only, and only for an action that
 * says how (registry.ts's `onWithdrawn`) — all decided under the same row lock a decision takes, so a
 * withdrawal and a decision racing on one request are serialised and exactly one wins. The status
 * change, the action's own hook and the audit entry commit together; everyone who could have decided
 * it is emailed after commit.
 */
export async function withdrawApprovalRequest(userId: string, roles: string[], requestId: string, input: { reason?: string }, meta: RequestMeta = {}) {
  const { dto, notificationIds } = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<RawApprovalRow[]>(LOCK_REQUEST_SQL(requestId));
    const row = rows[0];
    if (!row) throw new NotFoundError("Approval request");

    if (!isMaker(row, userId)) {
      // Someone who may see the request is told plainly; anyone else gets the same 404 a request
      // that doesn't exist would give them.
      const mayView = holdsSuperAdmin(roles) || hasApproverRole(row, roles);
      if (!mayView) throw new NotFoundError("Approval request");
      throw new ForbiddenError("Only the person who raised a request can withdraw it");
    }
    if (!isRequestPending(row)) {
      throw new ConflictError(`This approval request has already been ${row.status}`);
    }
    const definition = getApprovalAction(row.entityType, row.action);
    if (!definition?.onWithdrawn) {
      throw new ConflictError("This kind of request cannot be withdrawn.");
    }

    const now = new Date();
    const reason = input.reason?.trim() || null;
    const hookResult = await definition.onWithdrawn(tx, { requestId, entityId: row.entityId, payload: row.payload, withdrawnBy: userId });
    const updated = await tx.approvalRequest.update({
      where: { id: requestId },
      data: { status: "withdrawn", withdrawnBy: userId, withdrawalReason: reason, decidedAt: now },
    });

    await auditLog(tx, {
      actor: userId,
      action: "approval_withdrawn",
      entity: row.entityType,
      entityId: row.entityId,
      details: { requestId, action: row.action, reason },
      ip: meta.ip ?? undefined,
    });

    const subject = (await resolveSubjectsForRows(tx, [updated])).get(updated.id) ?? NULL_APPROVAL_SUBJECT;
    const actors = await resolveActorsForRows(tx, [updated]);
    const deciders = await deciderUserIds(tx, row.approverRoles, userId);
    const told =
      deciders.length > 0
        ? await notifyMany(tx, { type: "approvals.request_withdrawn", userIds: deciders, payload: subjectNotificationPayload(requestId, subject) })
        : { notificationIds: [] };

    return {
      dto: toDTO(updated, definition, { id: userId, roles }, { subject, actors, viewerAlreadyDecided: false }),
      notificationIds: [...(hookResult?.notificationIds ?? []), ...told.notificationIds],
    };
  });

  if (notificationIds.length > 0) await enqueueDispatch(notificationIds);
  return dto;
}

/**
 * Withdraws every still-pending request of one action against one entity, on the system's own
 * initiative: for a change that makes them moot (an unmatch or a bank reversal cancelling the
 * activation request of an investment that is no longer funded). Runs inside the caller's
 * transaction, takes each request's row lock like any decision, writes an audit entry per request and
 * returns how many it cancelled. It does not call `onWithdrawn` — the caller is the one making the
 * change the hook would have to answer for — and tells no one: the caller's own change is what gets
 * announced.
 */
export async function cancelPendingRequestsInTx(
  tx: Prisma.TransactionClient,
  where: { entityType: ApprovalEntityType; action: string; entityId: string },
  reason: string,
  // Who cancelled it: an admin whose decision made it moot (an unmatch), else the system.
  actorId: string = SYSTEM_ACTOR_ID,
): Promise<number> {
  const pending = await tx.approvalRequest.findMany({ where: { ...where, status: "pending" }, select: { id: true } });
  let cancelled = 0;
  for (const { id } of pending) {
    const rows = await tx.$queryRaw<RawApprovalRow[]>(LOCK_REQUEST_SQL(id));
    const row = rows[0];
    if (!row || !isRequestPending(row)) continue;
    await tx.approvalRequest.update({
      where: { id },
      data: { status: "withdrawn", withdrawnBy: actorId, withdrawalReason: reason, decidedAt: new Date() },
    });
    await auditLog(tx, {
      actor: actorId,
      action: "approval_withdrawn",
      entity: row.entityType,
      entityId: row.entityId,
      details: { requestId: id, action: row.action, reason, bySystem: actorId === SYSTEM_ACTOR_ID },
    });
    cancelled += 1;
  }
  return cancelled;
}

/**
 * Every request currently pending that `userId` (holding `roles`) is eligible to decide on right
 * now: holds one of its (threshold-resolved, snapshotted at raise time) approverRoles and is not its
 * maker, and hasn't already recorded a decision on it. The super admin is eligible for every pending
 * request, their own included. Requests this admin cannot act on are simply absent from this list —
 * see getApprovalRequestDetail's doc comment for the (separate, broader) visibility rule on the
 * single-request read, and `listMyApprovals` for the maker's own view.
 */
/**
 * Narrows requests to those about the investor with this RFID. Compared on each request's resolved
 * subject, and only for requests the caller may read the contents of — so the filter can never be
 * used to learn whom a redacted request concerns.
 */
async function onlyAboutRfid<T extends { id: string; entityType: ApprovalEntityType; action: string; entityId: string; payload: unknown }>(
  roles: string[],
  rows: T[],
  rfid: string,
): Promise<T[]> {
  const wanted = normalizeRfidFilter(rfid);
  if (!wanted || rows.length === 0) return [];
  const subjects = await resolveSubjectsForRows(prisma, rows);
  return rows.filter((row) => {
    const definition = getApprovalAction(row.entityType, row.action);
    return canReadRequestContents(roles, row as never, definition) && subjects.get(row.id)?.investorRfid === wanted;
  });
}

/** The pending requests this viewer may decide right now - the one rule behind the Approval Center's
 * "pending your decision" list and the dashboard's count of it. */
async function pendingRequestsViewerMayDecide(userId: string, roles: string[], filter: { entityType?: ApprovalEntityType; rfid?: string } = {}) {
  const superAdmin = holdsSuperAdmin(roles);
  const pending = await prisma.approvalRequest.findMany({
    where: { status: "pending", entityType: filter.entityType, ...(superAdmin ? {} : { maker: { not: userId } }) },
    orderBy: { createdAt: "asc" },
  });

  if (pending.length === 0) return [];

  const alreadyDecided = await viewerDecidedSet(userId, pending.map((p) => p.id));
  const eligibleBeforeRfid = pending.filter((row) => !alreadyDecided.has(row.id) && (superAdmin || hasApproverRole(row, roles)));
  return filter.rfid !== undefined ? await onlyAboutRfid(roles, eligibleBeforeRfid, filter.rfid) : eligibleBeforeRfid;
}

/** How many requests are waiting for this viewer's decision: exactly the length of `GET /admin/approvals`. */
export async function countPendingApprovalsFor(userId: string, roles: string[]): Promise<number> {
  return (await pendingRequestsViewerMayDecide(userId, roles)).length;
}

export async function listPendingApprovalsFor(userId: string, roles: string[], filter: { entityType?: ApprovalEntityType; rfid?: string } = {}) {
  const eligible = await pendingRequestsViewerMayDecide(userId, roles, filter);
  if (eligible.length === 0) return [];

  // Subjects and actors resolved once per page, not once per row.
  const [subjects, actors] = await Promise.all([resolveSubjectsForRows(prisma, eligible), resolveActorsForRows(prisma, eligible)]);

  return eligible.map((row) =>
    toDTO(row, getApprovalAction(row.entityType, row.action), { id: userId, roles }, {
      subject: subjects.get(row.id) ?? NULL_APPROVAL_SUBJECT,
      actors,
      // Every row here already passed the eligibility filter above, so viewerAlreadyDecided is
      // always false for this list by construction.
      viewerAlreadyDecided: false,
      list: true,
    }),
  );
}

/**
 * "Raised by me": the caller's own pending requests, then the ones decided (approved, rejected or
 * withdrawn) within the last `recentDays`, newest decision first. A maker could never find their own
 * pending request otherwise — the decide list leaves it out by design.
 */
export async function listMyApprovals(userId: string, roles: string[], query: ListMyApprovalsQueryInput) {
  const since = new Date(Date.now() - query.recentDays * 24 * 60 * 60 * 1000);
  const [pending, recent] = await Promise.all([
    prisma.approvalRequest.findMany({
      where: { maker: userId, status: "pending", entityType: query.entityType },
      include: { decisions: { orderBy: { createdAt: "asc" } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.approvalRequest.findMany({
      where: { maker: userId, status: { not: "pending" }, decidedAt: { gte: since }, entityType: query.entityType },
      include: { decisions: { orderBy: { createdAt: "asc" } } },
      orderBy: { decidedAt: "desc" },
      take: 100,
    }),
  ]);
  const rows = [...pending, ...recent];
  if (rows.length === 0) return { approvalRequests: [] };

  const [subjects, actors, alreadyDecided] = await Promise.all([
    resolveSubjectsForRows(prisma, rows),
    resolveActorsForRows(prisma, rows),
    viewerDecidedSet(userId, rows.map((r) => r.id)),
  ]);

  return {
    approvalRequests: rows.map((row) => {
      const definition = getApprovalAction(row.entityType, row.action);
      const canRead = canReadRequestContents(roles, row, definition);
      return {
        ...toDTO(row, definition, { id: userId, roles }, { subject: subjects.get(row.id) ?? NULL_APPROVAL_SUBJECT, actors, viewerAlreadyDecided: alreadyDecided.has(row.id), list: true }),
        decisions: row.decisions.map((d) => shapeDecision(d, canRead, actors)),
      };
    }),
  };
}

/**
 * Visibility for a single request's detail: the maker (to track their own request), anyone
 * currently eligible to approve it (same rule as the list above), or a super_admin
 * (organization-wide oversight — the one role that sits above every other admin role in this
 * codebase's ROLES list). Everyone else gets a 404, not a 403 — same anti-enumeration
 * convention as every other ownership-scoped read in this codebase (e.g. KYC's C2): a request
 * an admin has no business seeing should look identical to one that doesn't exist.
 */
export async function getApprovalRequestDetail(userId: string, roles: string[], requestId: string) {
  const row = await prisma.approvalRequest.findUnique({
    where: { id: requestId },
    include: { decisions: { orderBy: { createdAt: "asc" } } },
  });
  if (!row) throw new NotFoundError("Approval request");

  const callerIsMaker = isMaker(row, userId);
  const isSuperAdmin = holdsSuperAdmin(roles);
  const isEligibleApprover = hasApproverRole(row, roles);
  if (!callerIsMaker && !isSuperAdmin && !isEligibleApprover) {
    throw new NotFoundError("Approval request");
  }

  const definition = getApprovalAction(row.entityType, row.action);
  const canRead = canReadRequestContents(roles, row, definition);
  const viewerAlreadyDecided = (await viewerDecidedSet(userId, [row.id])).has(row.id);
  const reveal = canRead && (computeViewerDecision(row, definition, userId, roles, viewerAlreadyDecided).viewerCanDecide || callerIsMaker);
  const description = canRead && definition?.describe ? await definition.describe(row.entityId, row.payload, { reveal }) : null;

  const subject = (await resolveSubjectsForRows(prisma, [row])).get(row.id) ?? NULL_APPROVAL_SUBJECT;
  const actors = await resolveActorsForRows(prisma, [row]);
  const approvalRequest = toDTO(row, definition, { id: userId, roles }, { subject, actors, viewerAlreadyDecided, detail: true });

  return {
    approvalRequest,
    description,
    decisions: row.decisions.map((d) => shapeDecision(d, canRead, actors)),
  };
}

/** Whether this viewer may decide the request, or raised it: the people who may see the whole account
 * number of an account an admin typed into a refund (the same predicates `viewerCanDecide` is built from). */
export async function viewerCanDecideOrRaised(userId: string, roles: string[], requestId: string): Promise<boolean> {
  const row = await prisma.approvalRequest.findUnique({ where: { id: requestId } });
  if (!row) return false;
  if (isMaker(row, userId)) return true;
  const alreadyDecided = (await viewerDecidedSet(userId, [row.id])).has(row.id);
  return computeViewerDecision(row, getApprovalAction(row.entityType, row.action), userId, roles, alreadyDecided).viewerCanDecide;
}

function shapeDecision(
  d: {
    id: string;
    decidedBy: string;
    decision: "approved" | "rejected";
    remarks: string | null;
    ip: string | null;
    userAgent: string | null;
    createdAt: Date;
  },
  canRead: boolean,
  actors: Map<string, ActorRef>,
) {
  return {
    id: d.id,
    decidedBy: actorOf(d.decidedBy, actors)!,
    decision: d.decision,
    // A decider's written reason can quote the very details the request is about, so it is
    // withheld from anyone who can't read the request's contents (see canReadRequestContents).
    remarks: canRead ? d.remarks : null,
    ip: d.ip,
    userAgent: d.userAgent,
    createdAt: d.createdAt.toISOString(),
  };
}

/**
 * "Approval requests already decided, with who decided, when, and the reason where one was given.
 * Pending-only is not an audit trail." Unlike listPendingApprovalsFor (which is scoped to what ONE
 * caller is eligible to act on), this is a system-wide audit view: any admin who reaches this route
 * sees every decided request, not just ones it/they could have acted on. Includes the full decision
 * trail per request so a caller can see who decided and why without a second round trip per row; a
 * withdrawn request is listed as withdrawn, never as rejected.
 *
 * "Any admin sees every request" applies to THAT a request happened — its type, who raised and
 * decided it, how, and when — not to what it was about. A request's contents (payload, remarks,
 * amount, and each decider's remarks) are shown only to a viewer who could read the same
 * information through the owning module's own endpoints: see canReadRequestContents.
 */
export async function listDecidedApprovals(userId: string, roles: string[], query: ListDecidedApprovalsQueryInput) {
  const where: Prisma.ApprovalRequestWhereInput = {
    status: query.status ? query.status : { in: ["approved", "rejected", "withdrawn"] },
    entityType: query.entityType,
  };

  let rows: Prisma.ApprovalRequestGetPayload<{ include: { decisions: true } }>[];
  let total: number;
  if (query.rfid !== undefined) {
    // A request's investor is only known once its subject is resolved (per action type), so an RFID
    // filter resolves every decided request first, filters, and pages the matches in memory.
    const candidates = await prisma.approvalRequest.findMany({ where, orderBy: { decidedAt: "desc" } });
    const matching = await onlyAboutRfid(roles, candidates, query.rfid);
    total = matching.length;
    const pageIds = matching.slice((query.page - 1) * query.pageSize, query.page * query.pageSize).map((r) => r.id);
    const pageRows = pageIds.length
      ? await prisma.approvalRequest.findMany({ where: { id: { in: pageIds } }, include: { decisions: { orderBy: { createdAt: "asc" } } } })
      : [];
    const byId = new Map(pageRows.map((r) => [r.id, r]));
    rows = pageIds.map((id) => byId.get(id)!);
  } else {
    [rows, total] = await Promise.all([
      prisma.approvalRequest.findMany({
        where,
        include: { decisions: { orderBy: { createdAt: "asc" } } },
        orderBy: { decidedAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      prisma.approvalRequest.count({ where }),
    ]);
  }

  // Every row here is already decided, so viewerCanDecide is always false — but still resolved
  // through the one shared predicate, not a hardcoded false, so a future status added to this query
  // can't silently go stale.
  const [subjects, actors, alreadyDecided] = await Promise.all([
    resolveSubjectsForRows(prisma, rows),
    resolveActorsForRows(prisma, rows),
    viewerDecidedSet(userId, rows.map((r) => r.id)),
  ]);

  return {
    approvalRequests: rows.map((row) => {
      const definition = getApprovalAction(row.entityType, row.action);
      const canRead = canReadRequestContents(roles, row, definition);
      return {
        ...toDTO(row, definition, { id: userId, roles }, { subject: subjects.get(row.id) ?? NULL_APPROVAL_SUBJECT, actors, viewerAlreadyDecided: alreadyDecided.has(row.id), list: true }),
        decisions: row.decisions.map((d) => shapeDecision(d, canRead, actors)),
      };
    }),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * Describe an approval action TYPE (static registry metadata), not one specific request's payload.
 * Generic over every registered action type (registry.ts's listApprovalActions) — works for every
 * action automatically, with no per-action code required beyond setting the static `summary`
 * string at registration.
 */
export function listApprovalActionDescriptions() {
  return listApprovalActions().map((definition) => ({
    entityType: definition.entityType,
    action: definition.action,
    summary: definition.summary ?? null,
    raiserRoles: definition.raiserRoles,
    approverRoles: definition.approverRoles,
    requiredApprovals: 1,
    canBeWithdrawn: Boolean(definition.onWithdrawn),
    threshold: definition.threshold
      ? {
          amount: definition.threshold.amount.toString(),
          approverRoles: definition.threshold.approverRoles,
          requiredApprovals: definition.threshold.requiredApprovals ?? 1,
        }
      : null,
  }));
}

/**
 * Who may see a request's CONTENTS (payload, remarks, requested amount, the decisions' remarks,
 * and the per-request description). The approvals routes are open to every admin role, but what a
 * request carries is whatever the owning module put in it — a bank account, a deposit amount, an
 * investment reference — and a role that is turned away from that module's own endpoints must
 * not be able to read the same thing back out through here.
 *
 * The rule is derived from the action's own registration rather than kept as a second list: you
 * can read a request's contents if you could raise it or decide it (including the roles
 * snapshotted on the request, since a threshold can widen who decides), or you are a super_admin
 * (the organisation-wide oversight role, which every module's own endpoints admit). A request
 * whose action is no longer registered has no roles to derive this from, so only a super_admin
 * reads it. Everything else about the request (type, status, who made and decided it, dates)
 * stays visible — that is the audit trail.
 */
function canReadRequestContents(
  viewerRoles: string[],
  row: { approverRoles: string[] },
  definition: ApprovalActionDefinition | undefined,
): boolean {
  if (holdsSuperAdmin(viewerRoles)) return true;
  if (!definition) return false;
  const allowed = new Set([
    ...definition.raiserRoles,
    ...definition.approverRoles,
    ...(definition.threshold?.approverRoles ?? []),
    ...row.approverRoles,
  ]);
  return viewerRoles.some((r) => allowed.has(r));
}

interface DtoContext {
  subject: ApprovalSubject;
  actors: Map<string, ActorRef>;
  viewerAlreadyDecided: boolean;
  /** A list view (pending list, history, "mine"): a retired action's payload is shown redacted
   * there — never a full account number in any list. The single-request detail is unredacted. */
  list?: boolean;
  /** The single request's detail: a payload may show what lists never do (`redactPayload`'s `reveal`) to a
   * viewer who can decide the request or raised it. */
  detail?: boolean;
}

function toDTO(
  row: {
    id: string;
    entityType: ApprovalEntityType;
    entityId: string;
    action: string;
    maker: string | null;
    checker: string | null;
    status: ApprovalStatus;
    threshold: Prisma.Decimal | string | null;
    remarks: string | null;
    createdAt: Date;
    decidedAt: Date | null;
    payload: unknown;
    requestedAmount: Prisma.Decimal | string | null;
    requiredApprovals: number;
    approverRoles: string[];
    executedAt: Date | null;
    directBySuperAdmin: boolean;
    withdrawnBy: string | null;
    withdrawalReason: string | null;
  },
  definition: ApprovalActionDefinition | undefined,
  viewer: { id: string; roles: string[] },
  ctx: DtoContext,
) {
  const canRead = canReadRequestContents(viewer.roles, row, definition);
  const viewerDecision = computeViewerDecision(row, definition, viewer.id, viewer.roles, ctx.viewerAlreadyDecided);
  const redact = definition?.redactPayload ?? (ctx.list ? getRetiredApprovalAction(row.entityType, row.action)?.redactPayload : undefined);
  const reveal = Boolean(ctx.detail) && canRead && (viewerDecision.viewerCanDecide || isMaker(row, viewer.id));
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    action: row.action,
    maker: actorOf(row.maker, ctx.actors),
    checker: actorOf(row.checker, ctx.actors),
    status: row.status,
    directBySuperAdmin: row.directBySuperAdmin,
    withdrawal:
      row.status === "withdrawn"
        ? { by: actorOf(row.withdrawnBy, ctx.actors), reason: canRead ? row.withdrawalReason : null, at: row.decidedAt ? row.decidedAt.toISOString() : null }
        : null,
    threshold: row.threshold === null ? null : row.threshold.toString(),
    remarks: canRead ? row.remarks : null,
    payload: canRead ? (redact ? redact(row.payload, { reveal }) : row.payload) : null,
    requestedAmount: canRead && row.requestedAmount !== null ? row.requestedAmount.toString() : null,
    // Content, same tier as payload/remarks/requestedAmount above — nulled wholesale for a
    // viewer who couldn't read this request through the owning module's own endpoints either.
    subject: canRead ? ctx.subject : NULL_APPROVAL_SUBJECT,
    viewerCanDecide: viewerDecision.viewerCanDecide,
    viewerCannotDecideReason: viewerDecision.viewerCannotDecideReason,
    viewerCanWithdraw: viewerDecision.viewerCanWithdraw,
    // The same condition decide() enforces: only the super admin approving an action that moves money must send X-Step-Up-Code.
    movesMoney: definition?.movesMoney ?? false,
    viewerNeedsStepUp: viewerDecision.viewerCanDecide && holdsSuperAdmin(viewer.roles) && definition !== undefined && needsSuperAdminStepUp(definition),
    requiredApprovals: row.requiredApprovals,
    approverRoles: row.approverRoles,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    executedAt: row.executedAt ? row.executedAt.toISOString() : null,
    registered: definition !== undefined,
    contentRedacted: !canRead,
  };
}

export type { ApprovalExecutionResult };
