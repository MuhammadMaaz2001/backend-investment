import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { AppError, NotFoundError } from "../errors/AppError";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../config/constants";

type Db = Prisma.TransactionClient | typeof prisma;

// ==========================================================
// Which agreement a package's investors sign: a template NAME per package (package_agreement_templates), so each new published version of
// that name reaches it; no row = the default agreement. admin | super_admin, audited, no approval. Only new envelopes are affected: an
// envelope keeps the version it started on.
// ==========================================================

/** The template name a package's new agreements are drawn from. */
export async function agreementTemplateNameFor(db: Db, packageId: string): Promise<string> {
  const row = await db.packageAgreementTemplate.findUnique({ where: { packageId }, select: { templateName: true } });
  return row?.templateName ?? PRIMARY_AGREEMENT_TEMPLATE_NAME;
}

async function view(db: Db, packageId: string) {
  const row = await db.packageAgreementTemplate.findUnique({ where: { packageId } });
  const name = row?.templateName ?? PRIMARY_AGREEMENT_TEMPLATE_NAME;
  const live = await db.esignTemplate.findFirst({ where: { name, status: "active" }, select: { id: true, version: true, displayName: true } });
  return {
    packageId,
    templateName: row?.templateName ?? null,
    isDefault: row === null,
    effectiveTemplateName: name,
    liveVersion: live ? { id: live.id, version: live.version, title: live.displayName } : null,
    assignedAt: row?.assignedAt.toISOString() ?? null,
  };
}

/** GET /admin/packages/:id/agreement-template. */
export async function getPackageAgreementTemplate(packageId: string) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { id: true } });
  if (!pkg) throw new NotFoundError("Package");
  return { agreementTemplate: await view(prisma, packageId) };
}

/**
 * PUT /admin/packages/:id/agreement-template `{templateName}` (null = back to the default). The name must have a published version (422
 * TEMPLATE_NOT_PUBLISHED), so a package can never be left with nothing to sign. The same choice again writes nothing.
 */
export async function setPackageAgreementTemplate(packageId: string, input: { templateName: string | null }, ctx: AuditContext) {
  await prisma.$transaction(async (tx) => {
    // FOR UPDATE: waits for (and then blocks) a permanent delete of the package, which takes the same lock.
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM packages WHERE id = ${packageId}::uuid FOR UPDATE`;
    if (found.length === 0) throw new NotFoundError("Package");
    const before = await tx.packageAgreementTemplate.findUnique({ where: { packageId } });
    const previous = before?.templateName ?? null;
    if (previous === input.templateName) return;

    if (input.templateName !== null) {
      const live = await tx.esignTemplate.findFirst({ where: { name: input.templateName, status: "active" }, select: { id: true } });
      if (!live) throw new AppError(422, "TEMPLATE_NOT_PUBLISHED", "This agreement has no published version yet, so it can't be given to a package. Publish a version of it first.");
      await tx.packageAgreementTemplate.upsert({
        where: { packageId },
        create: { packageId, templateName: input.templateName, assignedBy: ctx.actorId, assignedAt: new Date() },
        update: { templateName: input.templateName, assignedBy: ctx.actorId, assignedAt: new Date() },
      });
    } else {
      await tx.packageAgreementTemplate.deleteMany({ where: { packageId } });
    }
    await auditLog(tx, {
      actor: ctx.actorId,
      action: "package_agreement_template_assigned",
      entity: "package",
      entityId: packageId,
      details: { templateName: input.templateName, previousTemplateName: previous },
      ip: ctx.ip ?? undefined,
    });
  });
  return { agreementTemplate: await view(prisma, packageId) };
}
