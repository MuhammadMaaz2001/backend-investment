import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { getObjectBytes } from "../lib/s3";
import { assertKeyUnder, verifyUploadedObject } from "../uploads/verify";
import { AppError, NotFoundError } from "../errors/AppError";
import { ESIGN_TEMPLATE_MAX_SIZE_BYTES } from "../config/constants";
import { ensureFileFacts, readFileFacts, type TemplateFileFacts } from "./templateFile";
import { lockTemplateName } from "./templateLocks";
import { isLegacyWitness, signerLabelOf } from "../lib/esignSigners";

type Tx = Prisma.TransactionClient;

// ==========================================================
// New versions. A template name has at most one draft at a time (a partial unique index): a second one is refused with 409
// TEMPLATE_DRAFT_EXISTS, naming the draft, under the name's lock (a race that still reaches the index gets the same answer).
// ==========================================================

export const TEMPLATE_DRAFT_EXISTS = "TEMPLATE_DRAFT_EXISTS";

function draftExists(draft: { id: string; version: number }) {
  return new AppError(
    409,
    TEMPLATE_DRAFT_EXISTS,
    `A draft of this agreement (version ${draft.version}) is already being prepared. Finish or discard it before starting another.`,
    { draftTemplateId: draft.id, version: draft.version },
  );
}

async function assertNoDraftInTx(tx: Tx, name: string) {
  const draft = await tx.esignTemplate.findFirst({ where: { name, status: "draft" }, select: { id: true, version: true } });
  if (draft) throw draftExists(draft);
}

/** The index's own refusal of a second draft, when two requests race past the check: the same 409. */
async function onDraftRace<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const draft = await prisma.esignTemplate.findFirst({ where: { name, status: "draft" }, select: { id: true, version: true } });
      if (draft) throw draftExists(draft);
    }
    throw err;
  }
}

/** A template PDF uploaded through the presign: under esign/templates/, a real PDF of a sane size, then read for its page sizes and hash. */
export async function verifiedTemplateFile(objectKey: string): Promise<TemplateFileFacts> {
  assertKeyUnder(objectKey, "esign/templates/");
  await verifyUploadedObject(objectKey, { allowedMimeTypes: ["application/pdf"], maxBytes: ESIGN_TEMPLATE_MAX_SIZE_BYTES });
  return readFileFacts(await getObjectBytes(objectKey));
}

async function nextVersion(tx: Tx, name: string): Promise<number> {
  const latest = await tx.esignTemplate.findFirst({ where: { name }, orderBy: { version: "desc" }, select: { version: true } });
  return (latest?.version ?? 0) + 1;
}

/**
 * A newly uploaded PDF as the next version of `name`, as a draft with the investor as its one signer and no fields. A later version takes the name's current title
 * unless it is given one.
 */
export async function registerTemplateVersion(adminUserId: string, input: { name: string; displayName?: string; objectKey: string }, ctx?: AuditContext) {
  const facts = await verifiedTemplateFile(input.objectKey);
  return onDraftRace(input.name, () =>
    prisma.$transaction(async (tx) => {
      await lockTemplateName(tx, input.name);
      await assertNoDraftInTx(tx, input.name);
      const version = await nextVersion(tx, input.name);
      const titled = input.displayName ? null : await tx.esignTemplate.findFirst({ where: { name: input.name }, orderBy: { version: "desc" }, select: { displayName: true } });
      const created = await tx.esignTemplate.create({
        data: {
          name: input.name,
          displayName: input.displayName ?? titled?.displayName ?? null,
          baseFileUrl: input.objectKey,
          version,
          status: "draft",
          uploadedBy: adminUserId,
          pageSizes: facts.pageSizes as unknown as Prisma.InputJsonValue,
          fileSha256: facts.fileSha256,
        },
      });
      // Every agreement is signed by the investor: the role comes with the version and is never removed.
      await tx.esignTemplateRole.create({ data: { templateId: created.id, roleKey: "investor", label: "Investor", signingOrder: 1, required: true } });
      await auditLog(tx, { actor: adminUserId, action: "esign_template_created", entity: "esign_template", entityId: created.id, details: { version, pages: facts.pageSizes.length }, ip: ctx?.ip });
      return created;
    }),
  );
}

/**
 * POST /admin/esign/templates/:id/versions: a new draft copied from a version of the name (live or archived), its roles and fields carried
 * over, on the same PDF or a newly uploaded one. Fields that land on a page the new PDF doesn't have are copied
 * anyway and show up in its rules, to be moved or deleted.
 */
export async function copyTemplateVersion(adminUserId: string, sourceId: string, input: { objectKey?: string; displayName?: string }, ctx?: AuditContext) {
  const source = await prisma.esignTemplate.findUnique({ where: { id: sourceId }, include: { roles: true, fields: true } });
  if (!source) throw new NotFoundError("Template");
  const facts = input.objectKey ? await verifiedTemplateFile(input.objectKey) : await ensureFileFacts(prisma, source);

  return onDraftRace(source.name, () =>
    prisma.$transaction(async (tx) => {
      await lockTemplateName(tx, source.name);
      await assertNoDraftInTx(tx, source.name);
      const version = await nextVersion(tx, source.name);
      const created = await tx.esignTemplate.create({
        data: {
          name: source.name,
          displayName: input.displayName ?? source.displayName,
          baseFileUrl: input.objectKey ?? source.baseFileUrl,
          version,
          status: "draft",
          uploadedBy: adminUserId,
          pageSizes: facts.pageSizes as unknown as Prisma.InputJsonValue,
          fileSha256: facts.fileSha256,
          copiedFromId: source.id,
        },
      });
      const roleIds = new Map<string, string>();
      for (const role of source.roles) {
        // A witness made before named signers becomes one (key witness, optional, as it always was); every other role is copied as it is.
        const data = isLegacyWitness(role)
          ? { roleKey: "additional" as const, key: "witness", label: signerLabelOf(role), prompt: null, signingOrder: role.signingOrder, required: false }
          : { roleKey: role.roleKey, key: role.key, label: role.label, prompt: role.prompt, signingOrder: role.signingOrder, required: role.required };
        const copy = await tx.esignTemplateRole.create({ data: { templateId: created.id, ...data } });
        roleIds.set(role.id, copy.id);
      }
      if (source.fields.length > 0) {
        await tx.esignField.createMany({
          data: source.fields.map((f) => ({
            templateId: created.id,
            templateRoleId: f.templateRoleId ? (roleIds.get(f.templateRoleId) ?? null) : null,
            type: f.type,
            label: f.label,
            fillMode: f.fillMode,
            dataBinding: f.dataBinding,
            page: f.page,
            position: f.position as Prisma.InputJsonValue,
            required: f.required,
            options: f.options === null ? Prisma.DbNull : (f.options as Prisma.InputJsonValue),
          })),
        });
      }
      await auditLog(tx, {
        actor: adminUserId,
        action: "esign_template_version_copied",
        entity: "esign_template",
        entityId: created.id,
        details: { sourceTemplateId: source.id, sourceVersion: source.version, version, newFile: Boolean(input.objectKey), roles: source.roles.length, fields: source.fields.length },
        ip: ctx?.ip,
      });
      return created;
    }),
  );
}
