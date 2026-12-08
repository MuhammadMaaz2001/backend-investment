import { Worker } from "bullmq";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getNotificationQueue } from "../../src/jobs/notificationQueue";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { createSignableTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { sentEmails } from "../helpers/mailer";
import { buildDepositReversedEvent, buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";

// Slice 3's investment and money events, end to end through the real queue and worker: each
// fires on the right moment, reaches the right people, carries nothing case-specific, and never
// fails the request that caused it. The templates themselves are covered by templates.test.ts.

let worker: Worker;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const headersFor = (userId: string, roles: string[]) => authHeaderFor(userId, { roles });

async function setupAdmins() {
  const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
  const { user: admin } = await createAdmin({ roles: ["admin"] });
  const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
  const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
  return {
    finance,
    admin,
    superAdmin,
    compliance,
    paymentsAdminIds: [finance.id, admin.id, superAdmin.id].sort(),
    // investment:activate's approverRoles (admin|super_admin only — finance_admin can raise but
    // never approve) — investment.awaiting_activation now goes through the generic approvals
    // raise hook, which emails only the actual approvers, not every payments admin.
    activationApproverIds: [admin.id, superAdmin.id].sort(),
  };
}

async function setupInvestment(principal = "50000.00", status: "pending_funding" | "docs_signed" = "pending_funding") {
  const { user, investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status });
  return { user, investorProfile, investment };
}

async function notified(type: string): Promise<string[]> {
  const rows = await prisma.notification.findMany({ where: { type } });
  return [...new Set(rows.map((r) => r.userId))].sort();
}

async function allTypes(): Promise<string[]> {
  return [...new Set((await prisma.notification.findMany({ select: { type: true } })).map((r) => r.type))];
}

async function waitForAllSent() {
  await vi.waitFor(
    async () => {
      expect(await prisma.notification.count({ where: { status: "pending" } })).toBe(0);
    },
    { timeout: 8000 },
  );
}

// The standing rule: an email says something happened and to sign in. Nothing about the case.
// `emails` defaults to every email sent so far in the test; pass a narrower list when the test
// also triggered an approval-framework email in passing (investment.awaiting_activation and
// friends deliberately DO carry the investor/reference/amount — see CLAUDE.md's approvals
// entry — and must not be mistaken for a leak from an unrelated template).
function expectNoCaseData(fixture: { internalRef?: string; fullName?: string }, emails: typeof sentEmails = sentEmails) {
  expect(emails.length).toBeGreaterThan(0);
  for (const email of emails) {
    // The message itself: what sits between the wordmark and the shared "Sign in" footer.
    const message = email.body.split("\n\n")[1];
    expect(email.body).toContain("Sign in");
    const everything = [email.subject, email.body, email.html ?? ""].join("\n");
    expect([email.subject, message].join("\n")).not.toMatch(/\d|\$|USD/); // no amounts, references or ids
    if (fixture.internalRef) expect(everything).not.toContain(fixture.internalRef);
    if (fixture.fullName) expect(everything).not.toContain(fixture.fullName);
  }
}

async function devFundsReceived(investmentId: string, amount: string, callerId: string) {
  return request(app)
    .post(`/investments/${investmentId}/dev/funds-received`)
    .set(headersFor(callerId, ["finance_admin"]))
    .send({ amountReceived: amount });
}

async function sendSettled(depositId: string, amount: number, reference: string | null) {
  const res = await postSignedWebhook(app, buildDepositSettledEvent({ depositId, amount, reference }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  expect(res.status).toBe(200);
}

describe("agreement signed", () => {
  it("tells the investor, in the same transaction as the signing, and nobody else", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const { compliance, finance } = await setupAdmins();
    const pkg = await createPublishedPackageWithAllocations();
    const investorHeaders = headersFor(user.id, ["investor"]);

    await request(app)
      .patch("/investors/me/agreement-profile")
      .set(investorHeaders)
      .send({
        identityDocumentType: "passport",
        identityDocumentNumber: "P1234567",
      })
      .expect(200);
    await ensureValidatedAccount(user.id, TEST_BANK_ACCOUNT);
    const commit = await request(app)
      .post("/investments")
      .set(investorHeaders)
      .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
    expect(commit.status).toBe(201);
    const investmentId = commit.body.investment.id as string;
    const { fields } = await createSignableTemplate();
    const started = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(investorHeaders);
    expect(started.status).toBe(200);

    expect(await notified("investment.agreement_signed")).toEqual([]); // nothing before signing

    const signed = await request(app)
      .post(`/esign/envelopes/${started.body.envelope.id}/sign`)
      .set(investorHeaders)
      .send({
        witnessPresent: false,
        values: [
          { fieldId: fields.confirm.id, value: "true" },
          { fieldId: fields.choice.id, value: "email" },
          { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Jane Investor" } },
        ],
      });
    expect(signed.status).toBe(200);

    const rows = await prisma.notification.findMany({ where: { type: "investment.agreement_signed" } });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(user.id);
    expect(rows[0].payload).toEqual({ investmentId });
    expect(rows.map((r) => r.userId)).not.toContain(compliance.id);
    expect(rows.map((r) => r.userId)).not.toContain(finance.id);

    // An investor update is a bell entry, not an email.
    await waitForAllSent();
    expect(rows.map((r) => r.channel)).toEqual(["in_app"]);
    expect(sentEmails.map((e) => e.to)).not.toContain(user.email);
    void investorProfile;
  });

  it("a signing that is refused tells no one", async () => {
    const { user } = await createApprovedInvestor();
    const res = await request(app)
      .post("/esign/envelopes/00000000-0000-4000-8000-000000000000/sign")
      .set(headersFor(user.id, ["investor"]))
      .send({ witnessPresent: false, values: [] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await allTypes()).toEqual([]);
  });
});

describe("funds received", () => {
  it("tells the investor, and the actual activation approvers (not every payments admin) that an approval is waiting", async () => {
    const { user, investorProfile, investment } = await setupInvestment();
    const { finance, activationApproverIds, compliance } = await setupAdmins();

    const res = await devFundsReceived(investment.id, "50000.00", finance.id);
    expect(res.status).toBe(200);
    expect(res.body.approvalRequest).not.toBeNull();

    expect(await notified("investment.funds_received")).toEqual([user.id]);
    expect(await notified("investment.awaiting_activation")).toEqual(activationApproverIds);
    expect(await notified("investment.awaiting_activation")).not.toContain(compliance.id);
    expect(await notified("investment.awaiting_activation")).not.toContain(finance.id); // raiser, and not an approver either
    expect(await notified("investment.funding_shortfall")).toEqual([]);
    expect(await notified("payments.funding_shortfall")).toEqual([]);

    await waitForAllSent();
    // The investor's own email (October 26): their first name and their investment's reference, never the amount or their full name.
    // (investment.awaiting_activation, to the approvers, deliberately carries the investor/reference/amount: CLAUDE.md's approvals entry.)
    const toInvestor = sentEmails.filter((e) => e.to === user.email);
    expect(toInvestor.map((e) => e.subject)).toEqual(["We have received your payment"]);
    expect(toInvestor[0].body).toContain(investment.internalRef);
    expect(toInvestor[0].body).not.toMatch(/50,?000/);
    expect(toInvestor[0].body).not.toContain(investorProfile.fullName);
    // The response carries no notification internals.
    expect(res.body.notificationIds).toBeUndefined();
  });

  it("a small shortfall the company absorbs reads as ordinary funds received", async () => {
    const { user, investment } = await setupInvestment();
    const { finance } = await setupAdmins();
    const res = await devFundsReceived(investment.id, "49975.00", finance.id);
    expect(res.status).toBe(200);
    expect(res.body.blocked).toBe(false);
    expect(await notified("investment.funds_received")).toEqual([user.id]);
    expect(await notified("investment.funding_shortfall")).toEqual([]);
  });

  it("a shortfall too big to absorb tells the investor more is needed and every payments admin a decision is waiting, and raises no approval", async () => {
    const { user, investorProfile, investment } = await setupInvestment();
    const { finance, paymentsAdminIds } = await setupAdmins();

    const res = await devFundsReceived(investment.id, "40000.00", finance.id);
    expect(res.status).toBe(200);
    expect(res.body.blocked).toBe(true);
    expect(res.body.approvalRequest).toBeNull();

    expect(await notified("investment.funding_shortfall")).toEqual([user.id]);
    expect(await notified("payments.funding_shortfall")).toEqual(paymentsAdminIds);
    expect(await notified("investment.funds_received")).toEqual([]);
    expect(await notified("investment.awaiting_activation")).toEqual([]);

    await waitForAllSent();
    // The admins' shortfall notice is the bell alone now; the investor's email names only their own investment.
    expect(sentEmails.map((e) => e.to)).toEqual([user.email]);
    expect(sentEmails[0].subject).toBe("Action needed on your payment");
    expect(sentEmails[0].body).toContain(investment.internalRef);
    expect(sentEmails[0].body).not.toMatch(/40,?000|50,?000/);
    expect(sentEmails[0].body).not.toContain(investorProfile.fullName);
  });

  it("a funds-received call that is refused tells no one", async () => {
    const { investment } = await setupInvestment("50000.00", "docs_signed");
    const { finance } = await setupAdmins();
    const res = await devFundsReceived(investment.id, "50000.00", finance.id);
    expect(res.status).toBe(409);
    expect(await allTypes()).toEqual([]);
  });

  it("the webhook path tells the same people as the manual one", async () => {
    const { user, investment } = await setupInvestment();
    const { activationApproverIds } = await setupAdmins();
    await sendSettled("dep_notify_webhook_match", 50000, investment.internalRef);
    expect(await notified("investment.funds_received")).toEqual([user.id]);
    expect(await notified("investment.awaiting_activation")).toEqual(activationApproverIds);
  });

  it("a deposit matched by hand tells them too, once the second admin confirms", async () => {
    const { user, investment } = await setupInvestment();
    const { finance, admin, activationApproverIds } = await setupAdmins();
    await sendSettled("dep_notify_manual_match", 50000, "BX-NOT-OURS");
    const reconciliation = await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransaction: { airwallexRef: "dep_notify_manual_match" } } });

    const proposed = await request(app)
      .post(`/admin/payments/reconciliations/${reconciliation.id}/resolve`)
      .set(headersFor(finance.id, ["finance_admin"]))
      .send({ investmentId: investment.id });
    expect(proposed.status).toBe(201);
    expect(await notified("investment.funds_received")).toEqual([]); // a proposal moves no money

    const confirmed = await request(app)
      .post(`/admin/approvals/${proposed.body.approvalRequest.id}/approve`)
      .set(headersFor(admin.id, ["admin"]))
      .send({});
    expect(confirmed.status).toBe(200);
    expect(await notified("investment.funds_received")).toEqual([user.id]);
    expect(await notified("investment.awaiting_activation")).toEqual(activationApproverIds);
    await waitForAllSent();
    expect(sentEmails.filter((e) => e.to === user.email).map((e) => e.subject)).toEqual(["We have received your payment"]);
  });
});

describe("unmatched deposit", () => {
  it("tells every payments admin once when a deposit is held in suspense, not again on a repeat delivery", async () => {
    const { paymentsAdminIds, compliance } = await setupAdmins();
    await sendSettled("dep_notify_unmatched", 5000, null);
    expect(await notified("payments.deposit_unmatched")).toEqual(paymentsAdminIds);
    expect(await notified("payments.deposit_unmatched")).not.toContain(compliance.id);

    await sendSettled("dep_notify_unmatched", 5000, null); // the same deposit delivered again
    expect(await notified("payments.deposit_unmatched")).toEqual(paymentsAdminIds);

    await waitForAllSent();
    expectNoCaseData({});
  });

  it("a deposit that matches an investment is not reported as unmatched", async () => {
    const { investment } = await setupInvestment();
    await setupAdmins();
    await sendSettled("dep_notify_matched_not_unmatched", 50000, investment.internalRef);
    expect(await notified("payments.deposit_unmatched")).toEqual([]);
  });
});

describe("deposit reversed before activation", () => {
  it("tells the investor and every payments admin", async () => {
    const { user, investorProfile, investment } = await setupInvestment();
    const { paymentsAdminIds } = await setupAdmins();
    await sendSettled("dep_notify_reversed", 50000, investment.internalRef);
    expect(await notified("investment.payment_reversed")).toEqual([]);

    const res = await postSignedWebhook(app, buildDepositReversedEvent({ depositId: "dep_notify_reversed", amount: 50000, reference: investment.internalRef }), {
      secret: env.AIRWALLEX_WEBHOOK_SECRET,
    });
    expect(res.status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("funding_reversed");

    expect(await notified("investment.payment_reversed")).toEqual([user.id]);
    expect(await notified("payments.deposit_reversed_before_activation")).toEqual(paymentsAdminIds);
    await waitForAllSent();
    // Both reversal notices are the bell alone (October 26): no email is written for either.
    expect(await prisma.notification.count({ where: { type: { in: ["investment.payment_reversed", "payments.deposit_reversed_before_activation"] }, channel: "email" } })).toBe(0);
    void investorProfile;
  });
});

describe("a notification never fails the request that caused it", () => {
  it("funds are still recorded, and the notifications stay pending, when the queue is unreachable", async () => {
    const { user, investment } = await setupInvestment();
    const { finance } = await setupAdmins();
    vi.spyOn(getNotificationQueue(), "addBulk").mockRejectedValue(new Error("Redis is down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await devFundsReceived(investment.id, "50000.00", finance.id);
    expect(res.status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");

    // The investor's bell entry is finished as written, queue or no queue; every email (theirs and the admins') stays pending.
    const rows = await prisma.notification.findMany({ where: { type: "investment.funds_received", userId: user.id }, orderBy: { channel: "asc" } });
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["email", "pending"], ["in_app", "sent"]]);
    const adminEmails = await prisma.notification.findMany({ where: { type: "investment.awaiting_activation", channel: "email" } });
    expect(adminEmails.length).toBeGreaterThan(0);
    for (const row of adminEmails) expect(row.status).toBe("pending");
    expect(sentEmails).toHaveLength(0);
  });
});
