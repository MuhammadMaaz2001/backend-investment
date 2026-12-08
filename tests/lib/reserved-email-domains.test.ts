import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { logger } from "../../src/lib/logger";
import { prisma } from "../../src/lib/prisma";
import { parseEmailAllowlist } from "../../src/lib/emailAllowlist";
import { isReservedEmailDomain } from "../../src/lib/reservedEmailDomains";
import { notificationSkipFor, setReservedDomainSkipForTests } from "../../src/lib/emailDelivery";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { runAdminDigests } from "../../src/notifications/digest";
import { createAdmin, createUser } from "../factories/users";
import { sentEmails } from "../helpers/mailer";

// Reserved test domains (lib/reservedEmailDomains.ts) are never emailed: the real mailer never hands one to the provider, in any
// environment, and where real email is sent a notification for one is `skipped` (lib/emailDelivery.ts). The suite's own accounts live
// at one, so the notification-side skip starts off here and these tests turn it on.

// The real mailer, with the Resend client replaced (the suite's global mock of lib/mailer is bypassed below with importActual).
const { resendSend } = vi.hoisted(() => ({ resendSend: vi.fn(async () => ({ data: { id: "msg_1" }, error: null })) }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSend };
  },
}));

const RESERVED = "Not sent: the address is at a reserved test domain that can never receive email";
const DELIVERABLE = "tests.investment-portal-demo.com";
const saved = { allowlist: env.EMAIL_ALLOWED_RECIPIENTS, sendReal: env.EMAIL_SEND_REAL };

afterEach(() => {
  vi.unstubAllEnvs(); // first: the switch only moves under NODE_ENV=test
  setReservedDomainSkipForTests(false);
  env.EMAIL_ALLOWED_RECIPIENTS = saved.allowlist;
  env.EMAIL_SEND_REAL = saved.sendReal;
  resendSend.mockClear();
  vi.restoreAllMocks();
});

describe("the rule", () => {
  it("reserves the .test, .local, .localhost, .invalid and .example top-level domains and example.com/.net/.org, with subdomains", () => {
    for (const address of [
      "a@example.test",
      "a@test.example.local",
      "a@localhost",
      "a@dev.localhost",
      "a@nowhere.invalid",
      "a@allowed.example",
      "a@example.com",
      "a@mail.example.net",
      "a@deep.sub.example.org",
    ]) {
      expect(isReservedEmailDomain(address), address).toBe(true);
    }
  });

  it("ignores case, surrounding spaces and a trailing dot", () => {
    expect(isReservedEmailDomain("  Person@Example.COM ")).toBe(true);
    expect(isReservedEmailDomain("person@example.TEST.")).toBe(true);
  });

  it("leaves every other domain, look-alikes included", () => {
    for (const address of [
      "a@gmail.com",
      `a@${DELIVERABLE}`,
      "a@example.co",
      "a@myexample.com",
      "a@example.com.evil.net",
      "a@testing.io",
      "a@local.dev",
      "a@test.com",
    ]) {
      expect(isReservedEmailDomain(address), address).toBe(false);
    }
  });
});

describe("the real mailer: never to the provider, with no switch", () => {
  const load = () => vi.importActual<typeof import("../../src/lib/mailer")>("../../src/lib/mailer");

  it("does not send to a reserved domain, does not throw, and logs the subject but never the address", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const info = vi.spyOn(logger, "info");
    const { sendEmail } = await load();
    await expect(sendEmail("someone@example.local", "Your code", "654321")).resolves.toBeUndefined();
    await expect(sendEmail("someone@example.com", "Hello", "Body")).resolves.toBeUndefined();
    expect(resendSend).not.toHaveBeenCalled();
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("reserved test domain");
    expect(logged).not.toContain("someone");
    expect(logged).not.toContain("654321");
  });

  it("still sends to any other address", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const { sendEmail } = await load();
    await sendEmail(`person@${DELIVERABLE}`, "Hello", "Body");
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("an allowlist cannot open a reserved domain", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@example.test");
    const { sendEmail } = await load();
    await sendEmail("listed@example.test", "Hello", "Body");
    expect(resendSend).not.toHaveBeenCalled();
  });
});

describe("the notification-side reason", () => {
  it("is the allowlist's first, then the reserved domain's, and none for a deliverable address", () => {
    setReservedDomainSkipForTests(true);
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist(`@${DELIVERABLE}`);
    expect(notificationSkipFor("a@example.test")?.reason).toMatch(/set up to allow/);
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    expect(notificationSkipFor("a@example.test")).toMatchObject({ reason: RESERVED.replace("Not sent: ", ""), log: "the recipient is at a reserved test domain" });
    expect(notificationSkipFor(`a@${DELIVERABLE}`)).toBeNull();
  });

  it("is none where real email is off (development): the email still goes to the local outbox, where its codes are read", () => {
    setReservedDomainSkipForTests(true);
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    env.EMAIL_SEND_REAL = false;
    expect(notificationSkipFor("admin@example.local")).toBeNull();
  });

  it("starts off in the test suite only, and only a test process can change it", () => {
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    expect(notificationSkipFor("a@example.test")).toBeNull();
    for (const nodeEnv of ["production", "development", ""]) {
      vi.stubEnv("NODE_ENV", nodeEnv);
      expect(() => setReservedDomainSkipForTests(false), nodeEnv).toThrow(/only be changed while testing/);
    }
  });
});

async function emailRow(userId: string, type = "investor.bank_details_changed") {
  const now = new Date();
  return prisma.notification.create({ data: { userId, type, channel: "email", createdAt: now, updatedAt: now } });
}

describe("dispatch", () => {
  it("skips a reserved address (never retried, the address in no log) and sends a deliverable one", async () => {
    setReservedDomainSkipForTests(true);
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const { user: reserved } = await createUser({ email: `demo-${Date.now()}@example.test` });
    const { user: real } = await createUser({ email: `demo-${Date.now()}@${DELIVERABLE}` });
    const toReserved = await emailRow(reserved.id);
    const toReal = await emailRow(real.id);
    const info = vi.spyOn(logger, "info");

    await dispatchNotification(toReserved.id);
    await dispatchNotification(toReal.id);
    await dispatchNotification(toReserved.id); // a redelivered job changes nothing

    expect(sentEmails.map((e) => e.to)).toEqual([real.email]);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: toReserved.id } })).toMatchObject({ status: "skipped", lastError: RESERVED, sentAt: null, attempts: 0 });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: toReal.id } })).status).toBe("sent");
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("reserved test domain");
    expect(logged).not.toContain(reserved.email);
  });

  it("with the skip off (the suite's default), the row is sent as before", async () => {
    const { user } = await createUser();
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

  it("builds no digest for an admin at a reserved domain: their rows are skipped; a deliverable admin's digest goes", async () => {
    setReservedDomainSkipForTests(true);
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const { user: real } = await createAdmin({ email: `admin-${Date.now()}@${DELIVERABLE}` });
    const { user: reserved } = await createAdmin({ email: `admin-${Date.now()}@example.local` });
    await waiting(real.id);
    const held = await waiting(reserved.id);
    const info = vi.spyOn(logger, "info");

    expect(await runAdminDigests()).toEqual({ built: 1, sent: 1, failed: 0, retrying: 0 });
    expect(sentEmails.map((e) => e.to)).toEqual([real.email]);
    expect(await prisma.notificationDigest.count({ where: { userId: reserved.id } })).toBe(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ status: "skipped", lastError: RESERVED, digestId: null });
    expect(JSON.stringify(info.mock.calls)).not.toContain(reserved.email);
  });

  it("closes a digest already built for a reserved address: rows skipped, never sent, never retried", async () => {
    const { user: reserved } = await createAdmin({ email: `admin-late-${Date.now()}@example.com` });
    const row = await waiting(reserved.id);
    const now = new Date();
    const digest = await prisma.notificationDigest.create({ data: { userId: reserved.id, digestDate: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), itemCount: 1, createdAt: now, updatedAt: now } });
    await prisma.notification.update({ where: { id: row.id }, data: { digestId: digest.id } });

    setReservedDomainSkipForTests(true);
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 1, retrying: 0 });
    expect(sentEmails).toHaveLength(0);
    expect(await prisma.notificationDigest.findUniqueOrThrow({ where: { id: digest.id } })).toMatchObject({ status: "failed", lastError: RESERVED });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("skipped");
    expect(await runAdminDigests()).toEqual({ built: 0, sent: 0, failed: 0, retrying: 0 });
  });
});
