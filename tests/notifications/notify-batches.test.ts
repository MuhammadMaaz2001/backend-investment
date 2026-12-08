import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { notifyMany } from "../../src/notifications/service";

// notifyMany writes in batches (a package update tells every holder): the result must be the same as one row per person per channel, however many.

async function makeUsers(count: number): Promise<string[]> {
  const now = new Date();
  const rows = Array.from({ length: count }, () => ({ id: randomUUID(), email: `batch-${randomUUID()}@test.example.local`, password: "not-a-real-hash", status: "active" as const, emailVerified: true, createdAt: now, updatedAt: now }));
  await prisma.user.createMany({ data: rows });
  return rows.map((r) => r.id);
}

describe("notifyMany in batches", () => {
  it("an in-app event for more people than one batch writes one finished bell row each, and returns nothing to dispatch", async () => {
    const userIds = await makeUsers(1100);
    const { notificationIds } = await prisma.$transaction((tx) => notifyMany(tx, { type: "package.update_published", userIds: [...userIds, ...userIds.slice(0, 50)], payload: { packageId: randomUUID() } }));
    expect(notificationIds).toEqual([]);
    const rows = await prisma.notification.findMany({ where: { type: "package.update_published" } });
    expect(rows).toHaveLength(1100);
    expect(new Set(rows.map((r) => r.userId)).size).toBe(1100);
    expect(rows.every((r) => r.channel === "in_app" && r.status === "sent" && r.sentAt !== null && r.read === false)).toBe(true);
  });

  it("an event with an email channel too returns every email row's id, pending, across batches", async () => {
    const userIds = await makeUsers(520);
    const { notificationIds } = await prisma.$transaction((tx) => notifyMany(tx, { type: "kyc.case_awaiting_review", userIds, payload: { kycId: randomUUID() } }));
    expect(notificationIds).toHaveLength(520);
    const emails = await prisma.notification.findMany({ where: { id: { in: notificationIds } } });
    expect(emails.every((r) => r.channel === "email" && r.status === "pending")).toBe(true);
    expect(await prisma.notification.count({ where: { type: "kyc.case_awaiting_review", channel: "in_app", status: "sent" } })).toBe(520);
  });

  it("nobody to tell writes nothing", async () => {
    const { notificationIds } = await prisma.$transaction((tx) => notifyMany(tx, { type: "package.update_published", userIds: [], payload: {} }));
    expect(notificationIds).toEqual([]);
    expect(await prisma.notification.count()).toBe(0);
  });
});
