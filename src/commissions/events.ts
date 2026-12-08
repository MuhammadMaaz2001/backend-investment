import type { CommissionEventType, CommissionStatus, Prisma } from "../generated/prisma/client";
import type { InvestmentEventActor } from "../investments/events";

type Tx = Prisma.TransactionClient;

/** One row of a commission's history, written in the transaction that makes the change. Metadata is small: ids and references, never an account or a name. */
export async function recordCommissionEvent(
  tx: Tx,
  input: { commissionId: string; type: CommissionEventType; from?: CommissionStatus | null; to?: CommissionStatus | null; actor: InvestmentEventActor; metadata?: Prisma.InputJsonObject },
): Promise<void> {
  await tx.commissionEvent.create({
    data: {
      commissionId: input.commissionId,
      type: input.type,
      fromStatus: input.from ?? null,
      toStatus: input.to ?? null,
      actorId: input.actor.id,
      actorKind: input.actor.kind,
      metadata: input.metadata ?? {},
      createdAt: new Date(),
    },
  });
}
