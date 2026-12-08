import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Worker } from "bullmq";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { notifyInvestorOfReturnedTransfer } from "../../src/payments/returnNotice";
import { authHeaderFor } from "../helpers/auth";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { sentEmails } from "../helpers/mailer";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import {
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseAndApprove,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

// When the bank returns a refund it had reported delivered, the investor is told in plain words - once -
// and told nothing about amounts or accounts. A refund that completes and stays completed sends no such
// email, and neither does a refund that goes back to an unidentified sender (there is no investor).

let worker: Worker | undefined;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker?.close();
});

const deliver = (event: unknown) => postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
const RETURNED = /refund came back/i;
const returnedEmailsTo = (to: string) => sentEmails.filter((e) => e.to === to && RETURNED.test(e.subject));
const returnedRows = (userId: string) => prisma.notification.count({ where: { userId, type: "investment.refund_returned", channel: "in_app" } });
// Any email to the investor about a refund (sent or returned): there must be none.
const refundEmailsTo = (user: { email: string }) => sentEmails.filter((e) => e.to === user.email && /refund/i.test(`${e.subject} ${e.body}`));

/** A refund of a funded investment, approved, sent and settled as `paid`. */
async function paidRefund() {
  const funded = await createFundedInvestment({ principal: "50000.00" });
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
  await sendApprovedRefunds();
  const transfer = fakeAirwallex.transfers[0];
  const event = (name: string, extra: Record<string, unknown> = {}) => buildTransferEvent(name, { transferId: transfer.id, requestId: transfer.requestId!, ...extra });
  expect((await deliver(event("payout.transfer.paid"))).status).toBe(200);
  return { ...funded, maker, checker, refundId, event };
}

describe("a refund the bank returns tells the investor, once", () => {
  it("writes one plain bell entry: it came back, nothing reached their account, check the bank details, no amount or account; no email", async () => {
    const { user, refundId, event } = await paidRefund();
    expect(await returnedRows(user.id)).toBe(0); // paid and not returned: nothing to say

    expect((await deliver(event("payout.transfer.failed", { failureReason: "Beneficiary account closed" }))).status).toBe(200);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("returned");

    await vi.waitFor(async () => expect(await returnedRows(user.id)).toBe(1), { timeout: 8000 });
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    const item = bell.body.items.find((i: { type: string }) => i.type === "investment.refund_returned");
    expect(item.text).toMatch(/returned by the bank/i);
    expect(item.text).toMatch(/nothing reached your account/i);
    expect(item.text).toMatch(/check your bank details/i);
    expect(item.link.type).toBe("investment");
    // Nothing about money or accounts, and not the bank's own words either. Read without the generated ids and time, which are random and
    // can contain the account's last four digits by chance (an investment id once ended in ...6819).
    const text = JSON.stringify({ ...item, id: undefined, createdAt: undefined, link: { ...item.link, id: undefined } });
    expect(text).not.toMatch(/50,?000|\$|USD/);
    expect(text).not.toMatch(/GB29NWBK60161331926819|6819|NatWest|National Westminster/i);
    expect(text).not.toContain("Beneficiary account closed");

    // The same event again, and a cancel event for the same transfer: still one notification. The investor is never emailed.
    expect((await deliver(event("payout.transfer.failed", { failureReason: "Beneficiary account closed" }))).status).toBe(200);
    expect((await deliver(event("payout.transfer.cancelled"))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await returnedRows(user.id)).toBe(1);
    expect(refundEmailsTo(user)).toHaveLength(0); // the refund notices are the bell alone (the setup's "payment received" email is another matter)
  });

  it("the finance team is still told, separately, by email; the investor only gets the bell entry", async () => {
    const { user, event } = await paidRefund();
    expect((await deliver(event("payout.transfer.failed"))).status).toBe(200);
    await vi.waitFor(async () => expect(await returnedRows(user.id)).toBe(1), { timeout: 8000 });
    await vi.waitFor(() => expect(sentEmails.filter((e) => /refund that was sent has come back/i.test(e.subject)).length).toBeGreaterThan(0), { timeout: 8000 });
    const adminMail = sentEmails.find((e) => /refund that was sent has come back/i.test(e.subject))!;
    expect(adminMail.to).not.toBe(user.email);
    expect(refundEmailsTo(user)).toHaveLength(0); // the refund notices are the bell alone (the setup's "payment received" email is another matter)
  });
});

describe("no returned-refund notice when nothing was returned", () => {
  it("a refund that completes, and stays completed, tells the investor only 'refund sent' (in the app)", async () => {
    const { user, refundId } = await paidRefund();
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("completed");
    await vi.waitFor(async () => expect(await prisma.notification.count({ where: { userId: user.id, type: "investment.refund_sent", channel: "in_app" } })).toBe(1), { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(refundEmailsTo(user)).toHaveLength(0); // the refund notices are the bell alone (the setup's "payment received" email is another matter)
    expect(await returnedRows(user.id)).toBe(0);
  });

  it("a transfer the bank accepted and then failed before delivering is the finance team's to retry: the investor is not told it was returned", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    expect((await deliver(buildTransferEvent("payout.transfer.failed", { transferId: transfer.id, requestId: transfer.requestId!, failureReason: "Rejected" }))).status).toBe(200);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("failed");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await returnedRows(funded.user.id)).toBe(0);
    expect(returnedEmailsTo(funded.user.email)).toHaveLength(0);
  });

  it("a deposit refunded to its unidentified sender has no investor to email; the finance team still hears of the return", async () => {
    const { reconciliation } = await createUnmatchedDeposit({ amount: 12345.67, payerName: "Jane Q Sender" });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const bankAccount = { entityType: "individual", firstName: "Jane Q.", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: "GB82WEST12345698765432", swiftBic: "BARCGB22" };
    const { refundId } = await raiseAndApprove(maker, checker, reconciliationRefundBody(reconciliation.id, { bankAccount }));
    await sendApprovedRefunds();
    const transfer = fakeAirwallex.transfers[0];
    const ids = { transferId: transfer.id, requestId: transfer.requestId! };
    expect((await deliver(buildTransferEvent("payout.transfer.paid", ids))).status).toBe(200);
    expect((await deliver(buildTransferEvent("payout.transfer.failed", ids))).status).toBe(200);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("returned");

    await vi.waitFor(() => expect(sentEmails.some((e) => /refund that was sent has come back/i.test(e.subject))).toBe(true), { timeout: 8000 });
    expect(await prisma.notification.count({ where: { type: "investment.refund_returned" } })).toBe(0);
    expect(sentEmails.filter((e) => RETURNED.test(e.subject))).toHaveLength(0);
  });
});

describe("the notice is chosen by what was being sent", () => {
  it("a payment that settles something with no notice yet (a withdrawal, today) writes nothing", async () => {
    const { user } = await createFundedInvestment({ principal: "50000.00" });
    const ids = await prisma.$transaction((tx) => notifyInvestorOfReturnedTransfer(tx, { settlesType: "withdrawal", investorUserId: user.id }));
    expect(ids).toEqual([]);
    expect(await prisma.notification.count({ where: { userId: user.id, type: "investment.refund_returned" } })).toBe(0);
  });

  it("a refund's return writes the investor's notification, and a rolled-back transaction writes none", async () => {
    const { user } = await createFundedInvestment({ principal: "50000.00" });
    await expect(
      prisma.$transaction(async (tx) => {
        const ids = await notifyInvestorOfReturnedTransfer(tx, { settlesType: "refund", investorUserId: user.id });
        expect(ids).toEqual([]); // a bell entry needs no dispatch
        expect(await tx.notification.count({ where: { userId: user.id, type: "investment.refund_returned", channel: "in_app" } })).toBe(1);
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(await returnedRows(user.id)).toBe(0);
  });
});
