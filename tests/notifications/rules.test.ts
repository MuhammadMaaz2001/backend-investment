import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { NOTIFICATION_RULES, NOTIFICATION_EVENT_CHANNELS, inAppTypesFor } from "../../src/notifications/rules";
import { emailCopyFor, renderNotificationEmail } from "../../src/notifications/templates";
import { inAppCopyFor } from "../../src/notifications/inApp";
import { notify, notifyMany } from "../../src/notifications/service";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { createAdmin, createUser } from "../factories/users";
import { sentEmails } from "../helpers/mailer";

const entries = Object.entries(NOTIFICATION_RULES);

describe("notifications/rules — the one table that decides who gets what, where", () => {
  // The October 26 decision, fixed here type by type: a change to who is emailed must be a deliberate edit of this list.
  it("investors are emailed exactly the agreed updates (which they may turn off) and the two security/account messages", () => {
    const of = (kind: string) => entries.filter(([, r]) => r.audience === "investor" && r.email === kind).map(([t]) => t).sort();
    expect(of("update")).toEqual([
      "investment.activated",
      "investment.funding_shortfall",
      "investment.funds_received",
      "investor.annual_statement_ready",
      "investor.early_exit_decided",
      "investor.maturity_request_declined",
      "investor.monthly_statement_corrected",
      "investor.monthly_statement_ready",
      "investor.payout_paid",
      "investor.periodic_statement_corrected",
      "investor.quarterly_statement_ready",
      "investor.reinvestment_ready",
      "investor.ticket_replied",
      "investor.withdrawal_paid",
      "kyc.approved",
      "kyc.document_request_rejected",
      "kyc.document_requested",
      "kyc.more_info_requested",
      "kyc.rejected",
    ]);
    expect(of("security")).toEqual(["investor.account_closed", "investor.bank_details_changed"]);
    for (const [type, rule] of entries.filter(([, r]) => r.audience === "investor")) {
      if (type !== "investor.account_closed") expect(rule.channels, type).toContain("in_app");
    }
    // Package updates and news stay in the bell.
    expect(NOTIFICATION_RULES["package.update_published"].channels).toEqual(["in_app"]);
  });

  it("admins are emailed only work waiting on them and the money and settings alerts; everything else is the bell alone", () => {
    const of = (kind: string) => entries.filter(([, r]) => r.audience === "admin" && r.email === kind).map(([t]) => t).sort();
    expect(of("work")).toEqual([
      "account.closure_requested",
      "approvals.request_raised",
      "early_exit.requested",
      "investment.awaiting_activation",
      "investment.payment_declared",
      "investors.bank_details_changed",
      "kyc.case_awaiting_review",
      "kyc.document_request_submitted",
      "kyc.rescreen_required",
      "kyc.second_approval_needed",
      "maturity.request_received",
      "payments.deposit_unmatched",
      "payments.refund_awaiting_approval",
      "pools.awaiting_activation",
      "returns.profit_periods_due",
      "returns.profit_periods_due_reminder",
      "statements.batch_awaiting_approval",
      "tickets.assigned",
      "tickets.created",
      "tickets.investor_replied",
    ]);
    expect(of("alert")).toEqual([
      "approvals.done_by_super_admin",
      "bank_details.changed",
      "commissions.payment_failed",
      "commissions.payment_returned",
      "commissions.settings_changed",
      "commissions.share_negative",
      "commissions.tiers_changed",
      "package.terms_changed",
      "payments.deposit_reversed_after_activation",
      "payments.deposit_reversed_after_refund",
      "payments.outbound_rail_changed",
      "payments.payout_failed",
      "payments.payout_minimum_changed",
      "payments.payout_returned",
      "payments.payout_sending_changed",
      "payments.refund_failed",
      "payments.refund_returned",
      "payments.reverse_deposit_differs",
      "payments.reverse_deposit_missing_here",
      "payments.reverse_deposit_missing_there",
      "payments.reverse_transfer_differs",
      "payments.reverse_transfer_event_mismatch",
      "payments.reverse_transfer_missing_there",
      "payments.reverse_transfer_slow",
      "payments.stuck_applied_without_posting",
      "payments.stuck_payment_without_reconciliation",
      "payments.stuck_profit_period",
      "payments.stuck_reversal_before_deposit",
      "payments.stuck_unmatched_without_hold",
      "payments.stuck_webhook_event",
      "payments.withdrawal_failed",
      "payments.withdrawal_returned",
    ]);
    for (const [type, rule] of entries.filter(([, r]) => r.audience === "admin")) {
      expect(rule.channels, type).toContain("in_app");
      expect(rule.channels.includes("email"), type).toBe(rule.email === "work" || rule.email === "alert");
    }
    // A maker hears of their own request's outcome in the bell only.
    for (const type of ["approvals.request_approved", "approvals.request_rejected", "approvals.request_withdrawn"] as const) {
      expect(NOTIFICATION_RULES[type].channels, type).toEqual(["in_app"]);
    }
  });

  it("agents keep the bell alone, apart from their one security message", () => {
    const emailed = entries.filter(([, r]) => r.audience === "agent" && r.channels.includes("email")).map(([t]) => t);
    expect(emailed).toEqual(["agent.bank_details_changed"]);
    expect(NOTIFICATION_RULES["agent.bank_details_changed"].email).toBe("security");
  });

  it("an email kind is set exactly when the email channel is listed", () => {
    for (const [type, rule] of entries) expect(rule.channels.includes("email"), type).toBe(rule.email !== undefined);
  });

  it("every event that is emailed has email copy and renders; every investor bell entry has copy written for the person", () => {
    for (const [type, rule] of entries) {
      if (rule.channels.includes("email")) {
        expect(emailCopyFor(type), type).toBeDefined();
        expect(renderNotificationEmail(type).subject.length).toBeGreaterThan(0);
      }
      if (rule.channels.includes("in_app")) {
        const copy = inAppCopyFor(type);
        expect(copy, type).not.toBeNull();
        expect(copy!.title.length).toBeGreaterThan(0);
        expect(copy!.text.length).toBeGreaterThan(0);
        // Fixed copy: never the name of a constant, a route or a raw status.
        expect(`${copy!.title} ${copy!.text}`, type).not.toMatch(/[a-z]+_[a-z]+|\/admin|\/api/);
      }
    }
    expect(NOTIFICATION_EVENT_CHANNELS["investor.payout_held"]).toEqual(["in_app"]);
  });

  it("the investor 'bank details refused' email is gone; admins hear of a refusal instead", () => {
    expect(Object.keys(NOTIFICATION_RULES)).not.toContain("investor.bank_details_refused");
    expect(NOTIFICATION_RULES["payments.bank_details_refused"].audience).toBe("admin");
    expect(inAppTypesFor("admin")).toContain("payments.bank_details_refused");
    expect(inAppTypesFor("investor")).not.toContain("payments.bank_details_refused");
  });

  it("a bell-only update writes a finished bell row and nothing to dispatch; an emailed event writes a bell row and a pending email", async () => {
    const { user: investor } = await createUser();
    const { user: admin } = await createAdmin();

    const investorResult = await prisma.$transaction((tx) => notify(tx, { type: "investor.payout_held", userId: investor.id, payload: { investmentId: "00000000-0000-4000-8000-000000000001" } }));
    expect(investorResult.notificationIds).toEqual([]);
    const rows = await prisma.notification.findMany({ where: { userId: investor.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "in_app", status: "sent", read: false });

    const adminResult = await prisma.$transaction((tx) => notifyMany(tx, { type: "kyc.case_awaiting_review", userIds: [admin.id] }));
    expect(adminResult.notificationIds).toHaveLength(1);
    const adminRows = await prisma.notification.findMany({ where: { userId: admin.id }, orderBy: { channel: "asc" } });
    expect(adminRows.map((r) => [r.channel, r.status])).toEqual([["email", "pending"], ["in_app", "sent"]]);

    const bellOnly = await prisma.$transaction((tx) => notifyMany(tx, { type: "reports.ready", userIds: [admin.id], payload: { reportId: "00000000-0000-4000-8000-000000000002" } }));
    expect(bellOnly.notificationIds).toEqual([]);
  });

  it("an old pending email for something that is no longer emailed is closed, not sent", async () => {
    const { user } = await createUser();
    const stale = await prisma.notification.create({
      data: { userId: user.id, type: "investor.payout_held", channel: "email", status: "pending", createdAt: new Date(), updatedAt: new Date() },
    });
    const before = sentEmails.length;
    await dispatchNotification(stale.id);
    expect(sentEmails.length).toBe(before);
    const after = await prisma.notification.findUniqueOrThrow({ where: { id: stale.id } });
    expect(after.status).toBe("failed");
    expect(after.lastError).toMatch(/no longer sent by email/);
  });
});
