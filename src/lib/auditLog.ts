import type { Request } from "express";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "./prisma";
import { logger } from "./logger";

export interface AuditLogEntry {
  /** The user who did it; null for an event with no signed-in user (a failed sign-in for an unknown address). */
  actor: string | null;
  action: string;
  entity: string;
  entityId?: string;
  details?: unknown;
  ip?: string | null;
}

/** Who is acting and from where, taken from an authenticated request once, in the controller, and handed to the service. */
export interface AuditContext {
  actorId: string;
  ip?: string | null;
}

/** `req.ip` is the real client address behind a proxy because TRUST_PROXY is set (config/env.ts); never read the header by hand. */
export function auditContextOf(req: Request): AuditContext {
  // The cast keeps this file free of the Express type augmentation, so a script that imports auditLog still compiles under ts-node.
  return { actorId: (req as Request & { user?: { sub: string } }).user!.sub, ip: req.ip };
}

// First audit-log write in the codebase (KYC decisions, C4) — every future
// compliance/approval action (payouts, withdrawals, manual ledger adjustments, etc.) should
// go through this same helper. `client` accepts a `$transaction` callback's tx client (a
// plain PrismaClient also satisfies this type) so the audit row can be written atomically
// alongside the action it's recording — pass the tx whenever one exists rather than the
// bare `prisma` export.
//
// The log is append-only (a database trigger refuses UPDATE and DELETE, and production's application role has those rights
// revoked - see CLAUDE.md). It holds ids, never email addresses, codes, tokens or document numbers: put those in nothing here.
export async function auditLog(client: Prisma.TransactionClient, entry: AuditLogEntry): Promise<void> {
  await client.auditLog.create({
    data: {
      actor: entry.actor,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      details: entry.details !== undefined ? JSON.stringify(entry.details) : undefined,
      ip: entry.ip,
      createdAt: new Date(),
    },
  });
}

/**
 * For an event that has no transaction of its own to ride in (a sign-in, a lockout, a logout): written on its own, and a
 * failure to write it is logged (by event name only) and does not fail the request it describes.
 */
export async function recordSecurityEvent(entry: AuditLogEntry): Promise<void> {
  try {
    await auditLog(prisma, entry);
  } catch (err) {
    logger.error({ action: entry.action, kind: err instanceof Error ? err.name : "unknown" }, "[audit] could not record a security event");
  }
}
