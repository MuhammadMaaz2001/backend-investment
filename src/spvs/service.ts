import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { NotFoundError } from "../errors/AppError";
import { CreateSpvInput, UpdateSpvInput } from "./schema";

// A4
export async function listSpvs() {
  const spvs = await prisma.spv.findMany({ orderBy: { name: "asc" } });
  return { spvs };
}

// A5
export async function createSpv(input: CreateSpvInput, ctx?: AuditContext) {
  const spv = await prisma.$transaction(async (tx) => {
    const created = await tx.spv.create({
      data: {
        name: input.name,
        jurisdiction: input.jurisdiction,
        active: input.active,
      },
    });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "spv_created", entity: "spv", entityId: created.id, details: { jurisdiction: input.jurisdiction }, ip: ctx.ip });
    return created;
  });
  return { spv };
}

// A6
export async function updateSpv(id: string, input: UpdateSpvInput, ctx?: AuditContext) {
  const existing = await prisma.spv.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("SPV");

  const spv = await prisma.$transaction(async (tx) => {
    const updated = await tx.spv.update({
      where: { id },
      data: {
        name: input.name,
        active: input.active,
      },
    });
    if (ctx) await auditLog(tx, { actor: ctx.actorId, action: "spv_updated", entity: "spv", entityId: id, details: { fields: Object.keys(input), activeFrom: existing.active, activeTo: updated.active }, ip: ctx.ip });
    return updated;
  });
  return { spv };
}
