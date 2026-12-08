import { prisma } from "../lib/prisma";
import type { LedgerPosting, LedgerTransaction } from "../generated/prisma/client";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import type { ListLedgerTransactionsQueryInput } from "./adminSchema";

// Admin-facing ledger read (item 3) — see adminSchema.ts's header comment for why this is a
// generic (sourceType, sourceId) route rather than nested under /admin/investments. Read-only:
// every function here is a plain Prisma read (findMany/count) — nothing writes a posting, and
// nothing here even COULD, since ledger.service.postTransaction is the only writer in this
// codebase (tests/ledger/single-writer-guard.test.ts enforces this at the file-scan level, and
// this file contains no matching write call).

type PostingWithAccount = LedgerPosting & {
  account: { id: string; ownerType: string; ownerId: string; accountType: string; currency: string };
};

function shapeTransaction(row: LedgerTransaction & { postings: PostingWithAccount[] }, actors: Map<string, ActorRef>) {
  return {
    id: row.id,
    type: row.type,
    reference: row.reference,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    maker: actorOf(row.maker, actors),
    checker: actorOf(row.checker, actors),
    transactionDate: row.transactionDate.toISOString(),
    remarks: row.remarks,
    createdAt: row.createdAt.toISOString(),
    postings: row.postings.map((p) => ({
      id: p.id,
      direction: p.direction,
      amount: p.amount.toFixed(2),
      account: {
        id: p.account.id,
        ownerType: p.account.ownerType,
        ownerId: p.account.ownerId,
        accountType: p.account.accountType,
        currency: p.account.currency,
      },
      createdAt: p.createdAt.toISOString(),
    })),
  };
}

/** Every ledger transaction posted against one (sourceType, sourceId) pair, oldest first — "so
 * an admin can see exactly where the money went." Same "oldest first, full paper trail" framing
 * as accounts.ts's listAccountPostings, just keyed by source instead of by account: a single
 * investment/payout/withdrawal typically only ever has a handful of transactions against it
 * (deposit_received, an activation, maybe a shortfall/overpayment correction, a reversal), so
 * this reads all of them rather than paginating — unlike the multi-hundred-row admin lists
 * elsewhere in this API (payments' reconciliation queue, KYC's compliance queue), which do. */
export async function listLedgerTransactionsForSource(query: ListLedgerTransactionsQueryInput) {
  const where = { sourceType: query.sourceType, sourceId: query.sourceId };

  const [rows, total] = await Promise.all([
    prisma.ledgerTransaction.findMany({
      where,
      include: { postings: { include: { account: true }, orderBy: { createdAt: "asc" } } },
      orderBy: { transactionDate: "asc" },
    }),
    prisma.ledgerTransaction.count({ where }),
  ]);

  const actors = await resolveActors(prisma, rows.flatMap((r) => [r.maker, r.checker]));
  return { transactions: rows.map((r) => shapeTransaction(r, actors)), total };
}
