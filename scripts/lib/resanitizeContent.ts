/**
 * One-off: runs the write-time HTML allowlist (src/lib/sanitizeRichHtml.ts) over package content that was stored before it
 * existed - richtext/table sections and each package's disclaimer - and rewrites only the rows it changes. Idempotent (sanitizing
 * clean HTML changes nothing). Each rewritten row gets one audit entry naming the row, never its content.
 *
 * Left alone on purpose: `investments.disclaimer_accepted_text` is the record of exactly what an investor accepted and is never
 * edited; callout and metrics blocks are plain text, not HTML.
 */
import { auditLog } from "../../src/lib/auditLog";
import { sanitizeRichHtml } from "../../src/lib/sanitizeRichHtml";
import { prisma } from "../../src/lib/prisma";

export interface ResanitizeReport {
  sections: { scanned: number; changed: number };
  disclaimers: { scanned: number; changed: number };
  /** Ids of the rows that changed (or would, on a dry run). */
  changedIds: { sections: string[]; packages: string[] };
}

export async function resanitizeContent(options: { dryRun?: boolean } = {}): Promise<ResanitizeReport> {
  const report: ResanitizeReport = { sections: { scanned: 0, changed: 0 }, disclaimers: { scanned: 0, changed: 0 }, changedIds: { sections: [], packages: [] } };

  const sections = await prisma.packageSection.findMany({ where: { blockType: { in: ["richtext", "table"] }, content: { not: null } }, select: { id: true, content: true } });
  for (const s of sections) {
    report.sections.scanned += 1;
    const clean = sanitizeRichHtml(s.content!);
    if (clean === s.content) continue;
    report.sections.changed += 1;
    report.changedIds.sections.push(s.id);
    if (options.dryRun) continue;
    await prisma.$transaction(async (tx) => {
      await tx.packageSection.update({ where: { id: s.id }, data: { content: clean } });
      await auditLog(tx, { actor: null, action: "package_content_resanitised", entity: "package_section", entityId: s.id });
    });
  }

  const packages = await prisma.package.findMany({ where: { disclaimerText: { not: null } }, select: { id: true, disclaimerText: true } });
  for (const p of packages) {
    report.disclaimers.scanned += 1;
    const clean = sanitizeRichHtml(p.disclaimerText!);
    if (clean === p.disclaimerText) continue;
    report.disclaimers.changed += 1;
    report.changedIds.packages.push(p.id);
    if (options.dryRun) continue;
    await prisma.$transaction(async (tx) => {
      await tx.package.update({ where: { id: p.id }, data: { disclaimerText: clean } });
      await auditLog(tx, { actor: null, action: "package_disclaimer_resanitised", entity: "package", entityId: p.id });
    });
  }
  return report;
}
