import { NotFoundError } from "../../errors/AppError";
import { lockInvestment } from "../../payments/detach";
import { blockIf, nonZero, type DeletionBlocker, type DeletionInspection, type DeletionKindDefinition, type Tx } from "../types";

/**
 * Its envelopes first, then the investment's own locks (pool, pending activation, the row: payments/detach.ts): signing and the investor's
 * corrections lock the envelope before the investment and the profile, so taking them in the same order means no two can wait on each other.
 */
export async function lockDraftInvestment(tx: Tx, id: string): Promise<void> {
  const exists = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM investments WHERE id = ${id}::uuid`;
  if (exists.length === 0) throw new NotFoundError("Investment");
  await tx.$queryRaw`SELECT id FROM esign_envelopes WHERE investment_id = ${id}::uuid ORDER BY id FOR UPDATE`;
  await lockInvestment(tx, id);
}

/**
 * Why an investment cannot be deleted. Only an unsigned draft can: still `draft`, nothing signed, no money, no approval, not a reinvestment, no
 * support request, and nothing written about it later (statements, documents, pool history, commission). Most of these cannot exist for a draft;
 * they are checked so that a record the rules never expected is refused, never half-deleted.
 */
export async function draftInvestmentBlockers(db: Tx, id: string): Promise<DeletionBlocker[]> {
  const inv = await db.investment.findUnique({ where: { id }, select: { status: true, poolId: true, reinvestedFromInvestmentId: true } });
  if (!inv) throw new NotFoundError("Investment");
  const [completedEnvelopes, signedRecipients, fieldValues, reconciliations, refunds, ledger, approvals, reinvestmentOf, tickets, laterRecords] = await Promise.all([
    db.esignEnvelope.count({ where: { investmentId: id, status: "completed" } }),
    db.esignRecipient.count({ where: { envelope: { investmentId: id }, status: "signed" } }),
    db.esignFieldValue.count({ where: { envelope: { investmentId: id } } }),
    db.reconciliation.count({ where: { investmentId: id } }),
    db.refund.count({ where: { investmentId: id } }),
    db.ledgerTransaction.count({ where: { sourceId: id } }),
    db.approvalRequest.count({ where: { entityId: id } }),
    db.maturityRequest.count({ where: { reinvestmentInvestmentId: id } }),
    db.supportTicket.count({ where: { investmentId: id } }),
    Promise.all([
      db.document.count({ where: { investmentId: id } }),
      db.statement.count({ where: { investmentId: id } }),
      db.statementBatchItem.count({ where: { investmentId: id } }),
      db.investmentPoolEvent.count({ where: { investmentId: id } }),
      db.commissionAssessment.count({ where: { investmentId: id } }),
      db.commission.count({ where: { investmentId: id } }),
      db.distribution.count({ where: { investmentId: id } }),
      db.payout.count({ where: { investmentId: id } }),
      db.withdrawal.count({ where: { investmentId: id } }),
      db.maturitySettlement.count({ where: { investmentId: id } }),
      db.maturityRequest.count({ where: { investmentId: id } }),
      db.earlyExitRequest.count({ where: { investmentId: id } }),
      db.investment.count({ where: { reinvestedFromInvestmentId: id } }),
    ]).then((counts) => counts.reduce((a, b) => a + b, 0)),
  ]);

  const blockers: DeletionBlocker[] = [];
  if (inv.status !== "draft") blockers.push({ code: "INVESTMENT_NOT_DRAFT", message: "Only an investment that is still a draft can be deleted." });
  blockIf(blockers, completedEnvelopes + signedRecipients + fieldValues, "INVESTMENT_SIGNED", "The agreement for this investment has been signed, so it cannot be deleted.");
  blockIf(blockers, reconciliations + refunds + ledger, "INVESTMENT_HAS_MONEY", "Money has been recorded against this investment, so it cannot be deleted.");
  blockIf(blockers, approvals, "INVESTMENT_HAS_APPROVALS", "An approval request concerns this investment, so it cannot be deleted.");
  blockIf(blockers, inv.reinvestedFromInvestmentId || reinvestmentOf ? 1 : 0, "INVESTMENT_IS_REINVESTMENT", "This investment reinvests a matured investment's money, so it cannot be deleted.");
  blockIf(blockers, tickets, "INVESTMENT_HAS_SUPPORT_TICKETS", "A support request is about this investment, so it cannot be deleted.");
  blockIf(blockers, inv.poolId ? 1 : 0, "INVESTMENT_IN_POOL", "This investment is in a pool, so it cannot be deleted.");
  blockIf(blockers, laterRecords, "INVESTMENT_HAS_RECORDS", "Records have been written about this investment, so it cannot be deleted.");
  return blockers;
}

/** What goes with a draft: its status events, its unsigned envelopes and their recipients, any allocation snapshot. */
export async function draftInvestmentRows(db: Tx, ids: string[]): Promise<Record<string, number>> {
  const [investmentEvents, envelopes, envelopeRecipients, investmentAllocations] = await Promise.all([
    db.investmentEvent.count({ where: { investmentId: { in: ids } } }),
    db.esignEnvelope.count({ where: { investmentId: { in: ids } } }),
    db.esignRecipient.count({ where: { envelope: { investmentId: { in: ids } } } }),
    db.investmentAllocation.count({ where: { investmentId: { in: ids } } }),
  ]);
  return { investmentEvents, envelopes, envelopeRecipients, investmentAllocations };
}

/** The folders an unsigned envelope may have files in: drawn signatures uploaded before signing (a signed document cannot exist yet). */
export async function draftInvestmentFolders(db: Tx, ids: string[]): Promise<string[]> {
  const envelopes = await db.esignEnvelope.findMany({ where: { investmentId: { in: ids } }, select: { id: true }, orderBy: { id: "asc" } });
  return envelopes.flatMap((e) => [`esign/signatures/${e.id}/`, `esign/envelopes/${e.id}/`]);
}

/** Deletes drafts already checked by `draftInvestmentBlockers`, with their rows. */
export async function removeDraftInvestments(tx: Tx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.investmentEvent.deleteMany({ where: { investmentId: { in: ids } } });
  await tx.esignRecipient.deleteMany({ where: { envelope: { investmentId: { in: ids } } } });
  await tx.esignEnvelope.deleteMany({ where: { investmentId: { in: ids } } });
  await tx.investmentAllocation.deleteMany({ where: { investmentId: { in: ids } } });
  await tx.investment.deleteMany({ where: { id: { in: ids } } });
}

export const investmentDeletion: DeletionKindDefinition = {
  lock: lockDraftInvestment,

  async inspect(db, id): Promise<DeletionInspection> {
    const inv = await db.investment.findUnique({ where: { id }, select: { internalRef: true, packageId: true, investorId: true, principal: true } });
    if (!inv) throw new NotFoundError("Investment");
    return {
      subject: { internalRef: inv.internalRef, packageId: inv.packageId, investorId: inv.investorId, principal: inv.principal.toFixed(2) },
      blockers: await draftInvestmentBlockers(db, id),
      willDelete: nonZero(await draftInvestmentRows(db, [id])),
      files: { keys: [], prefixes: await draftInvestmentFolders(db, [id]) },
    };
  },

  async remove(tx, id) {
    await removeDraftInvestments(tx, [id]);
  },
};
