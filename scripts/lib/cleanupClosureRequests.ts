import type { Prisma } from "../../src/generated/prisma/client";

/**
 * Part of scripts/cleanup-test-accounts.ts (local dev database only; the script's own guard refuses anything else).
 * account_closure_requests references users with ON DELETE RESTRICT, so a test account's closure requests - pending or decided; the
 * table refuses edits to a decided one, not deletes - must go BEFORE the user row, inside the script's one transaction. Returns how many.
 */
export async function deleteClosureRequestsFor(tx: Prisma.TransactionClient, userId: string): Promise<number> {
  return (await tx.accountClosureRequest.deleteMany({ where: { userId } })).count;
}
