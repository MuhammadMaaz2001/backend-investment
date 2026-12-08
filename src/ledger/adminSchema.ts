import { z } from "zod";
import { LedgerDirection, LedgerOwnerType, LedgerSourceType } from "../generated/prisma/client";
import { actorEntity } from "../lib/actors";

// ==========================================================
// Admin-facing ledger read — item 3 of the admin-investments task (see CLAUDE.md's
// admin-investments entry). A GENERIC route, not nested under /admin/investments, deliberately:
// ledger_transactions.sourceType/sourceId is already polymorphic (investment | payout |
// withdrawal | commission | distribution | manual | reconciliation — LedgerSourceType), so one
// route parameterized on (sourceType, sourceId) serves every module that will ever want "show me
// the ledger for this one thing" — payouts and withdrawals, named explicitly in the task as
// wanting the same view later, need zero new backend code when they get there: they just call
// this route with their own sourceType. Nesting it under /admin/investments/:id/ledger would
// have meant a second, payout-specific route (and a third, withdrawal-specific one) duplicating
// the exact same query shape for no benefit — admin-web's investment detail screen calls this
// route with sourceType=investment&sourceId=<id>, same as any other caller would.
//
// Read-only, same guarantee as the rest of this module: nothing in adminService.ts ever calls
// .create/.update/.delete on ledger_transactions/ledger_postings/ledger_accounts — see
// tests/ledger/single-writer-guard.test.ts, which only flags WRITE calls, so this file's plain
// findMany reads are unaffected by (and don't weaken) that guarantee.
// ==========================================================

const ledgerSourceTypeEnum = z.enum(Object.values(LedgerSourceType) as [LedgerSourceType, ...LedgerSourceType[]]);
const ledgerOwnerTypeEnum = z.enum(Object.values(LedgerOwnerType) as [LedgerOwnerType, ...LedgerOwnerType[]]);
const ledgerDirectionEnum = z.enum(Object.values(LedgerDirection) as [LedgerDirection, ...LedgerDirection[]]);

export const listLedgerTransactionsQuerySchema = z.object({
  sourceType: ledgerSourceTypeEnum,
  sourceId: z.string().uuid(),
});
export type ListLedgerTransactionsQueryInput = z.infer<typeof listLedgerTransactionsQuerySchema>;

// ---------- Response shapes ----------

const ledgerPostingAccountEntity = z.object({
  id: z.string().uuid(),
  ownerType: ledgerOwnerTypeEnum,
  ownerId: z.string().uuid(),
  accountType: z.string(),
  currency: z.string(),
});

const ledgerPostingEntity = z.object({
  id: z.string().uuid(),
  direction: ledgerDirectionEnum,
  amount: z.string(),
  account: ledgerPostingAccountEntity,
  createdAt: z.string(),
});

export const ledgerTransactionEntity = z.object({
  id: z.string().uuid(),
  type: z.string(),
  reference: z.string().nullable(),
  sourceType: ledgerSourceTypeEnum.nullable(),
  sourceId: z.string().uuid().nullable(),
  maker: actorEntity.nullable(),
  checker: actorEntity.nullable(),
  transactionDate: z.string(),
  remarks: z.string().nullable(),
  createdAt: z.string(),
  postings: z.array(ledgerPostingEntity),
});

export const listLedgerTransactionsResponseSchema = z.object({
  transactions: z.array(ledgerTransactionEntity),
  total: z.number().int(),
}).meta({
  description:
    "Every ledger transaction posted against (sourceType, sourceId), oldest first, with its full posting set (each posting names the exact account it hit — ownerType/ownerId/accountType — and its debit/credit amount). Not paginated — a single investment/payout/withdrawal's own ledger history is naturally small (a handful of transactions), unlike the paginated admin lists elsewhere in this API.",
});
