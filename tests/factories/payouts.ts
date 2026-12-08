import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { buildPayoutBatch } from "../../src/payouts/builder";
import { runOutboundSweepOnce } from "../../src/payments/outbound";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { Q1, Q2, createActiveFor, createReturnsPackage, publishAndAccrue } from "./returns";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, type TestAdmin } from "./refunds";

// Fixtures for payouts. Everything is dated in 2026 so a profit period can be raised (its end has passed) and a
// cadence end is before the real "today"; a build is always given its own `today` (the service accepts one,
// no API does), so a test can stand on any day.

export const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

export interface PayoutPeople {
  maker: TestAdmin;
  checker: TestAdmin;
}

export async function payoutAdmins(): Promise<PayoutPeople> {
  return { maker: await createAdminWith(["finance_admin"]), checker: await createAdminWith(["admin"]) };
}

/** An approved investor with a complete, validated payout account and an ACTIVE investment on `packageId` that pays out `frequency`. */
export async function activeInvestor(
  packageId: string,
  options: { fullName?: string; start?: string; maturity?: string; principal?: string; frequency?: "quarterly" | "half_yearly" | "yearly"; bank?: Record<string, unknown> | null } = {},
) {
  const investor = await createInvestorWithPayoutAccount({ fullName: options.fullName ?? "Amara Okafor", bank: options.bank });
  const created = await createActiveFor(packageId, { investor, start: options.start ?? "2026-01-01", maturity: options.maturity, principal: options.principal });
  const investment = await prisma.investment.update({ where: { id: created.investment.id }, data: { payoutFrequency: options.frequency ?? "quarterly" } });
  return { ...investor, investment };
}

/** A package with one investor active since 1 Jan 2026 (quarterly) and Q1 2026 published and accrued. */
export async function dueQuarterScenario(options: { principal?: string; rate?: string; frequency?: "quarterly" | "half_yearly" | "yearly"; weights?: string[]; bank?: Record<string, unknown> | null } = {}) {
  const people = await payoutAdmins();
  const { pkg, categories } = await createReturnsPackage({ weights: options.weights });
  const investor = await activeInvestor(pkg.id, { principal: options.principal, frequency: options.frequency, bank: options.bank });
  await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, options.rate ?? "22");
  return { ...people, pkg, categories, investor };
}

export { Q1, Q2 };

export const AFTER_Q1 = day("2026-04-01");

export const payoutApi = {
  build: (admin: TestAdmin) => request(app).post("/admin/payouts/batches/build").set(admin.headers).send({}),
  listBatches: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/payouts/batches").query(query).set(admin.headers),
  getBatch: (admin: TestAdmin, id: string) => request(app).get(`/admin/payouts/batches/${id}`).set(admin.headers),
  raise: (admin: TestAdmin, id: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/payouts/batches/${id}/raise`).set(admin.headers).send(body),
  lines: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/payouts").query(query).set(admin.headers),
  line: (admin: TestAdmin, id: string) => request(app).get(`/admin/payouts/${id}`).set(admin.headers),
  hold: (admin: TestAdmin, id: string, note = "Waiting for the investor to confirm their details", investorReason = "bank_details_being_checked") => request(app).post(`/admin/payouts/${id}/hold`).set(admin.headers).send({ note, investorReason }),
  release: (admin: TestAdmin, id: string, note = "The investor confirmed their details by phone") => request(app).post(`/admin/payouts/${id}/release`).set(admin.headers).send({ note }),
  retry: (admin: TestAdmin, id: string) => request(app).post(`/admin/payouts/${id}/retry`).set(admin.headers).send({}),
  requeue: (admin: TestAdmin, id: string, note = "Sending it again with the next batch") => request(app).post(`/admin/payouts/${id}/requeue`).set(admin.headers).send({ note }),
  waiting: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/payouts/waiting").query(query).set(admin.headers),
  settings: (admin: TestAdmin) => request(app).get("/admin/payouts/settings").set(admin.headers),
  setMinimum: (admin: TestAdmin, minimumPayout: string) => request(app).patch("/admin/payouts/settings/minimum").set(admin.headers).send({ minimumPayout }),
  setSending: (admin: TestAdmin, enabled: boolean, reason = "Checking the first live payout run") => request(app).put("/admin/payouts/settings/sending").set(admin.headers).send({ enabled, reason }),
};

/** Builds as of `today` (the service's own parameter; the API has none) and returns the open draft's id. */
export async function buildAsOf(today: Date, actorId: string | null = null) {
  const result = await buildPayoutBatch({ source: "manual", actorId, today });
  return result;
}

/** Build as of `today`, raise as `maker`, approve as `checker`; returns the batch id and its line ids. */
export async function approvedBatch(people: PayoutPeople, today: Date = AFTER_Q1) {
  const built = await buildAsOf(today, people.maker.user.id);
  if (!built.batchId) throw new Error("nothing was built");
  const raised = await payoutApi.raise(people.maker, built.batchId);
  if (raised.status !== 201) throw new Error(`raise failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(people.checker, raised.body.approvalRequest.id);
  if (approved.status !== 200) throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  const lines = await prisma.payout.findMany({ where: { batchId: built.batchId }, orderBy: { id: "asc" } });
  return { batchId: built.batchId, requestId: raised.body.approvalRequest.id as string, lines };
}

/** What the sender does on each tick. */
export const sendApproved = () => runOutboundSweepOnce();

export async function paymentOf(lineId: string) {
  const line = await prisma.payout.findUniqueOrThrow({ where: { id: lineId } });
  return prisma.paymentTransaction.findUniqueOrThrow({ where: { id: line.paymentTransactionId! } });
}

/** Delivers a signed settlement webhook for the transfer a payout's payment created. */
export async function settlement(lineId: string, name: "payout.transfer.paid" | "payout.transfer.failed" | "payout.transfer.cancelled", extra: { failureReason?: string; data?: Record<string, unknown>; eventId?: string } = {}) {
  const payment = await paymentOf(lineId);
  const transfer = fakeAirwallex.transfers.find((t) => t.requestId === payment.requestId || t.id === payment.airwallexRef);
  if (!transfer) throw new Error("no transfer was created for this payout");
  const event = buildTransferEvent(name, { transferId: transfer.id, requestId: transfer.requestId!, failureReason: extra.failureReason });
  if (extra.data) Object.assign(event.data, extra.data);
  if (extra.eventId) event.id = extra.eventId;
  return postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
}

/** A change to the investor's saved bank details, as if they confirmed it: the details change and the time is recorded. */
export async function changeBankDetails(investorId: string, bankDetails: Record<string, unknown>) {
  const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId } });
  return prisma.investingAccount.update({ where: { id: account.id }, data: { bankDetails: bankDetails as object, detailsChangedAt: new Date() } });
}
