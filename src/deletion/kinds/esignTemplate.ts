import { NotFoundError } from "../../errors/AppError";
import { lockTemplateName } from "../../esign/templateLocks";
import { blockIf, nonZero, type DeletionBlocker, type DeletionKindDefinition, type Tx } from "../types";

/**
 * A draft agreement version nobody has used: discarding it is how a version is abandoned. Only a draft (a published or archived version is
 * kept for good: signed agreements point at it), with no publish request waiting for it and no envelope. A withdrawn or rejected request
 * stays in the history; the Approval Center then describes it from the request itself ("Draft version 9 (discarded)"). Its roles and fields go with it; its PDF too, unless another version shares the same file (a copy made on the same PDF).
 */
export const esignTemplateDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    const probe = await tx.esignTemplate.findUnique({ where: { id }, select: { name: true } });
    if (!probe) throw new NotFoundError("Template");
    // The name's lock first, as a publish and a new version take it, then the row.
    await lockTemplateName(tx, probe.name);
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM esign_templates WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundError("Template");
  },

  async inspect(db: Tx, id: string) {
    const template = await db.esignTemplate.findUnique({ where: { id }, select: { name: true, displayName: true, version: true, status: true, baseFileUrl: true } });
    if (!template) throw new NotFoundError("Template");
    const [pendingPublish, envelopes, copies, roles, fields, sharingFile] = await Promise.all([
      db.approvalRequest.count({ where: { entityType: "esign_template", entityId: id, status: "pending" } }),
      db.esignEnvelope.count({ where: { templateId: id } }),
      db.esignTemplate.count({ where: { copiedFromId: id } }),
      db.esignTemplateRole.count({ where: { templateId: id } }),
      db.esignField.count({ where: { templateId: id } }),
      db.esignTemplate.count({ where: { baseFileUrl: template.baseFileUrl, id: { not: id } } }),
    ]);

    const blockers: DeletionBlocker[] = [];
    if (template.status !== "draft") blockers.push({ code: "TEMPLATE_NOT_DRAFT", message: "Only a draft version can be discarded. A published version is kept for good, because signed agreements point at it." });
    blockIf(blockers, pendingPublish, "TEMPLATE_PUBLISH_PENDING", "A publish request for this draft is waiting. Withdraw it first, then discard the draft.");
    blockIf(blockers, envelopes, "TEMPLATE_HAS_ENVELOPES", "Agreements have been started on this version, so it cannot be discarded.");
    blockIf(blockers, copies, "TEMPLATE_WAS_COPIED", "Another version was copied from this one, so it cannot be discarded.");

    return {
      subject: { name: template.name, title: template.displayName, version: String(template.version) },
      blockers,
      willDelete: nonZero({ roles, fields }),
      files: { keys: sharingFile > 0 ? [] : [template.baseFileUrl], prefixes: [] },
    };
  },

  async remove(tx, id) {
    await tx.esignField.deleteMany({ where: { templateId: id } });
    await tx.esignTemplateRole.deleteMany({ where: { templateId: id } });
    await tx.esignTemplate.delete({ where: { id } });
  },
};
