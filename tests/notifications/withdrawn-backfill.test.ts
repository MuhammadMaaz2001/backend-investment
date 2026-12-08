import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { dataRoomAdmin, holder } from "../factories/dataRoom";
import { categoryOnPackage, insertProject, insertProjectUpdate } from "../factories/categoryProjects";

// The one-off backfill in migration 20261028071100_notification_withdrawn_at, run again here on rows shaped like the ones written
// before it (a project-update notice naming only the project): each is linked to its update only where exactly one fits, and a
// notice for an update already retracted leaves the bell.
const MIGRATION = join(__dirname, "../../prisma/migrations/20261028071100_notification_withdrawn_at/migration.sql");
const backfillStatements = () =>
  readFileSync(MIGRATION, "utf8")
    .split(/;\s*\n/)
    .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    .filter((statement) => statement.startsWith("UPDATE"));

const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

async function oldNotice(userId: string, projectId: string, createdAt: Date) {
  return prisma.notification.create({
    data: { userId, type: "category.project_update_published", channel: "in_app", payload: { projectId }, status: "sent", sentAt: createdAt, createdAt, updatedAt: createdAt },
  });
}

describe("the withdrawn-notice backfill", () => {
  it("links each old notice to the one update published just before it, and withdraws those whose update is retracted", async () => {
    expect(backfillStatements()).toHaveLength(2);
    const admin = await dataRoomAdmin();
    const { categoryId, packageId } = await categoryOnPackage();
    const reader = await holder(packageId);
    const project = await insertProject(categoryId, admin.user.id);
    const crowded = await insertProject(categoryId, admin.user.id, { name: "South pit" });
    const t = new Date("2026-10-01T10:00:00.000Z");

    const live = await insertProjectUpdate(project.id, admin.user.id, "published", "Live", t);
    const liveNotice = await oldNotice(reader.user.id, project.id, at(t, 40));
    const retracted = await insertProjectUpdate(project.id, admin.user.id, "retracted", "Gone", at(t, 60_000));
    const retractedNotice = await oldNotice(reader.user.id, project.id, at(t, 60_040));
    // Two updates of one project inside the window: which one a notice announced cannot be told, so it is left alone.
    await insertProjectUpdate(crowded.id, admin.user.id, "retracted", "A", t);
    await insertProjectUpdate(crowded.id, admin.user.id, "published", "B", at(t, 1_000));
    const ambiguous = await oldNotice(reader.user.id, crowded.id, at(t, 1_040));
    // Nothing published in the 5 seconds before it.
    const orphan = await oldNotice(reader.user.id, project.id, at(t, 30_000));

    for (const statement of backfillStatements()) await prisma.$executeRawUnsafe(statement);

    const read = async (id: string) => prisma.notification.findUniqueOrThrow({ where: { id } });
    expect((await read(liveNotice.id)).payload).toEqual({ projectId: project.id, updateId: live.id });
    expect((await read(liveNotice.id)).withdrawnAt).toBeNull();
    expect((await read(retractedNotice.id)).payload).toEqual({ projectId: project.id, updateId: retracted.id });
    expect((await read(retractedNotice.id)).withdrawnAt).toBeInstanceOf(Date);
    expect((await read(ambiguous.id)).payload).toEqual({ projectId: crowded.id });
    expect((await read(ambiguous.id)).withdrawnAt).toBeNull();
    expect((await read(orphan.id)).payload).toEqual({ projectId: project.id });

    // Run twice, nothing more changes.
    const before = await prisma.notification.findMany({ orderBy: { id: "asc" } });
    for (const statement of backfillStatements()) await prisma.$executeRawUnsafe(statement);
    expect(await prisma.notification.findMany({ orderBy: { id: "asc" } })).toEqual(before);
  });
});
