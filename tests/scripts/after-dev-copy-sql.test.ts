import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove } from "../factories/refunds";

// deploy/db/03-after-dev-copy.sql, run after the development database is restored on staging (deploy/COPY-DEV-TO-STAGING.md).
// Here on the test database: its staging-only guard is swapped for nothing, the rest runs exactly as written (psql's \set dropped).

const FILE = path.resolve(__dirname, "../../deploy/db/03-after-dev-copy.sql");

function runnableSql(): string {
  const text = readFileSync(FILE, "utf8");
  const start = text.indexOf("-- guard:start");
  const end = text.indexOf("-- guard:end");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return (text.slice(0, start) + text.slice(end))
    .split("\n")
    .filter((line) => !line.startsWith("\\"))
    .join("\n");
}

async function run(): Promise<{ what: string; n: string }[]> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const results = (await client.query(runnableSql())) as unknown as { rows: { what?: string; n: string }[] }[];
    return results.flatMap((r) => r.rows).filter((r): r is { what: string; n: string } => typeof r.what === "string");
  } finally {
    await client.end();
  }
}

const hash = () => createHash("sha256").update(randomUUID()).digest("hex");
const ago = (ms: number) => new Date(Date.now() - ms);

describe("the post-restore reset", () => {
  it("refuses to run anywhere but staging (the guard is in the file)", () => {
    expect(readFileSync(FILE, "utf8")).toContain("IF current_database() <> 'bricketx_portal_staging' THEN");
  });

  it("ends sessions, revokes live links, skips unsent emails, resets payout sending, and touches nothing else", async () => {
    const { user } = await createUser();
    const { user: admin } = await createAdmin();
    const now = new Date();
    const live = await prisma.adminInvitation.create({ data: { userId: admin.id, tokenHash: hash(), createdAt: now, expiresAt: new Date(Date.now() + 3600_000) } });
    const used = await prisma.adminInvitation.create({ data: { userId: user.id, tokenHash: hash(), createdAt: ago(7200_000), expiresAt: new Date(Date.now() + 3600_000), usedAt: ago(3600_000) } });
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const preview = await prisma.packagePreviewLink.create({ data: { packageId: pkg.package.id, tokenHash: hash(), createdBy: admin.id, createdAt: now, expiresAt: new Date(Date.now() + 3600_000) } });

    const row = (status: "pending" | "awaiting_digest" | "sent" | "failed", channel: "email" | "in_app" = "email") =>
      prisma.notification.create({ data: { userId: admin.id, type: "tickets.created", channel, status, createdAt: now, updatedAt: now } });
    const pending = await row("pending");
    const waiting = await row("awaiting_digest");
    const sent = await row("sent");
    const failed = await row("failed");
    const bell = await row("pending", "in_app");
    const digest = await prisma.notificationDigest.create({ data: { userId: user.id, digestDate: new Date(Date.UTC(2026, 0, 1)), itemCount: 1, createdAt: now, updatedAt: now } });
    await prisma.payoutSettings.create({ data: { sendingEnabled: true, minimumPayout: "75.00", updatedBy: admin.id, updatedAt: now } });
    const versionsBefore = await prisma.user.findMany({ select: { id: true, tokenVersion: true } });
    const auditBefore = await prisma.auditLog.count();

    const summary = await run();

    for (const u of await prisma.user.findMany({ select: { id: true, tokenVersion: true } })) {
      expect(u.tokenVersion).toBe(versionsBefore.find((b) => b.id === u.id)!.tokenVersion + 1);
    }
    expect((await prisma.adminInvitation.findUniqueOrThrow({ where: { id: live.id } })).revokedAt).not.toBeNull();
    expect((await prisma.adminInvitation.findUniqueOrThrow({ where: { id: used.id } })).revokedAt).toBeNull();
    expect((await prisma.packagePreviewLink.findUniqueOrThrow({ where: { id: preview.id } })).revokedAt).not.toBeNull();

    const status = async (id: string) => (await prisma.notification.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(pending.id)).toBe("skipped");
    expect(await status(waiting.id)).toBe("skipped");
    expect(await status(sent.id)).toBe("sent");
    expect(await status(failed.id)).toBe("failed");
    expect(await status(bell.id)).toBe("pending");
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: pending.id } })).lastError).toBe("Not sent: copied from the development database");
    expect(await prisma.notificationDigest.findUniqueOrThrow({ where: { id: digest.id } })).toMatchObject({ status: "failed", lastError: "Not sent: copied from the development database" });

    const settings = await prisma.payoutSettings.findUniqueOrThrow({ where: { id: true } });
    expect(settings.sendingEnabled).toBeNull();
    expect(settings.minimumPayout?.toString()).toBe("75");
    expect(await prisma.auditLog.count()).toBe(auditBefore);

    expect(summary.map((r) => [r.what, Number(r.n)])).toEqual([
      ["notifications still to send", 0],
      ["digests still to send", 0],
      ["live admin invitations", 0],
      ["live preview links", 0],
      ["payout sending set explicitly", 0],
      ["outbound payments queued", 0],
    ]);

    // Running it again changes nothing more but the session version.
    await expect(run()).resolves.toHaveLength(6);
  });

  it("refuses, changing nothing, while an outbound refund is queued to send", async () => {
    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound", status: "pending", settlesType: "refund" } })).toBe(1);
    const before = await prisma.user.findMany({ select: { id: true, tokenVersion: true }, orderBy: { id: "asc" } });

    await expect(run()).rejects.toThrow(/1 outbound refund\(s\) are queued to send/);
    expect(await prisma.user.findMany({ select: { id: true, tokenVersion: true }, orderBy: { id: "asc" } })).toEqual(before);
  });
});
