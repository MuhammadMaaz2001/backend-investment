import { randomUUID } from "node:crypto";
import type { ApprovalEntityType } from "../../src/generated/prisma/client";
import { prisma } from "../../src/lib/prisma";
import {
  NULL_APPROVAL_SUBJECT,
  registerApprovalAction,
  type ApprovalActionDefinition,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
  type ApprovalThresholdRule,
} from "../../src/approvals/registry";

/**
 * Test-only action definitions for approvals/*.test.ts. No real action is registered by the
 * running app yet (investment activation / refunds are a later task) — these stand in for
 * "an action module registers itself" exactly the way a real one would (see registry.ts's
 * doc comment), with a DB-observable side effect (an audit_logs row) instead of a real
 * business mutation, so tests can assert "executed exactly once" against real committed rows,
 * not a JS-level flag that wouldn't roll back with the transaction.
 */

export const TEST_ACTION_MARKER = "test_action_executed";

export interface RegisterTestActionOptions {
  entityType?: ApprovalEntityType;
  raiserRoles: string[];
  approverRoles: string[];
  /** Defaults to false; true makes the super admin need a step-up code to take it directly over HTTP. */
  movesMoney?: boolean;
  /** Defaults to true here, because these tests raise through the generic route; false proves the route refuses an action that has not opted in. */
  allowGenericRaise?: boolean;
  threshold?: ApprovalThresholdRule;
  /** Every execute() call throws — for proving a throwing action leaves nothing executed. */
  throwOnExecute?: boolean;
  computeFingerprint?: ApprovalActionDefinition["computeFingerprint"];
  describe?: ApprovalActionDefinition["describe"];
  summary?: ApprovalActionDefinition["summary"];
  resolveSubjects?: ApprovalActionDefinition["resolveSubjects"];
  raiseNotificationType?: ApprovalActionDefinition["raiseNotificationType"];
}

/** Every throwaway test action resolves to no subject at all by default (there's no real
 * investor/investment behind a randomUUID() entityId) — tests that care about subject resolution
 * pass their own `resolveSubjects` instead. */
async function resolveNullSubjects(_db: unknown, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  return new Map(entries.map((e) => [e.key, NULL_APPROVAL_SUBJECT]));
}

export function registerTestApprovalAction(options: RegisterTestActionOptions): { entityType: ApprovalEntityType; action: string } {
  const entityType: ApprovalEntityType = options.entityType ?? "ledger_adjustment";
  const action = `test_action_${randomUUID()}`;

  registerApprovalAction({
    entityType,
    action,
    summary: options.summary,
    movesMoney: options.movesMoney ?? false,
    allowGenericRaise: options.allowGenericRaise ?? true,
    raiserRoles: options.raiserRoles,
    approverRoles: options.approverRoles,
    threshold: options.threshold,
    computeFingerprint: options.computeFingerprint,
    describe: options.describe,
    resolveSubjects: options.resolveSubjects ?? resolveNullSubjects,
    raiseNotificationType: options.raiseNotificationType,
    execute: async (tx, ctx) => {
      if (options.throwOnExecute) {
        throw new Error("intentional test failure — execute() always throws for this action");
      }
      await tx.auditLog.create({
        data: {
          // audit_logs.actor is a real @db.Uuid column, not a free string — a placeholder
          // UUID (not tied to any real user) stands in for "the system ran this", since
          // execute()'s context doesn't carry the checker's id.
          actor: randomUUID(),
          action: TEST_ACTION_MARKER,
          entity: "test_action",
          entityId: ctx.entityId,
          details: JSON.stringify({
            requestId: ctx.requestId,
            payload: ctx.payload,
            requestedAmount: ctx.requestedAmount?.toString() ?? null,
          }),
          createdAt: new Date(),
        },
      });
    },
  });

  return { entityType, action };
}

/** How many times the given entityId's test action has actually executed, read straight from
 * the (transactional, rolled-back-on-throw) audit_logs table — never a JS-level counter. */
export async function countTestExecutions(entityId: string): Promise<number> {
  return prisma.auditLog.count({ where: { action: TEST_ACTION_MARKER, entity: "test_action", entityId } });
}

// REFUND example — matches Slice 3, 6.8a's decided role rule exactly (finance_admin, admin or
// super_admin may raise; only admin or super_admin may approve; finance_admin never approves).
// See CLAUDE.md's approvals entry and tests/approvals/refund-example.test.ts.
export function registerRefundExampleAction(overrides: Partial<RegisterTestActionOptions> = {}) {
  return registerTestApprovalAction({
    entityType: "refund",
    raiserRoles: ["finance_admin", "admin", "super_admin"],
    approverRoles: ["admin", "super_admin"],
    ...overrides,
  });
}
