import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { authHeaderFor } from "../helpers/auth";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { sentEmails } from "../helpers/mailer";
import { createAdminWith } from "../factories/refunds";
import { AFTER_Q1, approvedBatch, buildAsOf, dueQuarterScenario, payoutApi, paymentOf, sendApproved, settlement } from "../factories/payouts";

// Sending a payout and what follows: exactly once, the books at every step, failure, retry, the bank's return,
// a repeated or odd settlement notice, and the investor's emails.

const payable = (investorId: string) => getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "profit_payable" }).then((b) => b.balance.toFixed(2));
const ledgerCount = (lineId: string, type: string) => prisma.ledgerTransaction.count({ where: { sourceType: "payout", sourceId: lineId, type } });
const pool = async () => (await prisma.ledgerAccount.aggregate({ where: { accountType: "category_allocation" }, _sum: { balance: true } }))._sum.balance!.toFixed(2);

async function books() {
  await expectLedgerConsistent();
  expect((await computeAum()).difference).toBe("0.00");
}

async function approvedLine(options: Parameters<typeof dueQuarterScenario>[0] = {}) {
  const s = await dueQuarterScenario(options);
  const { lines } = await approvedBatch(s);
  const line = lines[0];
  return { ...s, line, payment: await paymentOf(line.id), investorId: s.investor.investorProfile.id };
}

describe("a payout is sent exactly once", () => {
  it("eight sends racing at once create one transfer and post nothing twice", async () => {
    const { payment, line } = await approvedLine();
    fakeAirwallex.setLatency(60);
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => sendOutboundPayment(payment.id)));
    expect(outcomes.filter((o) => o === "submitted")).toHaveLength(1);
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("sent");
    expect(await ledgerCount(line.id, "bank_fee")).toBe(1);
    await books();
  });

  it("sends the amount to the account on file: the destination is decided and stored at the moment of sending", async () => {
    const { line, payment } = await approvedLine();
    expect(payment.destination).toBeNull();
    await sendApproved();
    const sent = fakeAirwallex.createCalls[0];
    expect(sent.amount.toFixed(2)).toBe((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).netAmount.toFixed(2));
    expect(sent.beneficiary).toMatchObject({ accountHolderName: "Amara Okafor", iban: "GB29NWBK60161331926819", bankCountry: "GB" });
    expect(sent.reference).toMatch(/^Investment Portal payout BX-/);
    const stored = (await paymentOf(line.id)).destination as { beneficiary: { iban: string }; destinationHash: string };
    expect(stored.beneficiary.iban).toBe("GB29NWBK60161331926819");
    expect(stored.destinationHash).toMatch(/^bi1.[0-9a-f]{64}$/);
    // The investor is told in the app that it was sent, and not emailed.
    const { investor } = await approvedLineInvestor(line.id);
    expect(await prisma.notification.count({ where: { userId: investor, type: "investor.payout_sent", channel: "in_app" } })).toBe(1);
    expect(sentEmails.filter((e) => /payout/i.test(e.subject) && e.to !== undefined && /@test\.example\.local$/.test(e.to) && e.to.startsWith("investor-"))).toEqual([]);
  });

  it("sending again after it went through does nothing", async () => {
    const { payment } = await approvedLine();
    await sendApproved();
    expect(await sendOutboundPayment(payment.id)).toBe("not_claimed");
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
  });

  it("when the answer to a send is lost, the retry finds the transfer that was made instead of making another", async () => {
    const { payment, line } = await approvedLine();
    fakeAirwallex.failNext("ambiguous_created");
    expect(await sendOutboundPayment(payment.id)).toBe("retry_later");
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("approved");
    expect(await sendOutboundPayment(payment.id)).toBe("submitted");
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("sent");
    expect(await ledgerCount(line.id, "bank_fee")).toBe(1);
  });
});

const approvedLineInvestor = async (lineId: string) => {
  const line = await prisma.payout.findUniqueOrThrow({ where: { id: lineId }, include: { investment: { include: { investor: true } } } });
  return { investor: line.investment.investor.userId };
};
const sentEmailsFor = (needle: string) => sentEmails.filter((e) => e.subject.toLowerCase().includes(needle));

// Emails are sent by the notification worker; this file starts a real one (and always waits for it, never sleeps).
let worker: ReturnType<typeof createNotificationWorker>;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

describe("settlement", () => {
  it("pays on the settlement webhook: the payable clears, the pool falls by the payout, once, and the same notice twice posts nothing more", async () => {
    const { line, investorId } = await approvedLine({ weights: ["0.5000", "0.5000"] });
    await sendApproved();
    const before = await pool();
    const gross = (await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).netAmount;
    expect(await payable(investorId)).toBe(gross.toFixed(2));
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    const after = await pool();
    expect((Number(before) - Number(after)).toFixed(2)).toBe(gross.toFixed(2));
    expect(await payable(investorId)).toBe("0.00");
    for (let i = 0; i < 3; i += 1) expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    expect(await ledgerCount(line.id, "payout_paid")).toBe(1);
    expect(await pool()).toBe(after);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("paid");
    await books();
  });

  it("a settlement notice that does not match the transfer changes nothing and is recorded for a person", async () => {
    const { line, investorId, maker } = await approvedLine();
    await sendApproved();
    const wrongAmount = await settlement(line.id, "payout.transfer.paid", { data: { transfer_amount: "1.00" }, eventId: "evt_bad_amount" });
    expect(wrongAmount.status).toBe(200);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("sent");
    expect((await paymentOf(line.id)).status).toBe("submitted");
    expect(await ledgerCount(line.id, "payout_paid")).toBe(0);
    const wrongCurrency = await settlement(line.id, "payout.transfer.paid", { data: { transfer_currency: "EUR" }, eventId: "evt_bad_currency" });
    expect(wrongCurrency.status).toBe(200);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("sent");
    const findings = await prisma.reverseReconciliationFinding.findMany({ where: { kind: "transfer_event_mismatch" } });
    expect(findings).toHaveLength(1);
    expect(findings[0].resolvedAt).toBeNull();
    expect(findings[0].paymentTransactionId).toBe((await paymentOf(line.id)).id);
    expect((findings[0].detail as { summary: string }).summary).toMatch(/did not match/);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.reverse_transfer_event_mismatch", userId: maker.user.id } })).toBe(1);
    expect(await payable(investorId)).not.toBe("0.00");
    // and the real notice still works afterwards
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("paid");
    const event = await prisma.airwallexWebhookEvent.findMany({ where: { outcome: "transfer_event_mismatch" } });
    expect(event.length).toBeGreaterThan(0);
  });
});

describe("failure is visible and retryable, never resent by itself", () => {
  it("a refused transfer fails the line, tells the payments team, and nothing sends it again until an admin retries it", async () => {
    const { line, payment, maker, investorId } = await approvedLine();
    fakeAirwallex.failNext("definitive");
    expect(await sendOutboundPayment(payment.id)).toBe("failed");
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("failed");
    expect(fakeAirwallex.transfers).toHaveLength(0);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.payout_failed", userId: maker.user.id } })).toBe(1);
    expect(await sendApproved()).toBe(0); // the sweeper never picks a failed payment up
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect(await payable(investorId)).not.toBe("0.00"); // still owed

    const view = await payoutApi.line(maker, line.id);
    expect(view.body.payout).toMatchObject({ status: "failed", payment: { status: "failed" } });
    expect(view.body.payout.payment.failureReason).toBeTruthy();

    const retried = await payoutApi.retry(maker, line.id);
    expect(retried.status).toBe(200);
    expect(retried.body.payout.status).toBe("sent");
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    expect(await payable(investorId)).toBe("0.00");
    await books();
  });

  it("a retry can only be made of a failed payout, by the payments roles", async () => {
    const { line, maker } = await approvedLine();
    expect((await payoutApi.retry(maker, line.id)).status).toBe(409); // approved, not failed
    expect((await payoutApi.retry(await createAdminWith(["compliance_admin"]), line.id)).status).toBe(403);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("a retried payout never sends twice, even if the retry races the first answer", async () => {
    const { line, payment, maker } = await approvedLine();
    fakeAirwallex.failNext("ambiguous_created");
    await sendOutboundPayment(payment.id); // transfer exists at the bank, we never heard
    await prisma.payout.update({ where: { id: line.id }, data: { status: "failed" } });
    await prisma.paymentTransaction.update({ where: { id: payment.id }, data: { status: "failed" } });
    expect((await payoutApi.retry(maker, line.id)).status).toBe(200);
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
  });

  it("a transfer accepted and then failed puts nothing back (nothing was posted for it), keeps the fee, and a retry sends a new one", async () => {
    const { line, investorId, maker } = await approvedLine();
    fakeAirwallex.setFee("5.00");
    await sendApproved();
    const owed = await payable(investorId);
    expect((await settlement(line.id, "payout.transfer.failed", { failureReason: "Beneficiary account closed" })).status).toBe(200);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).status).toBe("failed");
    expect(await payable(investorId)).toBe(owed);
    expect(await ledgerCount(line.id, "payout_paid")).toBe(0);
    expect(await ledgerCount(line.id, "bank_fee")).toBe(1);
    expect((await paymentOf(line.id)).requestId).toMatch(/-a2$/);
    expect((await payoutApi.retry(maker, line.id)).status).toBe(200);
    expect(fakeAirwallex.transfers).toHaveLength(2);
    expect(await ledgerCount(line.id, "bank_fee")).toBe(2); // a second transfer, a second fee
    expect((await settlement(line.id, "payout.transfer.paid")).status).toBe(200);
    expect(await payable(investorId)).toBe("0.00");
    await books();
  });

  it("an admin can give up on a failed transfer: the line waits, unattached, for the next batch", async () => {
    const { line, payment, maker } = await approvedLine();
    fakeAirwallex.failNext("definitive");
    await sendOutboundPayment(payment.id);
    const res = await payoutApi.requeue(maker, line.id);
    expect(res.status).toBe(200);
    expect(res.body.payout).toMatchObject({ status: "scheduled", batch: null });
    expect((await payoutApi.requeue(maker, line.id)).status).toBe(409);
  });
});

describe("the bank returns a payout after reporting it delivered", () => {
  it("mirrors the paid entry once, holds the line for a person, tells the investor and the payments team, and the books balance", async () => {
    const { line, investorId, maker, investor } = await approvedLine();
    await sendApproved();
    await settlement(line.id, "payout.transfer.paid");
    const gross = (await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).netAmount.toFixed(2);
    expect(await payable(investorId)).toBe("0.00");

    expect((await settlement(line.id, "payout.transfer.failed", { failureReason: "Account closed" })).status).toBe(200);
    expect((await settlement(line.id, "payout.transfer.failed")).status).toBe(200); // repeated
    const returned = await prisma.payout.findUniqueOrThrow({ where: { id: line.id } });
    expect(returned).toMatchObject({ status: "held", heldReason: "returned_by_bank" });
    expect(returned.returnedAt).not.toBeNull();
    expect(await payable(investorId)).toBe(gross);
    expect(await ledgerCount(line.id, "payout_returned")).toBe(1);
    expect(await ledgerCount(line.id, "bank_fee")).toBe(1); // the fee stays
    await books();

    await new Promise((r) => setTimeout(r, 600));
    expect(await prisma.notification.count({ where: { type: "investor.payout_returned", userId: investor.user.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.payout_returned", userId: maker.user.id } })).toBe(1);
    const needs = await payoutApi.lines(maker, { needsAttention: "true" });
    expect(needs.body.payouts.map((p: { id: string }) => p.id)).toEqual([line.id]);
    expect(needs.body.payouts[0].canRelease).toBe(true);
  });

  it("released, it rejoins the next batch, is approved again and is paid a second time: each payment's postings are its own", async () => {
    const s = await approvedLine();
    await sendApproved();
    await settlement(s.line.id, "payout.transfer.paid");
    await settlement(s.line.id, "payout.transfer.failed");
    expect((await payoutApi.release(s.maker, s.line.id)).status).toBe(200);
    const again = await approvedBatch(s);
    expect(again.lines.map((l) => l.id)).toEqual([s.line.id]);
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(2);
    await settlement(s.line.id, "payout.transfer.paid");
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: s.line.id } })).status).toBe("paid");
    expect(await ledgerCount(s.line.id, "payout_paid")).toBe(2);
    expect(await payable(s.investorId)).toBe("0.00");
    await books();
  });
});

describe("the investor's payout notices carry no amount, account number or result", () => {
  it("'sent' and 'paid' say only that, in the app", async () => {
    const { line } = await approvedLine();
    await sendApproved();
    await settlement(line.id, "payout.transfer.paid");
    const { investor } = await approvedLineInvestor(line.id);
    const bell = await request(app).get("/notifications").set(authHeaderFor(investor));
    expect(bell.body.items.map((i: { type: string }) => i.type).sort()).toEqual(["investor.payout_paid", "investor.payout_sent"]);
    const text = JSON.stringify(bell.body.items.map((i: { title: string; text: string }) => `${i.title} ${i.text}`));
    const gross = (await prisma.payout.findUniqueOrThrow({ where: { id: line.id } })).netAmount.toFixed(2);
    expect(text).not.toContain(gross);
    expect(text).not.toMatch(/\$|USD|\d{1,3}(,\d{3})*\.\d{2}/);
    expect(text).not.toMatch(/6819|GB29|NatWest|Westminster/i);
    expect(text).not.toMatch(/profit|loss|return of|rate|buffer|advance|floor|cap/i);
    // And the bell links to the investment, nothing else.
    expect(bell.body.items.every((i: { link: { type: string } }) => i.link.type === "investment")).toBe(true);
  });
});

describe("ledger and AUM identity after each step, with a floor top-up in play", () => {
  it("a payout that includes the company's advance keeps the identity true from accrual to paid", async () => {
    const { line } = await approvedLine({ rate: "5" }); // below the floor: the company advances the difference
    const aumAt = async () => (await computeAum()).identity;
    expect(Number((await aumAt()).left.payoutAdvance)).toBeGreaterThan(0);
    await books();
    await sendApproved();
    await books();
    await settlement(line.id, "payout.transfer.paid");
    await books();
    // The advance and the company's own funding are untouched by paying the investor.
    expect(Number((await aumAt()).left.payoutAdvance)).toBeGreaterThan(0);
    const funding = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_funding" });
    expect(funding.balance.toFixed(2)).toBe((await aumAt()).left.payoutAdvance);
  });
});

describe("audit entries", () => {
  it("every step leaves one", async () => {
    const { line, maker } = await approvedLine();
    await sendApproved();
    await settlement(line.id, "payout.transfer.paid");
    await settlement(line.id, "payout.transfer.failed");
    const actions = (await prisma.auditLog.findMany({ where: { OR: [{ entityId: line.id }, { entity: "payment_transaction" }] } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["payout_line_built", "payout_line_approved", "outbound_payment_submitted", "outbound_payment_completed", "payout_paid", "outbound_payment_returned_after_completion", "payout_returned"]));
    void maker;
  });
});
