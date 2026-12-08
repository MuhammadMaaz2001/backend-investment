import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { NOTIFICATION_MAX_ATTEMPTS } from "../../src/config/constants";
import { createUser } from "../factories/users";
import { failNextSends, sentEmails } from "../helpers/mailer";

async function createRawNotification(userId: string, type = "investor.bank_details_changed") {
  const now = new Date();
  return prisma.notification.create({
    data: { userId, type, channel: "email", createdAt: now, updatedAt: now },
  });
}

// Unit-level coverage of the dispatch job's core send-or-skip logic, called directly rather
// than through a real BullMQ Worker — deterministic and fast, and exactly what the worker's
// processor calls (jobs/notificationWorker.ts). Wiring the job through a real queue/worker is
// covered separately in tests/notifications/kyc-wiring.test.ts.
describe("dispatchNotification", () => {
  it("sends the email and marks the notification sent", async () => {
    const { user } = await createUser();
    const notification = await createRawNotification(user.id);

    await dispatchNotification(notification.id);

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].to).toBe(user.email);

    const fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("sent");
    expect(fresh.attempts).toBe(1);
    expect(fresh.sentAt).not.toBeNull();
    expect(fresh.lastError).toBeNull();
  });

  it("is idempotent — a retried/redelivered call never sends the same email twice", async () => {
    const { user } = await createUser();
    const notification = await createRawNotification(user.id);

    await dispatchNotification(notification.id);
    await dispatchNotification(notification.id); // simulates a redelivered job for an already-sent row
    await dispatchNotification(notification.id);

    expect(sentEmails).toHaveLength(1);
    const fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("sent");
    expect(fresh.attempts).toBe(1); // only the first, successful call incremented it
  });

  it("retries a failing send, recovers, and records exactly one send once it succeeds", async () => {
    const { user } = await createUser();
    const notification = await createRawNotification(user.id);
    failNextSends(2, "Provider down");

    await expect(dispatchNotification(notification.id)).rejects.toThrow("Provider down");
    let fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("pending");
    expect(fresh.attempts).toBe(1);
    expect(fresh.lastError).toBe("Provider down");

    await expect(dispatchNotification(notification.id)).rejects.toThrow("Provider down");
    fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("pending");
    expect(fresh.attempts).toBe(2);

    await dispatchNotification(notification.id); // 3rd attempt — the mailer stub succeeds now
    fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("sent");
    expect(fresh.attempts).toBe(3);
    expect(fresh.lastError).toBeNull();
    expect(sentEmails).toHaveLength(1); // only the successful 3rd attempt actually sent
  });

  it("gives up after the bounded number of attempts and leaves a permanent failure record", async () => {
    const { user } = await createUser();
    const notification = await createRawNotification(user.id);
    failNextSends(NOTIFICATION_MAX_ATTEMPTS, "Provider permanently down");

    for (let i = 1; i < NOTIFICATION_MAX_ATTEMPTS; i++) {
      await expect(dispatchNotification(notification.id)).rejects.toThrow("Provider permanently down");
    }
    // The final attempt does NOT throw — attempts is now exhausted, so the job should be
    // allowed to complete (no more BullMQ retries) rather than fail forever.
    await expect(dispatchNotification(notification.id)).resolves.toBeUndefined();

    const fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.status).toBe("failed");
    expect(fresh.attempts).toBe(NOTIFICATION_MAX_ATTEMPTS);
    expect(fresh.lastError).toBe("Provider permanently down");
    expect(sentEmails).toHaveLength(0); // never actually succeeded — the bounce is recorded, not silently dropped

    // A bounced email must not disappear silently: calling dispatch again on an already-failed
    // notification must not resurrect it into another send attempt.
    await dispatchNotification(notification.id);
    expect(sentEmails).toHaveLength(0);
  });
});
