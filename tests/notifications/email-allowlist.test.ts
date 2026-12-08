import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { logger } from "../../src/lib/logger";
import { prisma } from "../../src/lib/prisma";
import { parseEmailAllowlist } from "../../src/lib/emailAllowlist";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { runAdminDigests } from "../../src/notifications/digest";
import { createAdmin, createUser } from "../factories/users";
import { sentEmails } from "../helpers/mailer";

// EMAIL_ALLOWED_RECIPIENTS on the notification path: a row for an address the server may not mail is `skipped` (never `failed`,
// never `sent`), the bell keeps it, and nothing is retried. Unset, nothing changes (the rest of tests/notifications).

const saved = env.EMAIL_ALLOWED_RECIPIENTS;
afterEach(() => {
  env.EMAIL_ALLOWED_RECIPIENTS = saved;
  vi.restoreAllMocks();
});

const NOT_ALLOWED = "Not sent: this server only emails the addresses it is set up to allow";

async function emailRow(userId: string, type = "investor.bank_details_changed") {
  const now = new Date();
  return prisma.notification.create({ data: { userId, type, channel: "email", createdAt: now, updatedAt: now } });
}

describe("dispatch", () => {
  it("sends to an allowed address and skips any other, logging neither address", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@allowed.example");
    const { user: inside } = await createUser({ email: `inside-${Date.now()}@allowed.example` });
    const { user: outside } = await createUser({ email: `outside-${Date.now()}@elsewhere.example` });
    const toInside = await emailRow(inside.id);
    const toOutside = await emailRow(outside.id);
    const info = vi.spyOn(logger, "info");

    await dispatchNotification(toInside.id);
    await dispatchNotification(toOutside.id);
    await dispatchNotification(toOutside.id); // a redelivered job changes nothing

    expect(sentEmails.map((e) => e.to)).toEqual([inside.email]);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: toInside.id } })).status).toBe("sent");
    const skipped = await prisma.notification.findUniqueOrThrow({ where: { id: toOutside.id } });
    expect(skipped).toMatchObject({ status: "skipped", lastError: NOT_ALLOWED, sentAt: null, attempts: 0 });
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("not on EMAIL_ALLOWED_RECIPIENTS");
    expect(logged).not.toContain(outside.email);
    expect(logged).not.toContain(inside.email);
  });

  it("an exact address is allowed while the rest of its domain is not", async () => {
    const { user: listed } = await createUser({ email: `listed-${Date.now()}@shared.example` });
    const { user: neighbour } = await createUser({ email: `neighbour-${Date.now()}@shared.example` });
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist(listed.email.toUpperCase());
    const a = await emailRow(listed.id);
    const b = await emailRow(neighbour.id);
    await dispatchNotification(a.id);
    await dispatchNotification(b.id);
    expect(sentEmails.map((e) => e.to)).toEqual([listed.email]);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("skipped");
  });

  it("with no allowlist, sends as before", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const { user } = await createUser({ email: `anyone-${Date.now()}@elsewhere.example` });
    const row = await emailRow(user.id);
    await dispatchNotification(row.id);
    expect(sentEmails.map((e) => e.to)).toEqual([user.email]);
  });
});

describe("the admins' daily digest", () => {
  async function waiting(userId: string) {
    const at = new Date(Date.now() - 60_000);
    return prisma.notification.create({ data: { userId, type: "tickets.created", channel: "email", status: "awaiting_digest", payload: { ticketId: "00000000-0000-4000-8000-000000000001" }, createdAt: at, updatedAt: at } });
  }

  it("builds no digest for an admin not allowed: their waiting rows are skipped, an allowed admin's digest goes", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@allowed.example");
    const { user: inside } = await createAdmin({ email: `admin-in-${Date.now()}@allowed.example` });
    const { user: outside } = await createAdmin({ email: `admin-out-${Date.now()}@elsewhere.example` });
    await waiting(inside.id);
    const held = await waiting(outside.id);

    expect(await runAdminDigests()).toEqual({ built: 1, sent: 1, failed: 0, retrying: 0 });
    expect(sentEmails.map((e) => e.to)).toEqual([inside.email]);
    expect(await prisma.notificationDigest.count({ where: { userId: outside.id } })).toBe(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ status: "skipped", lastError: NOT_ALLOWED, digestId: null });
  });

  it("closes a digest built before the allowlist excluded its admin: rows skipped, never sent, never retried", async () => {
    const { user: outside } = await createAdmin({ email: `admin-late-${Date.now()}@elsewhere.example` });
    const row = await waiting(outside.id);
    // A pending digest already holding the row, as one built before the allowlist was set (or a restored database) leaves it.
    const now = new Date();
    const digest = await prisma.notificationDigest.create({ data: { userId: outside.id, digestDate: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), itemCount: 1, createdAt: now, updatedAt: now } });
    await prisma.notification.update({ where: { id: row.id }, data: { digestId: digest.id } });

    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@allowed.example");
    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 1, retrying: 0 });
    expect(sentEmails).toHaveLength(0);
    expect(await prisma.notificationDigest.findUniqueOrThrow({ where: { id: digest.id } })).toMatchObject({ status: "failed", lastError: NOT_ALLOWED });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("skipped");
    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 0, retrying: 0 });
  });
});
