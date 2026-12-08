import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import { AppError, NotFoundError } from "../errors/AppError";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Serialises everything that decides a template NAME's versions: registering or copying a version (one draft per name, the next number),
 * raising a publish and the publish itself (one live version per name, one publish waiting). Always taken before the version's row lock.
 */
export async function lockTemplateName(tx: Db, name: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`esign_template:${name}`}))`;
}

/** The version's row, FOR UPDATE (a publish and a discard) or FOR SHARE (a field or role write, which the freeze trigger also locks FOR SHARE). */
export async function lockTemplateRow(tx: Db, id: string, mode: "update" | "share") {
  const rows =
    mode === "update"
      ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM esign_templates WHERE id = ${id}::uuid FOR UPDATE`
      : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM esign_templates WHERE id = ${id}::uuid FOR SHARE`;
  if (rows.length === 0) throw new NotFoundError("Template");
  return tx.esignTemplate.findUniqueOrThrow({ where: { id } });
}

/** The publish request waiting for this version, if any. */
export async function pendingPublishRequestId(db: Db, templateId: string): Promise<string | null> {
  const row = await db.approvalRequest.findFirst({ where: { entityType: "esign_template", action: "publish", entityId: templateId, status: "pending" }, select: { id: true } });
  return row?.id ?? null;
}

/** The publish request waiting for any version of this name, if any. */
export async function pendingPublishForName(db: Db, name: string): Promise<{ requestId: string; templateId: string; version: number } | null> {
  const ids = await db.esignTemplate.findMany({ where: { name }, select: { id: true, version: true } });
  const row = await db.approvalRequest.findFirst({ where: { entityType: "esign_template", action: "publish", entityId: { in: ids.map((t) => t.id) }, status: "pending" }, select: { id: true, entityId: true } });
  if (!row) return null;
  return { requestId: row.id, templateId: row.entityId, version: ids.find((t) => t.id === row.entityId)!.version };
}

export const TEMPLATE_NOT_EDITABLE = "TEMPLATE_NOT_EDITABLE";

/**
 * A version's title, roles and fields change only while it is a draft with no publish waiting (409 TEMPLATE_NOT_EDITABLE otherwise): a
 * published one is changed by starting a new version from it, and a waiting one must be withdrawn first, so the checker approves what they saw.
 * Locks the row FOR SHARE, so a publish raised meanwhile waits for this write and then sees it.
 */
export async function assertTemplateEditable(tx: Db, templateId: string) {
  const template = await lockTemplateRow(tx, templateId, "share");
  if (template.status !== "draft") {
    throw new AppError(409, TEMPLATE_NOT_EDITABLE, "This version has been published, so it can't be changed. Start a new version from it to make changes.", { status: template.status });
  }
  const requestId = await pendingPublishRequestId(tx, templateId);
  if (requestId) {
    throw new AppError(409, TEMPLATE_NOT_EDITABLE, "This version is waiting for approval to be published. Withdraw the request to change it.", { approvalRequestId: requestId });
  }
  return template;
}
