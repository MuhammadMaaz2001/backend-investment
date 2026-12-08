import { randomUUID } from "node:crypto";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createApprovedInvestor } from "./users";
import { createCategory, createPublishedPackageWithAllocations } from "./catalog";
import { createTestInvestment } from "./investments";
import { authHeaderFor } from "../helpers/auth";
import { validatedAccountData } from "./bank";
import { buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";
import { runOutboundSweepOnce } from "../../src/payments/outbound";

export const ADDRESS = { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" };

export const INVESTOR_BANK = {
  bankName: "National Westminster Bank",
  country: "GB",
  iban: "GB29NWBK60161331926819",
  swiftBic: "NWBKGB2L",
};

/** An approved investor whose payout account is complete (so a refund can go to it). */
export async function createInvestorWithPayoutAccount(options: { fullName?: string; bank?: Record<string, unknown> | null } = {}) {
  const base = await createApprovedInvestor({ fullName: options.fullName ?? "Amara Okafor" });
  const account =
    options.bank === null
      ? null
      : await prisma.investingAccount.create({
          data: validatedAccountData(base.investorProfile.id, base.investorProfile.fullName, { bankDetails: (options.bank ?? INVESTOR_BANK) as object }),
        });
  return { ...base, account };
}

export async function createPendingFundingInvestment(investorId: string, principal = "50000.00") {
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  return createTestInvestment({ investorId, packageId: pkg.package.id, principal, status: "pending_funding" });
}

/** Delivers a signed Airwallex deposit through the real webhook route. */
export async function deliverDeposit(options: { depositId?: string; amount: number; reference: string | null; payerName?: string; currency?: string }) {
  const depositId = options.depositId ?? `dep_${randomUUID()}`;
  const event = buildDepositSettledEvent({
    depositId,
    amount: options.amount,
    reference: options.reference,
    payerName: options.payerName,
    currency: options.currency,
  });
  const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
  if (res.status !== 200) throw new Error(`deposit webhook failed: ${res.status}`);
  return { depositId, reconciliation: await prisma.reconciliation.findFirstOrThrow({ where: { paymentTransaction: { airwallexRef: depositId } }, include: { paymentTransaction: true } }) };
}

/** A funded investment, reached the real way: a matching deposit through the webhook. It ends in
 * pending_approval with its activation approval raised. */
export async function createFundedInvestment(options: { principal?: string; amount?: number; payerName?: string; fullName?: string; bank?: Record<string, unknown> | null } = {}) {
  const investor = await createInvestorWithPayoutAccount({ fullName: options.fullName, bank: options.bank });
  const principal = options.principal ?? "50000.00";
  const investment = await createPendingFundingInvestment(investor.investorProfile.id, principal);
  const { reconciliation, depositId } = await deliverDeposit({
    amount: options.amount ?? Number(principal),
    reference: investment.internalRef,
    payerName: options.payerName ?? investor.investorProfile.fullName,
  });
  const funded = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
  return { ...investor, investment: funded, reconciliation, depositId };
}

/** A deposit that could not be matched to anything: held in suspense, no investor known. */
export async function createUnmatchedDeposit(options: { amount?: number; payerName?: string; reference?: string | null; currency?: string } = {}) {
  return deliverDeposit({
    amount: options.amount ?? 12345.67,
    reference: options.reference === undefined ? null : options.reference,
    payerName: options.payerName ?? "Jane Q Sender",
    currency: options.currency,
  });
}

export async function createAdminWith(roles: string[]) {
  const { user } = await createAdmin({ roles });
  return { user, roles, headers: authHeaderFor(user.id, { roles }) };
}

export type TestAdmin = Awaited<ReturnType<typeof createAdminWith>>;

export function raiseRefund(admin: TestAdmin, body: Record<string, unknown>) {
  return request(app).post("/admin/refunds").set(admin.headers).send(body);
}

export function investmentRefundBody(investmentId: string, extra: Record<string, unknown> = {}) {
  return { sourceType: "investment", sourceId: investmentId, reason: "The investor changed their mind before activation", ...extra };
}

export function reconciliationRefundBody(reconciliationId: string, extra: Record<string, unknown> = {}) {
  return { sourceType: "reconciliation", sourceId: reconciliationId, reason: "No investment could be found for this payment", beneficiaryAddress: ADDRESS, ...extra };
}

export function approveRequest(admin: TestAdmin, approvalRequestId: string) {
  return request(app).post(`/admin/approvals/${approvalRequestId}/approve`).set(admin.headers).send({});
}

export function rejectRequest(admin: TestAdmin, approvalRequestId: string, remarks = "Not going to refund this") {
  return request(app).post(`/admin/approvals/${approvalRequestId}/reject`).set(admin.headers).send({ remarks });
}

export function getRefund(admin: TestAdmin, refundId: string) {
  return request(app).get(`/admin/refunds/${refundId}`).set(admin.headers);
}

/** Raise as `maker`, approve as `checker`, and return the refund id — without sending anything. */
export async function raiseAndApprove(maker: TestAdmin, checker: TestAdmin, body: Record<string, unknown>) {
  const raised = await raiseRefund(maker, body);
  if (raised.status !== 201) throw new Error(`raise failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(checker, raised.body.approvalRequestId);
  if (approved.status !== 200) throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  return { refundId: raised.body.refund.id as string, approvalRequestId: raised.body.approvalRequestId as string };
}

/** What the background sweeper does on each tick. */
export async function sendApprovedRefunds() {
  return runOutboundSweepOnce();
}

export function overpaymentRefundBody(investmentId: string, extra: Record<string, unknown> = {}) {
  return { sourceType: "overpayment", sourceId: investmentId, reason: "The investor paid more than they agreed to invest", ...extra };
}

/** An investment that was overpaid and then activated the real way (deposit through the webhook, the
 * activation approval decided by a different admin). Its excess is now set aside in suspense. */
export async function createActivatedOverpaidInvestment(options: { principal?: string; excess?: number; fullName?: string; bank?: Record<string, unknown> | null } = {}) {
  const principal = options.principal ?? "50000.00";
  const excess = options.excess ?? 500;
  const funded = await createFundedInvestment({ principal, amount: Number(principal) + excess, fullName: options.fullName, bank: options.bank });
  const activation = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: funded.investment.id, status: "pending" } });
  const activator = await createAdminWith(["admin"]);
  const res = await approveRequest(activator, activation.id);
  if (res.status !== 200) throw new Error(`activation failed: ${res.status} ${JSON.stringify(res.body)}`);
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } });
  return { ...funded, investment, excess: excess.toFixed(2) };
}
