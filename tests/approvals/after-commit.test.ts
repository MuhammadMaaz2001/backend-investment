import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT } from "../../src/approvals/registry";
import { raiseApprovalRequest, runAfterCommit } from "../../src/approvals/service";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";

// The generic afterCommit hook of the approvals framework: an action's execute() may hand back work that must
// happen only once its transaction has COMMITTED. Tested on its own with throwaway actions - no real action is
// involved, and an action that returns none behaves exactly as before.

const MARKER = "after_commit_probe";

function register(options: { afterCommit?: (seen: { committed: boolean | null }) => Promise<void>; throwAfterExecute?: boolean; omitHook?: boolean; unbalancedAtCommit?: boolean }) {
  const action = `after_commit_${randomUUID()}`;
  const seen = { calls: 0, rowVisibleToHook: null as boolean | null };
  registerApprovalAction({
    allowGenericRaise: true,
    entityType: "ledger_adjustment",
    action,
    movesMoney: false,
    raiserRoles: ["admin", "super_admin"],
    approverRoles: ["admin", "super_admin"],
    resolveSubjects: async (_db, entries) => new Map(entries.map((e) => [e.key, NULL_APPROVAL_SUBJECT])),
    execute: async (tx, ctx) => {
      // The effect of execute(): a row only a committed transaction leaves behind.
      await tx.auditLog.create({ data: { actor: "00000000-0000-0000-0000-000000000009", action: MARKER, entity: "probe", entityId: ctx.entityId, createdAt: new Date() } });
      if (options.throwAfterExecute) throw new Error("execute failed");
      if (options.unbalancedAtCommit) {
        // execute() returns normally, but leaves an unbalanced ledger transaction: the database's deferred balance
        // check refuses the COMMIT itself, after execute() (and the hook it hands back) have both happened.
        const account = await tx.ledgerAccount.create({ data: { ownerType: "platform", ownerId: "00000000-0000-0000-0000-000000000000", accountType: "suspense", currency: "USD" } });
        const t = await tx.ledgerTransaction.create({ data: { type: "probe", idempotencyKey: randomUUID(), transactionDate: new Date(), createdAt: new Date() } });
        await tx.ledgerPosting.create({ data: { transactionId: t.id, accountId: account.id, direction: "debit", amount: "1.00", createdAt: new Date() } });
      }
      if (options.omitHook) return;
      return {
        afterCommit: async () => {
          seen.calls += 1;
          // By now the transaction has committed: what execute() wrote is visible to a fresh connection.
          seen.rowVisibleToHook = (await prisma.auditLog.count({ where: { action: MARKER, entityId: ctx.entityId } })) === 1;
          if (options.afterCommit) await options.afterCommit({ committed: seen.rowVisibleToHook });
        },
      };
    },
  });
  return { action, seen };
}

const raiseAs = (admin: TestAdmin, action: string, entityId: string) => request(app).post("/admin/approvals").set(admin.headers).send({ entityType: "ledger_adjustment", action, entityId });

describe("an action's afterCommit work", () => {
  it("runs exactly once, after the deciding transaction has committed, and never when the request is only raised", async () => {
    const { action, seen } = register({});
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const entityId = randomUUID();
    const raised = await raiseAs(maker, action, entityId);
    expect(raised.status).toBe(201);
    expect(seen.calls).toBe(0);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(seen.calls).toBe(1);
    expect(seen.rowVisibleToHook).toBe(true);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(409); // already decided: not run again
    expect(seen.calls).toBe(1);
  });

  it("is not run for a rejection", async () => {
    const { action, seen } = register({});
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const raised = await raiseAs(maker, action, randomUUID());
    expect((await rejectRequest(checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(seen.calls).toBe(0);
  });

  it("is not run when execute() throws, and the whole decision rolls back", async () => {
    const { action, seen } = register({ throwAfterExecute: true });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const entityId = randomUUID();
    const raised = await raiseAs(maker, action, entityId);
    expect((await approveRequest(checker, raised.body.approvalRequest.id)).status).toBe(500);
    expect(seen.calls).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: MARKER, entityId } })).toBe(0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } })).status).toBe("pending");
  });

  it("is not run when the transaction fails to COMMIT after execute() returned, and nothing it wrote survives", async () => {
    const { action, seen } = register({ unbalancedAtCommit: true });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const entityId = randomUUID();
    const raised = await raiseAs(maker, action, entityId);
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(500);
    expect(seen.calls).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: MARKER, entityId } })).toBe(0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } })).status).toBe("pending");
  });

  it("a failure in it never undoes the decision: the request is approved, the error is logged, the caller gets its answer", async () => {
    const { action, seen } = register({ afterCommit: async () => { throw new Error("queue unreachable"); } });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const raised = await raiseAs(maker, action, randomUUID());
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(200);
    expect(res.body.approvalRequest.status).toBe("approved");
    expect(seen.calls).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("after-commit work failed"), "queue unreachable");
    log.mockRestore();
  });

  it("the super admin's direct path runs it too, once, after the raise committed", async () => {
    const { action, seen } = register({});
    const sup = await createAdminWith(["super_admin"]);
    const raised = await raiseAs(sup, action, randomUUID());
    expect(raised.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(seen.calls).toBe(1);
    expect(seen.rowVisibleToHook).toBe(true);
  });

  it("a super admin deciding someone else's pending request runs it once as well", async () => {
    const { action, seen } = register({});
    const maker = await createAdminWith(["admin"]);
    const sup = await createAdminWith(["super_admin"]);
    const raised = await raiseAs(maker, action, randomUUID());
    expect((await approveRequest(sup, raised.body.approvalRequest.id)).status).toBe(200);
    expect(seen.calls).toBe(1);
  });

  it("raiseApprovalRequestInTx hands a caller that owns the transaction the work instead of running it; the wrapper runs it after commit", async () => {
    const { action, seen } = register({});
    const sup = await createAdminWith(["super_admin"]);
    const { raiseApprovalRequestInTx } = await import("../../src/approvals/service");
    const out = await prisma.$transaction((tx) => raiseApprovalRequestInTx(tx, sup.user.id, sup.roles, { entityType: "ledger_adjustment", action, entityId: randomUUID() }));
    expect(seen.calls).toBe(0); // not run inside the caller's transaction
    expect(typeof out.afterCommit).toBe("function");
    await runAfterCommit(out.afterCommit);
    expect(seen.calls).toBe(1);

    const second = register({});
    await raiseApprovalRequest(sup.user.id, sup.roles, { entityType: "ledger_adjustment", action: second.action, entityId: randomUUID() });
    expect(second.seen.calls).toBe(1);
  });

  it("an action that returns no hook behaves exactly as before, and runAfterCommit(undefined) is a no-op", async () => {
    const { action, seen } = register({ omitHook: true });
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    const entityId = randomUUID();
    const raised = await raiseAs(maker, action, entityId);
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: MARKER, entityId } })).toBe(1);
    expect(seen.calls).toBe(0);
    await expect(runAfterCommit(undefined)).resolves.toBeUndefined();
  });
});
