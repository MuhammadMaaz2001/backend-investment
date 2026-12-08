import { randomUUID } from "crypto";
import { Prisma, type EsignTemplate, type EsignTemplateRole } from "../generated/prisma/client";
import { MAX_ADDITIONAL_SIGNERS, additionalSigners, isInvestorRole, signerKeyOf, signerLabelOf, signerPromptOf, signerRequired } from "../lib/esignSigners";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { assertKeyUnder, safeKeyFileName, verifyUploadedObject } from "../uploads/verify";
import { actorOf, resolveActors } from "../lib/actors";
import { getObjectBytes, getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { AppError, BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { ESIGN_COUNTERSIGNATURE_ALLOWED_MIME_TYPES, ESIGN_COUNTERSIGNATURE_MAX_SIZE_BYTES, PRIMARY_AGREEMENT_TEMPLATE_NAME, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { isKnownDataBinding } from "./merge";
import { FIELD_PRESETS, fieldPreset } from "./fieldPresets";
import { ensureFileFacts } from "./templateFile";
import { templateRules } from "./templateRules";
import { assertTemplateEditable, pendingPublishForName, pendingPublishRequestId } from "./templateLocks";
import { copyTemplateVersion, registerTemplateVersion } from "./templateVersions";
// Loading this module registers the approval action that publishes a version.
import "./templatePublish";
import {
  CopyTemplateVersionInput,
  CreateFieldInput,
  CreateTemplateRoleInput,
  CountersignaturePresignInput,
  RegisterCountersignatureInput,
  RegisterTemplateInput,
  TemplatePresignInput,
  UpdateFieldInput,
  UpdateTemplateInput,
  UpdateTemplateRoleInput,
} from "./adminSchema";

/** Names whoever uploaded and first published each version ({id, name, email}) instead of returning bare ids. Admin responses only. */
async function shapeTemplates<T extends Pick<EsignTemplate, "uploadedBy" | "firstPublishedBy">>(rows: T[]) {
  const actors = await resolveActors(prisma, rows.flatMap((r) => [r.uploadedBy, r.firstPublishedBy]));
  return rows.map((row) => ({ ...row, uploadedBy: actorOf(row.uploadedBy, actors), firstPublishedBy: actorOf(row.firstPublishedBy, actors) }));
}

/** Names whoever uploaded each row ({id, name, email}) instead of returning their bare id. Admin responses only. */
async function withUploaders<T extends { uploadedBy: string | null }>(rows: T[]) {
  const actors = await resolveActors(prisma, rows.map((r) => r.uploadedBy));
  return rows.map((row) => ({ ...row, uploadedBy: actorOf(row.uploadedBy, actors) }));
}

function safeFileName(fileName: string): string {
  return safeKeyFileName(fileName);
}

// ==========================================================
// Templates. A version is a draft until `esign_template:publish` makes it live (esign/templatePublish.ts); only a draft with no publish
// waiting can change (esign/templateLocks.ts, and the database's freeze triggers); a published one is changed through a new version copied
// from it (esign/templateVersions.ts). What a version must be before it can be published: esign/templateRules.ts.
// scripts/dev-esign-template.ts runs this same sequence against the real draft agreement.
// ==========================================================

export async function presignTemplateUpload(input: TemplatePresignInput) {
  const objectKey = `esign/templates/${randomUUID()}-${safeFileName(input.fileName)}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, "application/pdf", S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

export async function registerTemplate(adminUserId: string, input: RegisterTemplateInput, ctx?: AuditContext) {
  const template = await registerTemplateVersion(adminUserId, input, ctx);
  return { template: (await shapeTemplates([template]))[0] };
}

/** POST /admin/esign/templates/:id/versions. */
export async function createVersionFrom(adminUserId: string, sourceId: string, input: CopyTemplateVersionInput, ctx?: AuditContext) {
  const template = await copyTemplateVersion(adminUserId, sourceId, input, ctx);
  return getTemplateDetail(template.id);
}

export async function listTemplates() {
  const templates = await prisma.esignTemplate.findMany({
    orderBy: [{ name: "asc" }, { version: "desc" }],
    include: { _count: { select: { fields: true, envelopes: true } } },
  });
  const signed = await prisma.esignEnvelope.groupBy({ by: ["templateId"], where: { status: "completed" }, _count: { _all: true } });
  const signedBy = new Map(signed.map((s) => [s.templateId, s._count._all]));
  const shaped = await shapeTemplates(templates);

  const assignments = await prisma.packageAgreementTemplate.findMany({ select: { packageId: true, templateName: true } });
  const assignedName = new Map(assignments.map((a) => [a.packageId, a.templateName]));
  const packages = await prisma.package.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } });
  const families = [];
  for (const name of [...new Set(templates.map((t) => t.name))]) {
    const versions = templates.filter((t) => t.name === name);
    const pending = await pendingPublishForName(prisma, name);
    families.push({
      name,
      title: versions[0]?.displayName ?? null,
      liveVersionId: versions.find((t) => t.status === "active")?.id ?? null,
      draftVersionId: versions.find((t) => t.status === "draft")?.id ?? null,
      pendingPublish: pending ? { approvalRequestId: pending.requestId, templateId: pending.templateId, version: pending.version } : null,
      isDefault: name === PRIMARY_AGREEMENT_TEMPLATE_NAME,
      packages: packages.filter((p) => (assignedName.get(p.id) ?? PRIMARY_AGREEMENT_TEMPLATE_NAME) === name),
    });
  }

  return {
    templates: shaped.map(({ _count, ...t }) => ({ ...t, counts: { fields: _count.fields, envelopes: _count.envelopes, signed: signedBy.get(t.id) ?? 0 } })),
    families,
  };
}

/** One version with its roles and fields, its rules (blockers, warnings) and whether it can change. Fills its page sizes from the PDF if never read. */
export async function getTemplateDetail(id: string) {
  const rules = await templateRules(prisma, id);
  const [template, roles, fields, pendingId] = await Promise.all([
    prisma.esignTemplate.findUniqueOrThrow({ where: { id } }),
    prisma.esignTemplateRole.findMany({ where: { templateId: id }, orderBy: [{ signingOrder: "asc" }, { roleKey: "asc" }] }),
    prisma.esignField.findMany({ where: { templateId: id }, orderBy: [{ page: "asc" }, { createdAt: "asc" }] }),
    pendingPublishRequestId(prisma, id),
  ]);
  return {
    template: (await shapeTemplates([template]))[0],
    roles: roles.map(shapeRole),
    fields,
    editable: template.status === "draft" && pendingId === null,
    pendingPublishRequestId: pendingId,
    blockers: rules.blockers,
    warnings: rules.warnings,
  };
}

// The version's own PDF, as uploaded, for the builder to draw its pages: any status, no audit (it is the blank
// agreement, no one's details).
export async function getTemplateFile(id: string) {
  const template = await prisma.esignTemplate.findUnique({ where: { id }, select: { name: true, version: true, baseFileUrl: true } });
  if (!template) throw new NotFoundError("Template");
  const bytes = await getObjectBytes(template.baseFileUrl);
  return { bytes, fileName: `${template.name}-v${template.version}.pdf` };
}

/** PATCH /admin/esign/templates/:id: a draft's title (shown to investors). The same title again writes nothing. */
export async function updateTemplate(id: string, input: UpdateTemplateInput, ctx: AuditContext) {
  await prisma.$transaction(async (tx) => {
    const before = await assertTemplateEditable(tx, id);
    if (before.displayName === input.displayName) return;
    await tx.esignTemplate.update({ where: { id }, data: { displayName: input.displayName } });
    await auditLog(tx, { actor: ctx.actorId, action: "esign_template_updated", entity: "esign_template", entityId: id, details: { changed: ["displayName"] }, ip: ctx.ip });
  });
  return getTemplateDetail(id);
}

// ==========================================================
// Roles + fields: a draft's only (esign/templateLocks.ts's assertTemplateEditable, under the version's row lock).
// ==========================================================

/** A role as admin responses show it: its signer key, whether it must sign and the question the investor is asked (lib/esignSigners.ts). */
export function shapeRole(role: EsignTemplateRole) {
  return { ...role, signerKey: signerKeyOf(role), mustSign: signerRequired(role), question: signerPromptOf(role) };
}

const INVESTOR_ALWAYS_SIGNS = "INVESTOR_ALWAYS_SIGNS";

/** Two signers in one version never share a key or a label (409); the unique indexes back this up for a race. */
function assertSignerUnique(roles: EsignTemplateRole[], candidate: { id?: string; key?: string; label?: string }) {
  const others = roles.filter((r) => r.id !== candidate.id);
  if (candidate.key && others.some((r) => signerKeyOf(r) === candidate.key)) {
    throw new AppError(409, "ROLE_KEY_TAKEN", "This agreement already has a signer with that key. Choose another.", { key: candidate.key });
  }
  const label = candidate.label?.trim().toLowerCase();
  if (label && others.some((r) => signerLabelOf(r).toLowerCase() === label)) {
    throw new AppError(409, "ROLE_LABEL_TAKEN", "This agreement already has a signer with that name. Choose another.");
  }
}

async function onSignerRace<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "ROLE_KEY_TAKEN", "This agreement already has a signer with that key or name. Choose another.");
    }
    throw err;
  }
}

/**
 * POST /admin/esign/templates/:id/roles. `roleKey: investor` sets the investor's details (every new version is made with the investor);
 * `roleKey: witness` or a `key` adds a signer besides the investor (`additional`), optional unless `required`.
 */
export async function createTemplateRole(templateId: string, input: CreateTemplateRoleInput, ctx?: AuditContext) {
  const role = await onSignerRace(() =>
    prisma.$transaction(async (tx) => {
      await assertTemplateEditable(tx, templateId);
      const roles = await tx.esignTemplateRole.findMany({ where: { templateId } });
      if (input.roleKey === "investor") {
        if (input.required === false) throw new AppError(422, INVESTOR_ALWAYS_SIGNS, "The investor always signs the agreement.");
        const investor = roles.find(isInvestorRole);
        assertSignerUnique(roles, { id: investor?.id, label: input.label });
        const saved = investor
          ? await tx.esignTemplateRole.update({ where: { id: investor.id }, data: { label: input.label, signingOrder: input.signingOrder, required: true } })
          : await tx.esignTemplateRole.create({ data: { templateId, roleKey: "investor", label: input.label ?? "Investor", signingOrder: input.signingOrder ?? 1, required: true } });
        if (ctx) {
          const action = investor ? "esign_template_role_updated" : "esign_template_role_created";
          await auditLog(tx, { actor: ctx.actorId, action, entity: "esign_template", entityId: templateId, details: { roleId: saved.id, roleKey: "investor" }, ip: ctx.ip });
        }
        return saved;
      }
      const key = input.key ?? "witness";
      const label = input.label ?? "Witness";
      assertSignerUnique(roles, { key, label });
      if (additionalSigners(roles).length >= MAX_ADDITIONAL_SIGNERS) {
        throw new AppError(409, "TOO_MANY_SIGNERS", `An agreement can have at most ${MAX_ADDITIONAL_SIGNERS} signers besides the investor.`);
      }
      const nextOrder = Math.max(1, ...roles.map((r) => r.signingOrder ?? 1)) + 1;
      const created = await tx.esignTemplateRole.create({
        data: { templateId, roleKey: "additional", key, label, prompt: input.prompt, signingOrder: input.signingOrder ?? nextOrder, required: input.required ?? false },
      });
      if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "esign_template_role_created", entity: "esign_template", entityId: templateId, details: { roleId: created.id, roleKey: "additional", key }, ip: ctx.ip });
      return created;
    }),
  );
  return { role: shapeRole(role) };
}

export async function updateTemplateRole(templateId: string, roleId: string, input: UpdateTemplateRoleInput, ctx: AuditContext) {
  const role = await onSignerRace(() =>
    prisma.$transaction(async (tx) => {
      await assertTemplateEditable(tx, templateId);
      const roles = await tx.esignTemplateRole.findMany({ where: { templateId } });
      const existing = roles.find((r) => r.id === roleId);
      if (!existing) throw new NotFoundError("Template role");
      if (isInvestorRole(existing) && input.required === false) throw new AppError(422, INVESTOR_ALWAYS_SIGNS, "The investor always signs the agreement.");
      assertSignerUnique(roles, { id: roleId, label: input.label });
      const updated = await tx.esignTemplateRole.update({
        where: { id: roleId },
        data: { label: input.label, signingOrder: input.signingOrder, required: input.required, prompt: input.prompt },
      });
      await auditLog(tx, { actor: ctx.actorId, action: "esign_template_role_updated", entity: "esign_template", entityId: templateId, details: { roleId, fields: Object.keys(input) }, ip: ctx.ip });
      return updated;
    }),
  );
  return { role: shapeRole(role) };
}

/** A signer with boxes still on the page can't be removed (409): move or delete their boxes first. The investor is never removed. */
export async function deleteTemplateRole(templateId: string, roleId: string, ctx: AuditContext) {
  await prisma.$transaction(async (tx) => {
    await assertTemplateEditable(tx, templateId);
    const existing = await tx.esignTemplateRole.findFirst({ where: { id: roleId, templateId } });
    if (!existing) throw new NotFoundError("Template role");
    if (isInvestorRole(existing)) throw new AppError(409, INVESTOR_ALWAYS_SIGNS, "The investor always signs the agreement, so they can't be removed.");
    const fields = await tx.esignField.count({ where: { templateRoleId: roleId } });
    if (fields > 0) throw new ConflictError(`This signer still has ${fields} box${fields === 1 ? "" : "es"} on the agreement. Move or delete them first.`);
    await tx.esignTemplateRole.delete({ where: { id: roleId } });
    await auditLog(tx, { actor: ctx.actorId, action: "esign_template_role_deleted", entity: "esign_template", entityId: templateId, details: { roleId, roleKey: existing.roleKey }, ip: ctx.ip });
  });
  return { deleted: true as const };
}

/** A field's page must be one the version's PDF has (422 FIELD_PAGE_MISSING). */
async function assertPageExists(templateId: string, page: number) {
  const template = await prisma.esignTemplate.findUnique({ where: { id: templateId } });
  if (!template) throw new NotFoundError("Template");
  const { pageSizes } = await ensureFileFacts(prisma, template);
  if (page > pageSizes.length) {
    throw new AppError(422, "FIELD_PAGE_MISSING", `This PDF has ${pageSizes.length} page${pageSizes.length === 1 ? "" : "s"}, so a box can't go on page ${page}.`, { pageCount: pageSizes.length });
  }
}

async function assertRoleBelongsToTemplate(db: Pick<typeof prisma, "esignTemplateRole">, templateId: string, templateRoleId: string) {
  const role = await db.esignTemplateRole.findFirst({ where: { id: templateRoleId, templateId } });
  if (!role) throw new NotFoundError("Template role");
  return role;
}

/** GET /admin/esign/field-presets: the quick fields (esign/fieldPresets.ts). */
export function listFieldPresets() {
  return { presets: FIELD_PRESETS.map((p) => ({ ...p, defaultSize: { ...p.defaultSize } })) };
}

/** The keys a field's `options` carries that are fixed at creation, like its type: what it must hold and the quick field it came from. */
const FIXED_OPTION_KEYS = ["format", "preset"] as const;

function optionsObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/** The field a create describes: a quick field's own type, fill mode, binding and format, or the base type as sent. */
function resolveFieldSpec(input: CreateFieldInput) {
  const options = optionsObject(input.options);
  for (const key of FIXED_OPTION_KEYS) delete options[key];
  if (input.preset) {
    const preset = fieldPreset(input.preset);
    return {
      type: preset.type,
      fillMode: preset.fillMode,
      dataBinding: preset.dataBinding ?? undefined,
      label: input.label ?? preset.label,
      required: input.required ?? preset.required,
      options: { ...options, ...(preset.format ? { format: preset.format } : {}), preset: preset.key },
      signer: preset.signer,
    };
  }
  return {
    type: input.type!,
    fillMode: input.fillMode!,
    dataBinding: input.dataBinding,
    label: input.label,
    required: input.required ?? true,
    options: input.format ? { ...options, format: input.format } : input.options === undefined ? undefined : options,
    signer: null,
  };
}

export async function createField(templateId: string, input: CreateFieldInput, ctx?: AuditContext) {
  const spec = resolveFieldSpec(input);
  if (spec.fillMode === "auto" && spec.dataBinding && !isKnownDataBinding(spec.dataBinding)) {
    throw new BadRequestError("That isn't one of the details an agreement can be filled with. Choose one from the list.", { dataBinding: spec.dataBinding });
  }
  await assertPageExists(templateId, input.page);

  const field = await prisma.$transaction(async (tx) => {
    await assertTemplateEditable(tx, templateId);
    let templateRoleId = input.templateRoleId;
    if (templateRoleId) {
      const role = await assertRoleBelongsToTemplate(tx, templateId, templateRoleId);
      if (spec.signer === "other_signer" && role.roleKey === "investor") {
        throw new AppError(422, "PRESET_NEEDS_OTHER_SIGNER", "This box is typed by another signer at signing, such as the witness. Choose that signer.");
      }
    } else if (spec.signer === "investor") {
      templateRoleId = (await tx.esignTemplateRole.findFirst({ where: { templateId, roleKey: "investor" }, select: { id: true } }))?.id;
    } else if (spec.signer === "other_signer") {
      throw new AppError(422, "PRESET_NEEDS_OTHER_SIGNER", "This box is typed by another signer at signing, such as the witness. Choose that signer.");
    }
    const created = await tx.esignField.create({
      data: {
        templateId,
        templateRoleId,
        type: spec.type,
        label: spec.label,
        fillMode: spec.fillMode,
        dataBinding: spec.dataBinding,
        page: input.page,
        position: input.position,
        required: spec.required,
        options: spec.options === undefined ? undefined : (spec.options as object),
      },
    });
    if (ctx) {
      await auditLog(tx, {
        actor: ctx.actorId,
        action: "esign_field_created",
        entity: "esign_template",
        entityId: templateId,
        details: { fieldId: created.id, type: spec.type, fillMode: spec.fillMode, dataBinding: spec.dataBinding ?? null, preset: input.preset ?? null, page: input.page },
        ip: ctx.ip,
      });
    }
    return created;
  });
  return { field };
}

/** New options from a PATCH, keeping what is fixed at creation (format, preset) as it was. */
function keepFixedOptions(existing: unknown, next: unknown): Record<string, unknown> {
  const merged = optionsObject(next);
  const before = optionsObject(existing);
  for (const key of FIXED_OPTION_KEYS) {
    delete merged[key];
    if (before[key] !== undefined) merged[key] = before[key];
  }
  return merged;
}

export async function updateField(templateId: string, fieldId: string, input: UpdateFieldInput, ctx?: AuditContext) {
  const existing = await prisma.esignField.findFirst({ where: { id: fieldId, templateId } });
  if (!existing) throw new NotFoundError("Field");
  if (input.page !== undefined) await assertPageExists(templateId, input.page);

  const field = await prisma.$transaction(async (tx) => {
    await assertTemplateEditable(tx, templateId);
    if (input.templateRoleId) await assertRoleBelongsToTemplate(tx, templateId, input.templateRoleId);
    const updated = await tx.esignField.update({
      where: { id: fieldId },
      data: {
        templateRoleId: input.templateRoleId,
        label: input.label,
        page: input.page,
        position: input.position,
        required: input.required,
        options: input.options === undefined ? undefined : (keepFixedOptions(existing.options, input.options) as object),
      },
    });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "esign_field_updated", entity: "esign_template", entityId: templateId, details: { fieldId, fields: Object.keys(input) }, ip: ctx.ip });
    return updated;
  });
  return { field };
}

export async function deleteField(templateId: string, fieldId: string, ctx?: AuditContext) {
  await prisma.$transaction(async (tx) => {
    await assertTemplateEditable(tx, templateId);
    const existing = await tx.esignField.findFirst({ where: { id: fieldId, templateId } });
    if (!existing) throw new NotFoundError("Field");
    await tx.esignField.delete({ where: { id: fieldId } });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "esign_field_deleted", entity: "esign_template", entityId: templateId, details: { fieldId, type: existing.type, dataBinding: existing.dataBinding ?? null }, ip: ctx.ip });
  });
  return { deleted: true as const };
}

// ==========================================================
// Countersignature (Slice 3, 6.4 item 5) — optional, admin-recorded, never required for
// activation. `documents` row, type=agreement, scoped to the investment.
// ==========================================================

export async function presignCountersignatureUpload(investmentId: string, input: CountersignaturePresignInput) {
  const investment = await prisma.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");

  const objectKey = `agreements/${investmentId}/countersigned/${randomUUID()}-${safeFileName(input.fileName)}`;
  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);
  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

// Create-or-replace: a repeat upload (e.g. correcting a bad scan) updates the same row rather
// than accumulating duplicates — there is exactly one "the countersigned copy" per investment.
export async function registerCountersignature(
  investmentId: string,
  adminUserId: string,
  input: RegisterCountersignatureInput,
  ctx?: AuditContext,
) {
  // Under this investment's own countersignature folder, and a real PDF/JPEG/PNG of a sane size.
  assertKeyUnder(input.objectKey, `agreements/${investmentId}/countersigned/`);
  await verifyUploadedObject(input.objectKey, { allowedMimeTypes: ESIGN_COUNTERSIGNATURE_ALLOWED_MIME_TYPES, maxBytes: ESIGN_COUNTERSIGNATURE_MAX_SIZE_BYTES });
  // Investment.investorId points at investor_profiles, not users — Document.userId is the
  // real users FK, so it has to be resolved through the investor profile.
  const investment = await prisma.investment.findUnique({
    where: { id: investmentId },
    include: { investor: true },
  });
  if (!investment) throw new NotFoundError("Investment");

  const existing = await prisma.document.findFirst({ where: { investmentId, type: "agreement" } });
  const now = new Date();

  const countersignature = await prisma.$transaction(async (tx) => {
    const saved = existing
      ? await tx.document.update({
          where: { id: existing.id },
          data: { url: input.objectKey, signed: true, uploadedBy: adminUserId, createdAt: now },
        })
      : await tx.document.create({
          data: {
            userId: investment.investor.userId,
            investmentId,
            type: "agreement",
            url: input.objectKey,
            signed: true,
            uploadedBy: adminUserId,
            createdAt: now,
          },
        });
    await auditLog(tx, { actor: adminUserId, action: "countersignature_registered", entity: "investment", entityId: investmentId, details: { documentId: saved.id, replaced: Boolean(existing) }, ip: ctx?.ip });
    return saved;
  });
  return { countersignature: (await withUploaders([countersignature]))[0] };
}

export async function getCountersignature(investmentId: string, ctx?: AuditContext) {
  const countersignature = await prisma.document.findFirst({ where: { investmentId, type: "agreement" } });
  if (!countersignature) throw new NotFoundError("Countersignature");
  const viewUrl = await getPresignedGetUrl(countersignature.url, S3_PRESIGN_EXPIRY_SECONDS);
  if (ctx) await auditLog(prisma, { actor: ctx.actorId, action: "countersignature_opened", entity: "investment", entityId: investmentId, details: { documentId: countersignature.id }, ip: ctx.ip });
  return { countersignature: (await withUploaders([countersignature]))[0], viewUrl };
}
