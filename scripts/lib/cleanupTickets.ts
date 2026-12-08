import type { Prisma } from "../../src/generated/prisma/client";

/**
 * Part of scripts/cleanup-test-accounts.ts (local dev database only; the script's own guard refuses anything else).
 * Support tickets reference the investor and the users who wrote on them with ON DELETE RESTRICT, and their messages, attachments and
 * internal notes are append-only (a trigger refuses UPDATE and DELETE). For the accounts named, inside the script's one transaction:
 * the three triggers are switched off (DDL is transactional, so they are back on at commit), every ticket of the investor goes with
 * its messages, files and notes, anything the user wrote on other people's tickets goes, and tickets assigned to the user are
 * unassigned. Returns how many tickets were deleted.
 */
const HISTORY_TABLES = [
  ["ticket_attachments", "ticket_attachments_append_only"],
  ["ticket_messages", "ticket_messages_append_only"],
  ["ticket_internal_notes", "ticket_internal_notes_append_only"],
] as const;

export async function deleteTicketsFor(tx: Prisma.TransactionClient, userId: string, investorId: string | null): Promise<number> {
  for (const [table, trigger] of HISTORY_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);

  const ownTickets = investorId ? (await tx.supportTicket.findMany({ where: { investorId }, select: { id: true } })).map((t) => t.id) : [];
  await tx.ticketAttachment.deleteMany({ where: { OR: [{ ticketId: { in: ownTickets } }, { message: { senderId: userId } }] } });
  await tx.ticketMessage.deleteMany({ where: { OR: [{ ticketId: { in: ownTickets } }, { senderId: userId }] } });
  await tx.ticketInternalNote.deleteMany({ where: { OR: [{ ticketId: { in: ownTickets } }, { authorId: userId }] } });
  await tx.supportTicket.updateMany({ where: { assignedTo: userId }, data: { assignedTo: null } });
  const deleted = (await tx.supportTicket.deleteMany({ where: { id: { in: ownTickets } } })).count;

  for (const [table, trigger] of HISTORY_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  return deleted;
}
