import type { LedgerCorrection } from "../../generated/prisma/client";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../../config/constants";
import { AppError } from "../../errors/AppError";
import { actorOf, resolveActors, type ActorRef } from "../../lib/actors";
import { aumDifferenceAfter, type AumDb } from "../../dashboard/aum";
import { assessCorrection, viewCorrection, type CorrectionInput, type LegView } from "./assess";
import { BRAND } from "../../config/brand";

/** How a stored correction is read and shown: the input its checks take, its legs in words, and the review an approver is given. */

export const inputOfCorrection = (row: LedgerCorrection): CorrectionInput => ({
  debit: { ownerType: row.debitOwnerType, ownerId: row.debitOwnerId, accountType: row.debitAccountType },
  credit: { ownerType: row.creditOwnerType, ownerId: row.creditOwnerId, accountType: row.creditAccountType },
  amount: row.amount,
});

const legEntityOf = (v: LegView) => ({ side: v.side, ownerType: v.ownerType, ownerId: v.ownerId, ownerName: v.ownerName, accountType: v.accountType, accountName: v.accountName });
const reviewLegOf = (v: LegView) => ({ ...legEntityOf(v), words: v.words, balanceNow: v.balanceNow.toFixed(2), balanceAfter: v.balanceAfter.toFixed(2) });

/** The legs with their balances now and after, and the effect on the reconciliation difference. Reads only. */
export async function previewOf(db: AumDb, input: CorrectionInput) {
  const view = await viewCorrection(db, input);
  const { before, after } = await aumDifferenceAfter(
    [
      { ownerType: input.debit.ownerType, accountType: input.debit.accountType, direction: "debit", amount: input.amount },
      { ownerType: input.credit.ownerType, accountType: input.credit.accountType, direction: "credit", amount: input.amount },
    ],
    db,
  );
  return {
    amount: input.amount.toFixed(2),
    currency: PLATFORM_CURRENCY,
    debit: reviewLegOf(view.debit),
    credit: reviewLegOf(view.credit),
    aum: { differenceNow: before.toFixed(2), differenceAfter: after.toFixed(2), effect: after.minus(before).toFixed(2) },
  };
}

/** What the approver sees of a waiting correction: the preview plus, if the books have moved so it could not be posted now, why. */
export async function reviewOf(db: AumDb, row: LedgerCorrection) {
  const input = inputOfCorrection(row);
  const { debit, credit, aum } = await previewOf(db, input);
  let problem: string | null = null;
  try {
    await assessCorrection(db, input, "approve");
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    problem = err.message;
  }
  return { debit, credit, aum, problem };
}

/**
 * Rows as the admin responses show them, for `viewerId` (the admin asking: `canWithdraw` is about them). One read for the people, one for the
 * category names and one for who decided, however many rows.
 */
export async function shapeCorrections(db: AumDb, rows: LedgerCorrection[], viewerId: string) {
  const requests = await db.approvalRequest.findMany({ where: { id: { in: rows.map((r) => r.approvalRequestId) } }, select: { id: true, checker: true } });
  const checkerOf = new Map(requests.map((r) => [r.id, r.checker]));
  const [actors, categories] = await Promise.all([
    resolveActors(db, [...rows.map((r) => r.requestedBy), ...requests.map((r) => r.checker)]),
    db.category.findMany({ where: { id: { in: rows.flatMap((r) => [r.debitOwnerId, r.creditOwnerId]) } }, select: { id: true, name: true } }),
  ]);
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const leg = (side: "debit" | "credit", row: LedgerCorrection) => {
    const ownerType = side === "debit" ? row.debitOwnerType : row.creditOwnerType;
    const ownerId = side === "debit" ? row.debitOwnerId : row.creditOwnerId;
    const accountType = side === "debit" ? row.debitAccountType : row.creditAccountType;
    const ownerName = ownerType === "platform" ? BRAND.companyLabel : (categoryName.get(ownerId) ?? "Unknown category");
    return { side, ownerType, ownerId, ownerName, accountType, accountName: ownerType === "platform" ? `${BRAND.companyLabel}'s share` : `${ownerName} capital allocation` };
  };
  return rows.map((row) => shapeCorrection(row, leg("debit", row), leg("credit", row), actors, checkerOf.get(row.approvalRequestId) ?? null, viewerId));
}

function shapeCorrection(row: LedgerCorrection, debit: ReturnType<typeof legEntityOf>, credit: ReturnType<typeof legEntityOf>, actors: Map<string, ActorRef>, checker: string | null, viewerId: string) {
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    amount: row.amount.toFixed(2),
    currency: PLATFORM_CURRENCY,
    debit,
    credit,
    reason: row.reason,
    relatesTo: row.relatesTo ? row.relatesTo.toISOString().slice(0, 10) : null,
    document: { fileName: row.documentName, contentType: row.documentType, sizeBytes: row.documentSize },
    requestedBy: actorOf(row.requestedBy, actors)!,
    // Whoever made the deciding approval or rejection; null while it waits and when the maker withdrew it.
    decidedBy: actorOf(checker, actors),
    // Only the maker, and only while it waits: a decided or withdrawn correction cannot be taken back.
    canWithdraw: row.status === "pending_approval" && row.requestedBy === viewerId,
    approvalRequestId: row.approvalRequestId,
    ledgerTransactionId: row.ledgerTransactionId,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    postedAt: row.postedAt ? row.postedAt.toISOString() : null,
  };
}

/** The accounts a correction may use, as a picker needs them: the company's share, then every active category by name. Whether a category has a ledger account yet does not matter - the first correction creates it. */
export async function correctableAccounts(db: AumDb) {
  const categories = await db.category.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  return {
    accounts: [
      { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, ownerName: BRAND.companyLabel, accountType: "bricketx_share" as const, accountName: `${BRAND.companyLabel}'s share` },
      ...categories.map((c) => ({ ownerType: "category" as const, ownerId: c.id, ownerName: c.name, accountType: "category_allocation" as const, accountName: `${c.name} capital allocation` })),
    ],
  };
}
