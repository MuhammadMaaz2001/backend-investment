import { authoriseDirectAction } from "../approvals/directAction";
import { AppError } from "../errors/AppError";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { logger } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { deleteObject, listObjectKeys } from "../lib/s3";
import { adminDeletion, agentDeletion } from "./kinds/account";
import { categoryDeletion, spvDeletion } from "./kinds/catalog";
import { investmentDeletion } from "./kinds/investment";
import { investorDeletion } from "./kinds/investor";
import { packageDeletion } from "./kinds/package";
import { esignTemplateDeletion } from "./kinds/esignTemplate";
import type { DeletionFiles, DeletionInspection, DeletionKind, DeletionKindDefinition, Tx } from "./types";

/**
 * Permanent delete (admin | super_admin; an admin account: the super admin only). Eight kinds, each one definition in kinds/: what blocks it,
 * what goes with it and its files. The preview and the delete read the same inspection; the delete reads it again inside its own transaction,
 * under the record's locks, so a record that stopped being deletable since the preview is refused (409 NOT_DELETABLE, `details.blockers`).
 * The audit entry (kind, id, name or reference, the counts; never an email) is written in that transaction before anything is deleted.
 * Stored files go after the commit, never inside it: a rolled-back delete must not have lost them.
 */
const KINDS: Record<DeletionKind, DeletionKindDefinition> = {
  package: packageDeletion,
  spv: spvDeletion,
  category: categoryDeletion,
  investment: investmentDeletion,
  investor: investorDeletion,
  agent: agentDeletion,
  admin: adminDeletion,
  esign_template: esignTemplateDeletion,
};

// An investor's account reads and deletes a few dozen tables in one transaction.
const DELETE_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

export interface DeletionPreview {
  kind: DeletionKind;
  id: string;
  subject: Record<string, string | null>;
  deletable: boolean;
  blockers: DeletionInspection["blockers"];
  willDelete: Record<string, number>;
}

function shape(kind: DeletionKind, id: string, inspection: DeletionInspection): DeletionPreview {
  return { kind, id, subject: inspection.subject, deletable: inspection.blockers.length === 0, blockers: inspection.blockers, willDelete: inspection.willDelete };
}

/** What deleting the record would do, or why it cannot be deleted. Writes nothing. */
export async function previewDeletion(kind: DeletionKind, id: string): Promise<DeletionPreview> {
  return shape(kind, id, await KINDS[kind].inspect(prisma, id));
}

/**
 * Deletes the record permanently. The super admin's request needs a fresh authenticator code (checked and spent before anything is read, as for
 * their other direct actions; no security alert is sent for a delete). Returns what was deleted.
 */
export async function deleteRecord(kind: DeletionKind, id: string, ctx: AuditContext & { roles: string[] }): Promise<DeletionPreview> {
  const definition = KINDS[kind];
  if (ctx.roles.includes("super_admin")) await authoriseDirectAction(ctx.actorId, null);

  const inspection = await prisma.$transaction(async (tx) => {
    await definition.lock(tx, id);
    const found = await definition.inspect(tx, id);
    if (found.blockers.length > 0) throw new AppError(409, "NOT_DELETABLE", found.blockers[0].message, { blockers: found.blockers });
    await auditDeletion(tx, kind, id, found, ctx);
    await definition.remove(tx, id, found);
    return found;
  }, DELETE_TX_OPTIONS);

  await definition.afterCommit?.(id, inspection);
  await removeStoredFiles(inspection.files);
  return shape(kind, id, inspection);
}

/** The audit entry, written before anything is deleted: the kind, the id, its name or reference and how many rows went with it. Never an email. */
async function auditDeletion(tx: Tx, kind: DeletionKind, id: string, inspection: DeletionInspection, ctx: AuditContext): Promise<void> {
  const entry = { actor: ctx.actorId, entity: kind, entityId: id, details: { ...inspection.subject, deleted: inspection.willDelete }, ip: ctx.ip };
  switch (kind) {
    case "package":
      return auditLog(tx, { action: "package_deleted", ...entry });
    case "spv":
      return auditLog(tx, { action: "spv_deleted", ...entry });
    case "category":
      return auditLog(tx, { action: "category_deleted", ...entry });
    case "investment":
      return auditLog(tx, { action: "investment_draft_deleted", ...entry });
    case "investor":
      return auditLog(tx, { action: "investor_account_deleted", ...entry });
    case "agent":
      return auditLog(tx, { action: "agent_account_deleted", ...entry });
    case "admin":
      return auditLog(tx, { action: "admin_account_deleted", ...entry });
    case "esign_template":
      return auditLog(tx, { action: "esign_template_draft_deleted", ...entry });
  }
}

/** Best effort, after commit: a file that cannot be removed is logged by kind only (never its key, which may carry a person's file name). */
export async function removeStoredFiles(files: DeletionFiles): Promise<void> {
  const keys = new Set(files.keys);
  for (const prefix of files.prefixes) {
    try {
      for (const key of await listObjectKeys(prefix)) keys.add(key);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[deletion] could not list a deleted record's stored files");
    }
  }
  for (const key of keys) {
    try {
      await deleteObject(key);
    } catch (err) {
      logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[deletion] could not remove a deleted record's stored file");
    }
  }
}
