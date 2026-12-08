import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runMaturityPass } from "../../src/maturity/job";
import { getAccountBalance } from "../../src/ledger/accounts";
import { env } from "../../src/config/env";
import { runOutboundSweepOnce } from "../../src/payments/outbound";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { approvedBatch, day, settlement as payoutSettlement } from "./payouts";
import { Q1, Q2, publishAndAccrue } from "./returns";
import { createRealActivatedInvestment } from "./portfolio";
import { approveRequest, createAdminWith, type TestAdmin } from "./refunds";

// Fixtures for Slice 5. An investment is activated the REAL way (deposit, approval, ledger), dated 1 Jan to 1 Jul 2026 so that Q1 and Q2 2026
// cover every day it earns, accrued at the rates given, and matured by the daily job. At most one of the buffer and the advance is ever
// non-zero (the buffer is used before the company advances anything, and excess repays the advance first), so a scenario is picked by its rate:
//   "30" both quarters  -> a buffer (profit above the cap)
//   "5"  both quarters  -> an advance (profit below the floor)
//   "22" both quarters  -> neither (inside the range)

export const MATURITY_DAY = new Date("2026-07-01T05:00:00Z");
export const RATES = { buffer: "30", advance: "5", none: "22" } as const;

export interface MaturedOptions {
  weights?: string[];
  principal?: string;
  scenario?: keyof typeof RATES;
  /** Leave the investment active and un-accrued (to test what stands in the way). */
  skipAccrual?: boolean;
  skipMaturing?: boolean;
  fullName?: string;
}

export async function maturedInvestment(options: MaturedOptions = {}) {
  const base = await createRealActivatedInvestment({ weights: options.weights, principal: options.principal ?? "100000.00", fullName: options.fullName });
  const investment = await prisma.investment.update({ where: { id: base.investment.id }, data: { startDate: new Date("2026-01-01T00:00:00Z"), maturityDate: new Date("2026-07-01T00:00:00Z"), lockInEnd: new Date("2026-07-01T00:00:00Z") } });
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  if (!options.skipAccrual) {
    const rate = RATES[options.scenario ?? "none"];
    await publishAndAccrue(maker, checker, base.pkg.id, Q1, rate);
    await publishAndAccrue(maker, checker, base.pkg.id, Q2, rate);
  }
  if (!options.skipMaturing) await runMaturityPass(MATURITY_DAY);
  return { ...base, investment: await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } }), maker, checker };
}

export const settlementApi = {
  preview: (admin: TestAdmin, investmentId: string) => request(app).get(`/admin/maturity/investments/${investmentId}/settlement/preview`).set(admin.headers),
  raise: (admin: TestAdmin, investmentId: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/maturity/investments/${investmentId}/settlement`).set(admin.headers).send(body),
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/maturity/settlements/${id}`).set(admin.headers),
};

/** Raises as `maker` and approves as `checker`; returns the settlement. */
export async function settle(maker: TestAdmin, checker: TestAdmin, investmentId: string, body: Record<string, unknown> = {}) {
  const raised = await settlementApi.raise(maker, investmentId, body);
  if (raised.status !== 201) throw new Error(`raising the settlement failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(checker, raised.body.approvalRequestId);
  if (approved.status !== 200) throw new Error(`approving the settlement failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  return prisma.maturitySettlement.findUniqueOrThrow({ where: { id: raised.body.settlement.id } });
}

type AccountType = Parameters<typeof getAccountBalance>[0]["accountType"];
export const investorBalance = async (investorId: string, accountType: AccountType) => (await getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType })).balance.toFixed(2);
export const platformBalance = async (accountType: AccountType) => (await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType })).balance.toFixed(2);
export const categoryBalance = async (categoryId: string) => (await getAccountBalance({ ownerType: "category", ownerId: categoryId, accountType: "category_allocation" })).balance.toFixed(2);

/** The buffer and advance an investment's latest live distribution holds. */
export async function returnFigures(investmentId: string) {
  const latest = await prisma.distribution.findFirstOrThrow({ where: { investmentId, status: { not: "reversed" } }, orderBy: { profitPeriod: { periodEnd: "desc" } } });
  return { buffer: latest.bufferAfter.toFixed(2), advance: latest.advanceAfter.toFixed(2) };
}

// ---------- withdrawals ----------

export const withdrawalApi = {
  raise: (admin: TestAdmin, investmentId: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/maturity/investments/${investmentId}/withdrawals`).set(admin.headers).send(body),
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/withdrawals/${id}`).set(admin.headers),
  list: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/withdrawals").query(query).set(admin.headers),
  hold: (admin: TestAdmin, id: string, note = "Waiting for the signed paperwork", investorReason = "documents_needed") => request(app).post(`/admin/withdrawals/${id}/hold`).set(admin.headers).send({ note, investorReason }),
  release: (admin: TestAdmin, id: string, note = "Paperwork received") => request(app).post(`/admin/withdrawals/${id}/release`).set(admin.headers).send({ note }),
  retry: (admin: TestAdmin, id: string) => request(app).post(`/admin/withdrawals/${id}/retry`).set(admin.headers).send({}),
  cancel: (admin: TestAdmin, id: string, note = "Raising it again") => request(app).post(`/admin/withdrawals/${id}/cancel`).set(admin.headers).send({ note }),
};

/** A matured investment, settled (maker raises, checker approves). */
export async function settledInvestment(options: MaturedOptions & { settlement?: Record<string, unknown> } = {}) {
  const m = await maturedInvestment(options);
  const settlement = await settle(m.maker, m.checker, m.investment.id, options.settlement ?? {});
  return { ...m, settlement };
}

/** Raised by the finance admin and approved by the admin; the transfer is queued, not yet sent. */
export async function approvedWithdrawal(m: Awaited<ReturnType<typeof settledInvestment>>, body: Record<string, unknown> = {}) {
  const raised = await withdrawalApi.raise(m.maker, m.investment.id, body);
  if (raised.status !== 201) throw new Error(`raising the withdrawal failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(m.checker, raised.body.approvalRequestId);
  if (approved.status !== 200) throw new Error(`approving the withdrawal failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  const withdrawal = await prisma.withdrawal.findUniqueOrThrow({ where: { id: raised.body.withdrawal.id } });
  return { withdrawal, approvalRequestId: raised.body.approvalRequestId as string };
}

export async function paymentOfWithdrawal(withdrawalId: string) {
  const w = await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawalId } });
  return prisma.paymentTransaction.findUniqueOrThrow({ where: { id: w.paymentTransactionId! } });
}

/** Delivers a signed settlement webhook for the transfer a withdrawal's payment created. */
export async function withdrawalSettlement(withdrawalId: string, name: "payout.transfer.paid" | "payout.transfer.failed" | "payout.transfer.cancelled", failureReason?: string) {
  const payment = await paymentOfWithdrawal(withdrawalId);
  const transfer = fakeAirwallex.transfers.find((t) => t.requestId === payment.requestId || t.id === payment.airwallexRef);
  if (!transfer) throw new Error("no transfer was created for this withdrawal");
  const event = buildTransferEvent(name, { transferId: transfer.id, requestId: transfer.requestId!, failureReason });
  return postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
}

export const sendQueued = () => runOutboundSweepOnce();

/** The matured investment's final payout, built, approved, sent and paid (an investment is only closed out once its profit is paid too). */
export async function payFinalPayout(m: { investment: { id: string }; maker: TestAdmin; checker: TestAdmin }, asOf = day("2026-07-02")) {
  const batch = await approvedBatch({ maker: m.maker, checker: m.checker }, asOf);
  await runOutboundSweepOnce();
  const line = batch.lines.find((l) => l.investmentId === m.investment.id)!;
  await payoutSettlement(line.id, "payout.transfer.paid");
  return prisma.payout.findUniqueOrThrow({ where: { id: line.id } });
}
