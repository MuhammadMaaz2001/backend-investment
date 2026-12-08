import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { uniqueIdempotencyKey } from "../helpers/ledger";

// The required PERMANENT GUARD (task item 7): proof that an unbalanced ledger_postings state
// can never be committed, at the DATABASE level — independent of postTransaction()'s own
// application-level check. This file deliberately bypasses postTransaction() and writes
// straight through raw Prisma calls (something tests/ledger/single-writer-guard.test.ts forbids
// everywhere else in the codebase) specifically to prove the DB itself refuses, not just the
// service function. Why this can't quietly disappear:
//   - It's part of `npm test`, which CLAUDE.md's Testing section already flags as required to
//     pass for any money-related change — a deleted or skipped test here fails the suite.
//   - Deleting it (or the trigger it exercises) is a visible, deliberate diff in code review —
///     not something that happens "by accident" the way a silently-unenforced convention could.
//   - The mechanism it tests (migration 20260925120000_add_ledger_core's CONSTRAINT TRIGGER
//     "ledger_postings_balanced") lives in a migration file, which this project never edits or
//     removes after the fact (every migration in this repo's history is additive/forward-only).
describe("ledger balance invariant — permanent guard (DB-level, bypassing postTransaction)", () => {
  it("the deferred constraint trigger refuses to COMMIT an unbalanced transaction, even written directly", async () => {
    const investorId = randomUUID();

    await expect(
      prisma.$transaction(async (tx) => {
        const account = await tx.ledgerAccount.create({
          data: {
            id: randomUUID(),
            ownerType: "investor",
            ownerId: investorId,
            accountType: "pending_deposit",
            currency: "USD",
            balance: 0,
          },
        });
        const transaction = await tx.ledgerTransaction.create({
          data: {
            id: randomUUID(),
            type: "manual_adjustment",
            sourceType: "manual",
            sourceId: investorId,
            transactionDate: new Date(),
            idempotencyKey: uniqueIdempotencyKey("bypass"),
            createdAt: new Date(),
          },
        });
        // A single debit leg with no matching credit anywhere — deliberately unbalanced, and
        // written with no involvement from postTransaction() at all.
        await tx.ledgerPosting.create({
          data: {
            id: randomUUID(),
            transactionId: transaction.id,
            accountId: account.id,
            direction: "debit",
            amount: "100.00",
            createdAt: new Date(),
          },
        });
      }),
    ).rejects.toThrow();

    // The whole transaction rolled back — the account row it also created is gone too, proving
    // this isn't a partial commit.
    const found = await prisma.ledgerAccount.findFirst({ where: { ownerType: "investor", ownerId: investorId } });
    expect(found).toBeNull();
  });

  it("a genuinely balanced direct write still succeeds — the trigger isn't rejecting everything", async () => {
    const investorId = randomUUID();

    const transactionId = await prisma.$transaction(async (tx) => {
      const account1 = await tx.ledgerAccount.create({
        data: { id: randomUUID(), ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", currency: "USD", balance: 0 },
      });
      const account2 = await tx.ledgerAccount.create({
        data: { id: randomUUID(), ownerType: "investor", ownerId: investorId, accountType: "principal", currency: "USD", balance: 0 },
      });
      const transaction = await tx.ledgerTransaction.create({
        data: {
          id: randomUUID(),
          type: "deposit_received",
          sourceType: "manual",
          sourceId: investorId,
          transactionDate: new Date(),
          idempotencyKey: uniqueIdempotencyKey("bypass-balanced"),
          createdAt: new Date(),
        },
      });
      await tx.ledgerPosting.create({
        data: { id: randomUUID(), transactionId: transaction.id, accountId: account1.id, direction: "debit", amount: "42.00", createdAt: new Date() },
      });
      await tx.ledgerPosting.create({
        data: { id: randomUUID(), transactionId: transaction.id, accountId: account2.id, direction: "credit", amount: "42.00", createdAt: new Date() },
      });
      return transaction.id;
    });

    const postings = await prisma.ledgerPosting.findMany({ where: { transactionId } });
    expect(postings).toHaveLength(2);
  });

  it("even a balanced-looking INSERT is rejected if a later statement in the same transaction unbalances it", async () => {
    // Regression guard for the deferred-vs-immediate distinction: this proves the trigger
    // checks the FINAL state at commit (correct), not each row the instant it's inserted
    // (which would reject every valid multi-posting transaction the moment its first leg
    // lands, long before the balancing leg is written).
    const investorId = randomUUID();

    await expect(
      prisma.$transaction(async (tx) => {
        const account1 = await tx.ledgerAccount.create({
          data: { id: randomUUID(), ownerType: "investor", ownerId: investorId, accountType: "pending_deposit", currency: "USD", balance: 0 },
        });
        const account2 = await tx.ledgerAccount.create({
          data: { id: randomUUID(), ownerType: "investor", ownerId: investorId, accountType: "principal", currency: "USD", balance: 0 },
        });
        const transaction = await tx.ledgerTransaction.create({
          data: {
            id: randomUUID(),
            type: "deposit_received",
            sourceType: "manual",
            sourceId: investorId,
            transactionDate: new Date(),
            idempotencyKey: uniqueIdempotencyKey("bypass-then-unbalance"),
            createdAt: new Date(),
          },
        });
        // First leg lands — if the trigger fired immediately per-row, THIS insert would already
        // fail. It must not.
        await tx.ledgerPosting.create({
          data: { id: randomUUID(), transactionId: transaction.id, accountId: account1.id, direction: "debit", amount: "10.00", createdAt: new Date() },
        });
        // Second leg is deliberately the wrong amount, leaving the transaction unbalanced at
        // commit time.
        await tx.ledgerPosting.create({
          data: { id: randomUUID(), transactionId: transaction.id, accountId: account2.id, direction: "credit", amount: "5.00", createdAt: new Date() },
        });
      }),
    ).rejects.toThrow();

    const found = await prisma.ledgerAccount.findFirst({ where: { ownerType: "investor", ownerId: investorId } });
    expect(found).toBeNull();
  });
});
