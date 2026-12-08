import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { createAdmin, createUser } from "../factories/users";
import { createSubmittableIndividualKyc, createScreeningResult } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { failNextSends, sentEmails } from "../helpers/mailer";

// A real BullMQ Worker against the isolated test Redis DB — this is what proves the actual
// queue plumbing works (notify() -> enqueueDispatch() -> a real job -> dispatchNotification()),
// not just the pieces in isolation (see tests/notifications/dispatch.test.ts for those).
let worker: Worker;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

async function waitForNotification(
  where: { userId: string; type: string; channel?: "email" | "in_app" },
  timeoutMs = 5000,
): Promise<{ id: string; status: string; attempts: number }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = await prisma.notification.findFirst({ where, orderBy: { createdAt: "desc" } });
    if (row && row.status !== "pending") return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for notification ${JSON.stringify(where)} to leave "pending"`);
}

// An investor hears of a KYC decision in the bell AND by email (October 26): both say only that there is an update. The email names no
// outcome and carries none of the case: never the reviewer's notes or anything else from it; nor does the bell's fixed copy.
async function expectDecisionNotice(userId: string, email: string, type: string, secrets: string[]) {
  const rows = await prisma.notification.findMany({ where: { userId, type }, orderBy: { channel: "asc" } });
  expect(rows.map((r) => r.channel)).toEqual(["email", "in_app"]);
  const sent = await waitForNotification({ userId, type, channel: "email" });
  expect(sent.status).toBe("sent");
  const mails = sentEmails.filter((e) => e.to === email);
  expect(mails.map((e) => e.subject)).toEqual(["An update on your KYC application"]);
  for (const secret of secrets) expect(`${mails[0].body}${mails[0].html}`).not.toContain(secret);
  const bell = await request(app).get("/notifications").set(authHeaderFor(userId));
  expect(bell.body.items.map((i: { type: string }) => i.type)).toContain(type);
  for (const secret of secrets) expect(JSON.stringify(bell.body)).not.toContain(secret);
}

async function seedApprovableCase() {
  const { user, investorProfile } = await createUser();
  const profile = await createSubmittableIndividualKyc(investorProfile.id);
  // Satisfy the approval safety net (sanctions+pep clear for the applicant) so a "decision:
  // approve" call in these tests isn't blocked by an unrelated rule.
  await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });
  await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });
  // A decision is taken on a submitted case (kyc/adminService.ts's status guard).
  await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "submitted", submittedAt: new Date() } });
  return { user, investorProfile, profile };
}

describe("KYC notifications wiring", () => {
  it("B9 submit creates an investor notification and notifies every compliance_admin/admin/super_admin, in the same transaction as the status change", async () => {
    const { user, investorProfile } = await createUser();
    await createSubmittableIndividualKyc(investorProfile.id);

    const { user: complianceA } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: complianceB } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: admin } = await createAdmin({ roles: ["admin"] }); // full compliance access: notified
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] }); // must NOT be notified

    const res = await request(app)
      .post("/kyc/me/submit")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ declarationAccepted: true });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("submitted");

    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    expect(profile.status).toBe("submitted"); // the status change this notification is tied to

    const investorNotifications = await prisma.notification.findMany({
      where: { userId: user.id, type: "kyc.submitted" },
    });
    expect(investorNotifications.map((n) => n.channel)).toEqual(["in_app"]);

    const complianceNotifications = await prisma.notification.findMany({
      where: { channel: "email", type: "kyc.case_awaiting_review" },
    });
    const notifiedUserIds = complianceNotifications.map((n) => n.userId).sort();
    expect(notifiedUserIds).toEqual([complianceA.id, complianceB.id, superAdmin.id, admin.id].sort());
    expect(notifiedUserIds).not.toContain(finance.id);
  });

  it("a resubmission after more_info_requested notifies compliance again", async () => {
    const { user, investorProfile } = await createUser();
    await createSubmittableIndividualKyc(investorProfile.id);
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });

    const first = await request(app)
      .post("/kyc/me/submit")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ declarationAccepted: true });
    expect(first.status).toBe(200);

    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });

    const requestMoreInfo = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(compliance.id, { roles: ["compliance_admin"] }))
      .send({ decision: "request_more_info", notes: "Please clarify source of funds" });
    expect(requestMoreInfo.status).toBe(200);

    const resubmit = await request(app)
      .post("/kyc/me/submit")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ declarationAccepted: true });
    expect(resubmit.status).toBe(200);

    const complianceNotifications = await prisma.notification.findMany({
      where: { channel: "email", userId: compliance.id, type: "kyc.case_awaiting_review" },
      orderBy: { createdAt: "asc" },
    });
    // Once for the first submission, once for the resubmission — not skipped the second time.
    expect(complianceNotifications).toHaveLength(2);
  });

  it("approve creates a kyc.approved investor notification (bell and email) with no case data", async () => {
    const { user, profile } = await seedApprovableCase();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const secretNotes = "Internal note: verified against passport #X7-SECRET-1234";

    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "approve", notes: secretNotes });
    expect(res.status).toBe(200);

    await expectDecisionNotice(user.id, user.email, "kyc.approved", [secretNotes]);
    // The id of the case is the link target and nothing more: it is not in the words of the notification.
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.body.items[0].link).toEqual({ type: "kyc", id: profile.id });
    expect(`${bell.body.items[0].title} ${bell.body.items[0].text}`).not.toContain(profile.id);
  });

  it("reject creates a kyc.rejected investor notification, and the rejection reason never reaches the investor's notification", async () => {
    const { user, investorProfile } = await createUser();
    const profile = await createSubmittableIndividualKyc(investorProfile.id);
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "submitted", submittedAt: new Date() } });
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const rejectionReason = "Address proof does not match declared residential address — DOB mismatch";

    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "reject", notes: rejectionReason });
    expect(res.status).toBe(200);

    // This is the exact bug this area was built to fix: the old code put the reviewer's notes into the rejection email.
    await expectDecisionNotice(user.id, user.email, "kyc.rejected", [rejectionReason, "DOB", "mismatch"]);
  });

  it("request_more_info creates a kyc.more_info_requested investor notification (bell and email) with no case data", async () => {
    const { user, investorProfile } = await createUser();
    const profile = await createSubmittableIndividualKyc(investorProfile.id);
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "submitted", submittedAt: new Date() } });
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const notes = "We need a clearer copy of your passport, page 3";

    const res = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "request_more_info", notes });
    expect(res.status).toBe(200);

    await expectDecisionNotice(user.id, user.email, "kyc.more_info_requested", [notes, "passport"]);
  });

  it("a failing send is retried and recorded, and does not fail the triggering request", async () => {
    // An email that is still sent: the compliance team's "a case is waiting".
    const { user, investorProfile } = await createUser();
    await createSubmittableIndividualKyc(investorProfile.id);
    const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
    failNextSends(1, "Resend temporarily unavailable");

    const res = await request(app)
      .post("/kyc/me/submit")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ declarationAccepted: true });

    // The dispatch failure happens asynchronously in the worker, well after this response -
    // the request itself must succeed regardless of what the mailer does.
    expect(res.status).toBe(200);

    // Backoff before the retry (config/constants.ts's NOTIFICATION_JOB_BACKOFF_MS) means this
    // takes noticeably longer than an immediate send - give it more room than the default.
    const notification = await waitForNotification({ userId: compliance.id, type: "kyc.case_awaiting_review", channel: "email" }, 10_000);
    expect(notification.status).toBe("sent"); // recovered on retry
    expect(notification.attempts).toBe(2);

    const fresh = await prisma.notification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(fresh.lastError).toBeNull(); // cleared once the retry actually succeeded
  });
});
