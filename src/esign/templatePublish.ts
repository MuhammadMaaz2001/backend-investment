import { randomUUID } from "crypto";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { ESIGN_TEMPLATE_PUBLISH_APPROVER_ROLES, ESIGN_TEMPLATE_PUBLISH_RAISER_ROLES, PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../config/constants";
import { enqueueDispatch } from "../notifications/service";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { approvalDeciderActor } from "../investments/events";
import { lockTemplateName, lockTemplateRow, pendingPublishForName, pendingPublishRequestId } from "./templateLocks";
import { templateContentHash, templateRules } from "./templateRules";

/**
 * Publishing an agreement template version (`esign_template:publish`, maker-checker: raised by admin | super_admin, decided by a different
 * one; the super admin may act alone, without a step-up code: no money moves). It is also how an archived version is brought back (a
 * rollback), through the same rules and approval. Raising checks the rules and records the version's content hash; `execute()` is the only
 * thing that makes a version live, in the same transaction as the decision:
 *
 *   - under the name's lock and the version's row lock, the version is still a draft or archived and its content hash is the one raised;
 *   - the rules are run again (409 TEMPLATE_NOT_READY, `error.details.blockers`);
 *   - the name's live version is archived and this one goes live. New envelopes take it; an envelope already started keeps its version.
 *
 * Nothing changes on a rejection or a withdrawal (the version simply stays as it was), so neither needs settling.
 */

type Tx = Prisma.TransactionClient;

interface PublishPayload {
  templateId: string;
  name: string;
  version: number;
  /** The version's title when raised, so the request still reads if the draft is later discarded. */
  title: string | null;
  contentHash: string;
  replacesTemplateId: string | null;
  rollback: boolean;
}

/** Only the approval runs this: the name's live version (if another) is archived, and this one goes live. */
async function makeLiveInTx(tx: Tx, templateId: string, actorId: string | null) {
  const template = await tx.esignTemplate.findUniqueOrThrow({ where: { id: templateId } });
  const previous = await tx.esignTemplate.findFirst({ where: { name: template.name, status: "active", id: { not: templateId } }, select: { id: true, version: true } });
  if (previous) await tx.esignTemplate.update({ where: { id: previous.id }, data: { status: "archived" } });
  const firstPublish = template.firstPublishedAt === null;
  await tx.esignTemplate.update({
    where: { id: templateId },
    data: { status: "active", ...(firstPublish ? { firstPublishedAt: new Date(), firstPublishedBy: actorId } : {}) },
  });
  return { previous, rollback: template.status === "archived" };
}

async function executePublish(tx: Tx, ctx: ApprovalExecutionContext) {
  const payload = ctx.payload as PublishPayload;
  const probe = await tx.esignTemplate.findUnique({ where: { id: ctx.entityId }, select: { name: true } });
  if (!probe) throw new ConflictError("This agreement version no longer exists.");
  await lockTemplateName(tx, probe.name);
  const template = await lockTemplateRow(tx, ctx.entityId, "update");
  if (template.status === "active") throw new ConflictError("This version is already the agreement investors sign.");

  const hash = await templateContentHash(tx, template.id);
  if (hash !== payload.contentHash) {
    throw new AppError(409, "TEMPLATE_CHANGED", "This version changed after it was sent for approval, so it was not published. Withdraw this request and send it again.");
  }
  const { blockers } = await templateRules(tx, template.id);
  if (blockers.length > 0) throw new AppError(409, "TEMPLATE_NOT_READY", `${blockers[0].message} Withdraw this request, fix the version and send it again.`, { blockers });

  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const maker = await tx.approvalRequest.findUniqueOrThrow({ where: { id: ctx.requestId }, select: { maker: true } });
  const actorId = decider.id ?? maker.maker;
  const { previous, rollback } = await makeLiveInTx(tx, template.id, actorId);
  await auditLog(tx, {
    actor: actorId,
    action: "esign_template_published",
    entity: "esign_template",
    entityId: template.id,
    details: { requestId: ctx.requestId, name: template.name, version: template.version, previousActiveId: previous?.id ?? null, previousVersion: previous?.version ?? null, rollback, contentHash: hash },
  });
  return { notificationIds: [] as string[] };
}

async function resolveTemplateSubjects(_db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  // An agreement version is about no investor, investment or package.
  return new Map(entries.map((e) => [e.key, { ...NULL_APPROVAL_SUBJECT }]));
}

/**
 * What the approver reads: which version, what it replaces, who uses it, and (while it waits) whether it is still what was sent. A draft
 * discarded after its request was withdrawn or rejected is described from the request itself ("Draft version 9 (discarded)").
 */
async function describeTemplatePublish(entityId: string, payload: unknown) {
  const p = payload as Partial<PublishPayload> | null;
  const template = await prisma.esignTemplate.findUnique({ where: { id: entityId }, include: { _count: { select: { fields: true } } } });
  const replaces = p?.replacesTemplateId ? await prisma.esignTemplate.findUnique({ where: { id: p.replacesTemplateId }, select: { id: true, version: true, displayName: true } }) : null;
  if (!template) {
    return {
      template: { id: entityId, name: p?.name ?? null, title: p?.title ?? null, version: p?.version ?? null, status: null },
      label: p?.version ? `Draft version ${p.version} (discarded)` : "A discarded draft",
      discarded: true,
      kind: p?.rollback ? "rollback" : replaces ? "new_version" : "first",
      replaces,
      pageCount: null,
      fieldCount: null,
      packages: [],
      uploadedBy: null,
      now: null,
    };
  }
  const packages = await packagesUsingName(template.name);
  const pending = await pendingPublishRequestId(prisma, template.id);
  let now: { contentUnchanged: boolean; blockers: { code: string; message: string; fieldId: string | null }[] } | null = null;
  if (pending) {
    const [hash, rules] = await Promise.all([templateContentHash(prisma, template.id), templateRules(prisma, template.id)]);
    now = { contentUnchanged: hash === p?.contentHash, blockers: rules.blockers };
  }
  const actors = await resolveActors(prisma, [template.uploadedBy]);
  return {
    template: { id: template.id, name: template.name, title: template.displayName, version: template.version, status: template.status },
    label: `${template.status === "draft" ? "Draft version" : "Version"} ${template.version}`,
    discarded: false,
    kind: p?.rollback ? "rollback" : replaces ? "new_version" : "first",
    replaces,
    pageCount: Array.isArray(template.pageSizes) ? template.pageSizes.length : null,
    fieldCount: template._count.fields,
    packages,
    uploadedBy: actorOf(template.uploadedBy, actors),
    now,
  };
}

/** The packages whose agreement this template name is: those assigned it, plus (for the default name) every package with no assignment. */
export async function packagesUsingName(name: string): Promise<{ id: string; name: string }[]> {
  if (name === PRIMARY_AGREEMENT_TEMPLATE_NAME) {
    return prisma.package.findMany({ where: { OR: [{ agreementTemplate: { is: null } }, { agreementTemplate: { is: { templateName: name } } }] }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  }
  return prisma.package.findMany({ where: { agreementTemplate: { is: { templateName: name } } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
}

registerApprovalAction({
  entityType: "esign_template",
  action: "publish",
  movesMoney: false,
  summary: "Makes one version of an agreement the one investors sign from now on (or brings back an earlier version). Agreements already started or signed keep their own version. It moves no money.",
  raiserRoles: ESIGN_TEMPLATE_PUBLISH_RAISER_ROLES,
  approverRoles: ESIGN_TEMPLATE_PUBLISH_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const row = await tx.esignTemplate.findUnique({ where: { id: entityId }, select: { status: true } });
    return row ? `${row.status}:${await templateContentHash(tx, entityId)}` : "missing";
  },
  describe: (entityId, payload) => describeTemplatePublish(entityId, payload),
  resolveSubjects: resolveTemplateSubjects,
  execute: executePublish,
  onWithdrawn: async (tx, ctx) => {
    // The version was never changed by the raise, so there is nothing to undo; the withdrawal is recorded.
    await auditLog(tx, { actor: ctx.withdrawnBy, action: "esign_template_publish_withdrawn", entity: "esign_template", entityId: ctx.entityId, details: { requestId: ctx.requestId } });
  },
});

/**
 * POST /admin/esign/templates/:id/publish. Refuses a version that is already live (409 TEMPLATE_ALREADY_LIVE), one whose name already has a
 * publish waiting (409 PUBLISH_ALREADY_WAITING) and one the rules stop (409 TEMPLATE_NOT_READY, `error.details.blockers`); writes the audit
 * entry, then raises `esign_template:publish` (the super admin's raise publishes at once).
 */
export async function raiseTemplatePublish(actor: { id: string; roles: string[] }, templateId: string, meta: AuditContext & { userAgent?: string | null }) {
  const probe = await prisma.esignTemplate.findUnique({ where: { id: templateId }, select: { name: true } });
  if (!probe) throw new NotFoundError("Template");

  const { notificationIds, afterCommit, dto } = await prisma.$transaction(async (tx) => {
    await lockTemplateName(tx, probe.name);
    const template = await lockTemplateRow(tx, templateId, "update");
    if (template.status === "active") throw new AppError(409, "TEMPLATE_ALREADY_LIVE", "This version is already the agreement investors sign.");
    const waiting = await pendingPublishForName(tx, template.name);
    if (waiting) {
      throw new AppError(409, "PUBLISH_ALREADY_WAITING", `Version ${waiting.version} of this agreement is already waiting for approval to be published. It must be decided or withdrawn first.`, { approvalRequestId: waiting.requestId, templateId: waiting.templateId });
    }
    const { blockers } = await templateRules(tx, template.id);
    if (blockers.length > 0) throw new AppError(409, "TEMPLATE_NOT_READY", blockers[0].message, { blockers });

    const contentHash = await templateContentHash(tx, template.id);
    const live = await tx.esignTemplate.findFirst({ where: { name: template.name, status: "active" }, select: { id: true, version: true } });
    const rollback = template.status === "archived";
    const requestId = randomUUID();
    const payload: PublishPayload = { templateId: template.id, name: template.name, version: template.version, title: template.displayName, contentHash, replacesTemplateId: live?.id ?? null, rollback };
    const title = template.displayName ?? "the agreement";
    // Written before the approval is raised: the super admin's raise publishes at once.
    await auditLog(tx, {
      actor: actor.id,
      action: "esign_template_publish_requested",
      entity: "esign_template",
      entityId: template.id,
      details: { requestId, name: template.name, version: template.version, replacesTemplateId: payload.replacesTemplateId, rollback, contentHash },
      ip: meta.ip ?? undefined,
    });
    return raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "esign_template",
        action: "publish",
        entityId: template.id,
        requestId,
        remarks: rollback
          ? `Bring back version ${template.version} of "${title}" as the agreement investors sign${live ? `, in place of version ${live.version}` : ""}.`
          : `Make version ${template.version} of "${title}" the agreement investors sign${live ? `, in place of version ${live.version}` : ""}.`,
        payload,
      },
      { ip: meta.ip, userAgent: meta.userAgent },
    );
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}
