import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";
import { randomUUID } from "node:crypto";

// ledger_transactions and ledger_postings are append-only in the database (migration 20261022101400_ledger_append_only): a booking is corrected by
// a new entry, never edited or deleted, whoever tries.

async function oneTransaction() {
  return postLedgerTransaction({
    idempotencyKey: uniqueIdempotencyKey("append-only"),
    type: "test_entry",
    sourceType: "manual",
    sourceId: randomUUID(),
    postings: [
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "debit", amount: "10.00" },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "credit", amount: "10.00" },
    ],
  });
}

describe("the ledger is append-only", () => {
  it("refuses to update or delete a transaction", async () => {
    const { transaction } = await oneTransaction();
    await expect(prisma.$executeRaw`UPDATE ledger_transactions SET remarks = 'edited' WHERE id = ${transaction.id}::uuid`).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`DELETE FROM ledger_transactions WHERE id = ${transaction.id}::uuid`).rejects.toThrow(/append-only/);
    expect((await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: transaction.id } })).remarks).toBeNull();
  });

  it("refuses to update or delete a posting, even one that would leave its transaction balanced", async () => {
    const { transaction, postings } = await oneTransaction();
    await expect(prisma.$executeRaw`UPDATE ledger_postings SET amount = 20.00 WHERE transaction_id = ${transaction.id}::uuid`).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`DELETE FROM ledger_postings WHERE id = ${postings[0].id}::uuid`).rejects.toThrow(/append-only/);
    expect(await prisma.ledgerPosting.count({ where: { transactionId: transaction.id } })).toBe(2);
    expect((await prisma.ledgerPosting.findMany({ where: { transactionId: transaction.id } })).every((p) => p.amount.toFixed(2) === "10.00")).toBe(true);
  });
});
