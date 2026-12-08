import { describe, expect, it } from "vitest";
import { Client } from "pg";
import { prisma } from "../../src/lib/prisma";
import { DB_SESSION_OPTIONS, PG_UTC_TYPES } from "../../src/lib/dbSession";
import { scrubRefundApprovalPayloads } from "../../scripts/lib/encryptFields";
import { approveRequest, createAdminWith, createUnmatchedDeposit, raiseRefund, reconciliationRefundBody } from "../factories/refunds";

// A refund approval raised before the account number was kept out of its payload is rewritten to the new shape, with one audit entry
// per request naming only its id. Pending ones keep working: nothing about approving them reads the payload.

const IBAN = "GB82WEST12345698765432";
const typedAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: IBAN, accountNumber: "12345698765432", routingNumber: "40-47-84", swiftBic: "BARCGB22" };

async function withPg<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL, options: DB_SESSION_OPTIONS, types: PG_UTC_TYPES }); // as the CLI connects
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

/** Puts the request back the way it was before: the whole destination inside its payload. */
async function makeLegacy(refundId: string, requestId: string) {
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
  const request = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
  const { accountReference: _a, destinationFingerprint: _f, ...rest } = request.payload as Record<string, unknown>;
  await prisma.$executeRawUnsafe(`UPDATE approval_requests SET payload = $1::jsonb WHERE id = $2::uuid`, JSON.stringify({ ...rest, destination: refund.destination }), requestId);
}

describe("rewriting old refund approval payloads", () => {
  it("rewrites pending and decided requests, audits each by request id, changes nothing on a dry run, and is idempotent", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const decider = await createAdminWith(["admin"]);
    const first = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const second = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const decided = await raiseRefund(maker, reconciliationRefundBody(first.reconciliation.id, { bankAccount: typedAccount }));
    const pending = await raiseRefund(maker, reconciliationRefundBody(second.reconciliation.id, { bankAccount: typedAccount }));
    expect((await approveRequest(decider, decided.body.approvalRequestId)).status).toBe(200);
    await makeLegacy(decided.body.refund.id, decided.body.approvalRequestId);
    await makeLegacy(pending.body.refund.id, pending.body.approvalRequestId);
    expect(JSON.stringify((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.body.approvalRequestId } })).payload)).toContain(IBAN);

    const dry = await withPg((db) => scrubRefundApprovalPayloads(db, { dryRun: true }));
    expect(dry).toEqual({ found: 2, rewritten: 0, failed: 0 });
    expect(await prisma.auditLog.count({ where: { action: "approval_payload_redacted" } })).toBe(0);

    const real = await withPg((db) => scrubRefundApprovalPayloads(db));
    expect(real).toEqual({ found: 2, rewritten: 2, failed: 0 });
    for (const id of [decided.body.approvalRequestId, pending.body.approvalRequestId]) {
      const stored = (await prisma.approvalRequest.findUniqueOrThrow({ where: { id } })).payload as Record<string, unknown>;
      expect(JSON.stringify(stored)).not.toContain(IBAN);
      expect(stored.destination).toBeUndefined();
      expect(stored.accountReference).toBe("••••5432");
      expect(stored.destinationFingerprint).toMatch(/^bi1\.[0-9a-f]{64}$/);
    }
    const audits = await prisma.auditLog.findMany({ where: { action: "approval_payload_redacted" } });
    expect(audits.map((a) => a.entityId).sort()).toEqual([decided.body.approvalRequestId, pending.body.approvalRequestId].sort());
    expect(audits.every((a) => a.entity === "approval_request" && a.details === null && a.actor === null)).toBe(true);

    expect(await withPg((db) => scrubRefundApprovalPayloads(db))).toEqual({ found: 0, rewritten: 0, failed: 0 });
    expect(await prisma.auditLog.count({ where: { action: "approval_payload_redacted" } })).toBe(2);

    // The pending one is still decided and executed as usual: the approval never read its payload.
    expect((await approveRequest(decider, pending.body.approvalRequestId)).status).toBe(200);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: pending.body.refund.id } })).status).not.toBe("pending_approval");
  });

  it("a request in the old shape is never read with the number in it", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const decider = await createAdminWith(["admin"]);
    const { reconciliation } = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const raised = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: typedAccount }));
    await makeLegacy(raised.body.refund.id, raised.body.approvalRequestId);
    const { default: request } = await import("supertest");
    const { app } = await import("../../src/app");
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequestId}`).set(decider.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.approvalRequest.payload.destination).toBeUndefined();
    expect(detail.body.approvalRequest.payload.accountReference).toBe("••••5432");
    expect(detail.body.description.destination.iban).toBe(IBAN); // the reveal still comes from the refund row
  });
});
