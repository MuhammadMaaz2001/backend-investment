import type { Prisma } from "../../src/generated/prisma/client";

/**
 * audit_logs is permanent, append-only history (a database trigger refuses UPDATE and DELETE) and carries a person's id with no
 * foreign key, so deleting an account never touches it. The cleanup script still refuses by default when an account has any,
 * because the history would be left naming an account that no longer exists: you opt in with --keep-audit-history.
 */
export async function auditEntriesFor(db: Pick<Prisma.TransactionClient, "auditLog">, userId: string): Promise<number> {
  return db.auditLog.count({ where: { OR: [{ actor: userId }, { entityId: userId }] } });
}

export function auditHistoryRefusal(email: string, count: number): string {
  return `${email} has ${count} audit-log ${count === 1 ? "entry" : "entries"}. The audit log is permanent and cannot be edited or deleted, so deleting this account would leave them naming an account that no longer exists. Nothing was deleted. Re-run with --keep-audit-history to delete the account and leave those entries in place.`;
}
