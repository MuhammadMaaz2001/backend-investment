import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { notify, notifyMany } from "../../src/notifications/service";
import { createUser } from "../factories/users";

describe("notifications/service — transactional rule", () => {
  it("writes a notification row inside the given transaction", async () => {
    const { user } = await createUser();

    const { notificationIds } = await prisma.$transaction((tx) =>
      notify(tx, { type: "kyc.case_awaiting_review", userId: user.id, payload: { kycId: "test" } }),
    );

    expect(notificationIds).toHaveLength(1);
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: notificationIds[0] } });
    expect(row.userId).toBe(user.id);
    expect(row.type).toBe("kyc.case_awaiting_review");
    expect(row.channel).toBe("email");
    expect(row.status).toBe("pending"); // not dispatched yet — that's a separate, explicit step
  });

  it("creates one row per recipient for notifyMany, deduping repeated userIds", async () => {
    const { user: a } = await createUser();
    const { user: b } = await createUser();

    const { notificationIds } = await prisma.$transaction((tx) =>
      notifyMany(tx, { type: "kyc.case_awaiting_review", userIds: [a.id, b.id, a.id] }),
    );

    expect(notificationIds).toHaveLength(2);
    const rows = await prisma.notification.findMany({ where: { id: { in: notificationIds } } });
    expect(rows.map((r) => r.userId).sort()).toEqual([a.id, b.id].sort());
  });

  // The core guarantee: "a notification can never exist for something that didn't happen, or
  // be lost because the transaction rolled back." notify() only ever writes inside the tx it's
  // given — if that transaction rolls back for ANY reason, the row must never have existed.
  it("leaves no notification row if the enclosing transaction rolls back", async () => {
    const { user } = await createUser();

    await expect(
      prisma.$transaction(async (tx) => {
        await notify(tx, { type: "kyc.approved", userId: user.id });
        throw new Error("simulated failure after the notification write");
      }),
    ).rejects.toThrow("simulated failure after the notification write");

    const count = await prisma.notification.count({ where: { userId: user.id } });
    expect(count).toBe(0);
  });
});
