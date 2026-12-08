import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { resanitizeContent } from "../../scripts/lib/resanitizeContent";
import { createDraftPackage } from "../factories/catalog";

// The one-off that brings content stored before write-time sanitizing up to the same allowlist.

const DIRTY = '<p onclick="x()">Hello</p><script>alert(1)</script>';

describe("re-sanitising existing package content", () => {
  it("dry run counts and changes nothing; a real run rewrites only what changes, audits each by id, and is idempotent", async () => {
    const pkg = await createDraftPackage();
    const clean = await createDraftPackage();
    await prisma.package.update({ where: { id: pkg.id }, data: { disclaimerText: '<p onclick="y()">Risk</p><script>1</script>' } });
    await prisma.package.update({ where: { id: clean.id }, data: { disclaimerText: "<p>Fine</p>" } });
    const dirtySection = await prisma.packageSection.create({ data: { packageId: pkg.id, blockType: "richtext", content: DIRTY, displayOrder: 1 } });
    const table = await prisma.packageSection.create({ data: { packageId: pkg.id, blockType: "table", content: '<table><tr><td onmouseover="z()">c</td></tr></table>', displayOrder: 2 } });
    const cleanSection = await prisma.packageSection.create({ data: { packageId: clean.id, blockType: "richtext", content: "<p>Fine</p>", displayOrder: 1 } });
    const callout = await prisma.packageSection.create({ data: { packageId: pkg.id, blockType: "callout", content: null, blockData: { variant: "info", body: "<b>plain</b> text" }, displayOrder: 3 } });

    const dry = await resanitizeContent({ dryRun: true });
    expect(dry.sections).toEqual({ scanned: 3, changed: 2 });
    expect(dry.disclaimers).toEqual({ scanned: 2, changed: 1 });
    expect((await prisma.packageSection.findUniqueOrThrow({ where: { id: dirtySection.id } })).content).toBe(DIRTY);
    expect(await prisma.auditLog.count({ where: { action: { in: ["package_content_resanitised", "package_disclaimer_resanitised"] } } })).toBe(0);

    const real = await resanitizeContent();
    expect(real.sections.changed).toBe(2);
    expect(real.disclaimers.changed).toBe(1);
    expect((await prisma.packageSection.findUniqueOrThrow({ where: { id: dirtySection.id } })).content).toBe("<p>Hello</p>");
    expect((await prisma.packageSection.findUniqueOrThrow({ where: { id: table.id } })).content).not.toContain("onmouseover");
    expect((await prisma.packageSection.findUniqueOrThrow({ where: { id: cleanSection.id } })).content).toBe("<p>Fine</p>");
    expect(JSON.stringify((await prisma.packageSection.findUniqueOrThrow({ where: { id: callout.id } })).blockData)).toContain("<b>plain</b> text");
    expect((await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).disclaimerText).toBe("<p>Risk</p>");
    expect((await prisma.package.findUniqueOrThrow({ where: { id: clean.id } })).disclaimerText).toBe("<p>Fine</p>");

    const audits = await prisma.auditLog.findMany({ where: { action: { in: ["package_content_resanitised", "package_disclaimer_resanitised"] } } });
    expect(audits.map((a) => a.entityId).sort()).toEqual([dirtySection.id, table.id, pkg.id].sort());
    expect(audits.every((a) => a.actor === null && a.details === null)).toBe(true);

    const again = await resanitizeContent();
    expect(again.sections.changed + again.disclaimers.changed).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: { in: ["package_content_resanitised", "package_disclaimer_resanitised"] } } })).toBe(3);
  });
});
