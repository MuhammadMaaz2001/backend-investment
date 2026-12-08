import { randomInt, randomUUID } from "node:crypto";
import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { auditLog } from "../../lib/auditLog";
import { PLATFORM_LEDGER_OWNER_ID } from "../../config/constants";
import { NotFoundError } from "../../errors/AppError";
import { enqueueDispatch } from "../../notifications/service";
import { raiseApprovalRequestInTx, runAfterCommit } from "../../approvals/service";
import { assessCorrection, type CorrectionInput } from "./assess";
import { correctionFileAlreadyUsed, verifyCorrectionDocument } from "./document";
import { correctableAccounts, previewOf, reviewOf, shapeCorrections } from "./present";
import type { CorrectionLegsInput, ListCorrectionsQueryInput, RaiseCorrectionInput } from "./schema";
// Loading this module registers the approval action that posts a correction.
import "./post";

/**
 * Manual ledger correction, phase 1 (see post.ts for how one is posted): raise, dry run, and the reads. A correction moves an amount between
 * the company's share and a category's capital allocation, or between two categories - never an investor's account, never money out of the bank.
 */

const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const newReference = () => `LC-${Array.from({ length: 8 }, () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)]).join("")}`;

/** The leg as the checks take it: a platform account has no owner id in the request. */
function inputOf(body: CorrectionLegsInput): CorrectionInput {
  const owner = (leg: CorrectionLegsInput["debit"]) => ({ ownerType: leg.ownerType, ownerId: leg.ownerId ?? (leg.ownerType === "platform" ? PLATFORM_LEDGER_OWNER_ID : ""), accountType: leg.accountType });
  return { debit: owner(body.debit), credit: owner(body.credit), amount: new Prisma.Decimal(body.amount) };
}

/** A dry run with exactly the checks a raise makes on the accounts, the amount, the balances and the reconciliation difference. Reads only; writes nothing. */
export async function previewCorrection(body: CorrectionLegsInput) {
  const input = inputOf(body);
  await assessCorrection(prisma, input, "raise");
  return previewOf(prisma, input);
}

/** A correction whose request was rejected is marked rejected here, before anything reads corrections. Idempotent. The approval framework audits the decision itself. */
export async function settleRejectedCorrections(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string; decidedAt: Date | null }[]>`
    SELECT c.id, a.decided_at AS "decidedAt" FROM ledger_corrections c
    JOIN approval_requests a ON a.id = c.approval_request_id
    WHERE c.status = 'pending_approval' AND a.status = 'rejected'`;
  for (const { id, decidedAt } of rejected) {
    await prisma.ledgerCorrection.updateMany({ where: { id, status: "pending_approval" }, data: { status: "rejected", decidedAt: decidedAt ?? new Date() } });
  }
}

export async function raiseCorrection(actor: { id: string; roles: string[] }, body: RaiseCorrectionInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  const input = inputOf(body);
  // Everything that needs no file is checked first, so a correction that cannot be made never reads (and possibly deletes) an upload.
  await assessCorrection(prisma, input, "raise");
  const document = await verifyCorrectionDocument(actor.id, body.document);

  const { id, notificationIds, afterCommit, dto } = await prisma
    .$transaction(async (tx) => {
      // The authoritative read: the books as they are inside the transaction that records the correction.
      await assessCorrection(tx, input, "raise");

      const id = randomUUID();
      const requestId = randomUUID();
      const reference = newReference();
      const now = new Date();
      await tx.ledgerCorrection.create({
        data: {
          id,
          reference,
          status: "pending_approval",
          amount: input.amount,
          debitOwnerType: input.debit.ownerType,
          debitOwnerId: input.debit.ownerId,
          debitAccountType: input.debit.accountType,
          creditOwnerType: input.credit.ownerType,
          creditOwnerId: input.credit.ownerId,
          creditAccountType: input.credit.accountType,
          reason: body.reason,
          relatesTo: body.relatesTo ? new Date(`${body.relatesTo}T00:00:00.000Z`) : null,
          documentKey: document.key,
          documentName: document.name,
          documentType: document.contentType,
          documentSize: document.sizeBytes,
          requestedBy: actor.id,
          approvalRequestId: requestId,
          createdAt: now,
        },
      });
      // Written before the approval is raised: the super admin's raise executes at once and reads this row.
      await auditLog(tx, {
        actor: actor.id,
        action: "ledger_correction_raised",
        entity: "ledger_correction",
        entityId: id,
        details: {
          requestId,
          reference,
          amount: input.amount.toFixed(2),
          debit: { ownerType: input.debit.ownerType, ownerId: input.debit.ownerId, accountType: input.debit.accountType },
          credit: { ownerType: input.credit.ownerType, ownerId: input.credit.ownerId, accountType: input.credit.accountType },
          relatesTo: body.relatesTo ?? null,
          reason: body.reason,
        },
        ip: meta.ip ?? undefined,
      });
      const raised = await raiseApprovalRequestInTx(
        tx,
        actor.id,
        actor.roles,
        { entityType: "ledger_adjustment", action: "post", entityId: id, requestId, requestedAmount: input.amount.toFixed(2), remarks: body.reason, payload: { correctionId: id, reference } },
        meta,
      );
      return { id, ...raised };
    })
    .catch((err) => {
      // Two requests naming the same stored file at the same moment: the unique index lets one win.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw correctionFileAlreadyUsed();
      throw err;
    });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);

  const [correction] = await shapeCorrections(prisma, [await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id } })], actor.id);
  return { correction, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

export async function listCorrections(query: ListCorrectionsQueryInput, viewerId: string) {
  await settleRejectedCorrections();
  const where: Prisma.LedgerCorrectionWhereInput = query.status ? { status: query.status } : {};
  const [rows, total] = await Promise.all([
    prisma.ledgerCorrection.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.ledgerCorrection.count({ where }),
  ]);
  return { corrections: await shapeCorrections(prisma, rows, viewerId), page: query.page, pageSize: query.pageSize, total };
}

export async function getCorrection(id: string, viewerId: string) {
  await settleRejectedCorrections();
  const row = await prisma.ledgerCorrection.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("Ledger correction");
  const [correction] = await shapeCorrections(prisma, [row], viewerId);
  return { correction, review: row.status === "pending_approval" ? await reviewOf(prisma, row) : null };
}

/** The accounts a correction may use (the picker's list). */
export const listCorrectionAccounts = () => correctableAccounts(prisma);
