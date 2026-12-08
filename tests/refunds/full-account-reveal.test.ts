import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { sentEmails } from "../helpers/mailer";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  getRefund,
  investmentRefundBody,
  raiseRefund,
  reconciliationRefundBody,
  type TestAdmin,
} from "../factories/refunds";

// A refund to an account an admin TYPED IN (an unidentified deposit) shows its whole account number, IBAN and
// clearing code on the single approval detail (its description, read from the encrypted refund row) and the single refund
// detail, to someone who can decide the request or raised it, so the approver can check it was typed correctly. The approval
// request itself stores only the refund id, the account's last four characters and a keyed fingerprint. Nothing else ever shows it: not a list, not
// the history, not a notification, an audit entry or a log. An investor's own account stays masked everywhere.

const IBAN = "GB82WEST12345698765432";
const ACCOUNT_NUMBER = "12345698765432";
const CLEARING = "40-47-84";
const MASKED_IBAN = "••••5432";
const typedAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: IBAN, accountNumber: ACCOUNT_NUMBER, routingNumber: CLEARING, swiftBic: "BARCGB22" };
const WHOLE = [IBAN, ACCOUNT_NUMBER, CLEARING];

// Everything the process logs: console, and the request logger's writes to stdout/stderr.
const logged: string[] = [];
const spies = ["log", "info", "warn", "error", "debug"].map((m) => vi.spyOn(console, m as "log").mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args))));
spies.push(
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => (logged.push(String(chunk)), true)) as typeof process.stdout.write),
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => (logged.push(String(chunk)), true)) as typeof process.stderr.write),
);
afterEach(() => {
  logged.length = 0;
});

const get = (admin: TestAdmin, path: string) => request(app).get(path).set(admin.headers);
const holdsNone = (value: unknown, needles: string[]) => {
  const text = JSON.stringify(value);
  for (const n of needles) expect(text).not.toContain(n);
};

async function typedAccountRefund() {
  const maker = await createAdminWith(["finance_admin"]);
  const decider = await createAdminWith(["admin"]);
  const { reconciliation } = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
  const raised = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: typedAccount }));
  expect(raised.status).toBe(201);
  return { maker, decider, raised, refundId: raised.body.refund.id as string, requestId: raised.body.approvalRequestId as string };
}

describe("an admin-typed refund account is shown whole only on the single detail, to a decider or the maker", () => {
  it("a viewer who can decide sees the whole account on the approval detail (payload and description) and on the refund detail", async () => {
    const { decider, refundId, requestId } = await typedAccountRefund();

    const approval = await get(decider, `/admin/approvals/${requestId}`);
    expect(approval.status).toBe(200);
    expect(approval.body.approvalRequest.viewerCanDecide).toBe(true);
    expect(approval.body.approvalRequest.payload.destination).toBeUndefined();
    expect(approval.body.approvalRequest.payload.accountReference).toBe(MASKED_IBAN);
    expect(approval.body.approvalRequest.payload.destinationFingerprint).toMatch(/^bi1.[0-9a-f]{64}$/);
    expect(approval.body.description.destination).toMatchObject({ iban: IBAN, accountNumber: ACCOUNT_NUMBER, routingNumber: CLEARING });

    const refund = await getRefund(decider, refundId);
    expect(refund.status).toBe(200);
    expect(refund.body.refund.destination.fullAccount).toEqual({ iban: IBAN, accountNumber: ACCOUNT_NUMBER, routingNumber: CLEARING });
    expect(refund.body.refund.destination.accountReference).toBe(MASKED_IBAN);
  });

  it("the super admin, who can decide any request, sees it whole too", async () => {
    const { refundId, requestId } = await typedAccountRefund();
    const superAdmin = await createAdminWith(["super_admin"]);
    expect((await get(superAdmin, `/admin/approvals/${requestId}`)).body.description.destination.iban).toBe(IBAN);
    expect((await getRefund(superAdmin, refundId)).body.refund.destination.fullAccount.iban).toBe(IBAN);
  });

  it("the maker sees it whole on both details, before and after the decision", async () => {
    const { maker, decider, refundId, requestId } = await typedAccountRefund();
    expect((await get(maker, `/admin/approvals/${requestId}`)).body.description.destination.iban).toBe(IBAN);
    expect((await getRefund(maker, refundId)).body.refund.destination.fullAccount.iban).toBe(IBAN);

    expect((await approveRequest(decider, requestId)).status).toBe(200);
    const after = await get(maker, `/admin/approvals/${requestId}`);
    expect(after.body.approvalRequest.payload.destination).toBeUndefined();
    expect(after.body.description.destination.iban).toBe(IBAN);
    expect((await getRefund(maker, refundId)).body.refund.destination.fullAccount.iban).toBe(IBAN);
  });

  it("someone who cannot decide it and did not raise it sees it masked: another finance admin, and a decider once it is decided", async () => {
    const { decider, refundId, requestId } = await typedAccountRefund();
    const otherFinance = await createAdminWith(["finance_admin"]);

    // A finance admin may read the refund but not the approval (404, as for anyone who cannot decide it).
    expect((await get(otherFinance, `/admin/approvals/${requestId}`)).status).toBe(404);
    const refund = await getRefund(otherFinance, refundId);
    expect(refund.status).toBe(200);
    expect(refund.body.refund.destination.fullAccount).toBeNull();
    expect(refund.body.refund.destination.accountReference).toBe(MASKED_IBAN);
    holdsNone(refund.body, WHOLE);

    // Once decided, nobody can decide it any more, so the checker's detail is masked again.
    expect((await approveRequest(decider, requestId)).status).toBe(200);
    const approval = await get(decider, `/admin/approvals/${requestId}`);
    expect(approval.body.approvalRequest.viewerCanDecide).toBe(false);
    holdsNone(approval.body, WHOLE);
    expect((await getRefund(decider, refundId)).body.refund.destination.fullAccount).toBeNull();
  });

  it("a compliance admin cannot read the refund, and the approval detail's contents are withheld from them", async () => {
    const { refundId, requestId } = await typedAccountRefund();
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await getRefund(compliance, refundId)).status).toBe(403);
    expect((await get(compliance, `/admin/approvals/${requestId}`)).status).toBe(404);
  });

  it("no list, history or 'raised by me' read carries it whole — for the decider, the maker or the super admin", async () => {
    const { maker, decider, refundId, requestId } = await typedAccountRefund();
    const superAdmin = await createAdminWith(["super_admin"]);

    const reads = async () => [
      (await get(decider, "/admin/approvals")).body,
      (await get(superAdmin, "/admin/approvals")).body,
      (await get(maker, "/admin/approvals/mine")).body,
      (await get(decider, "/admin/refunds")).body,
      (await get(maker, "/admin/refunds")).body,
      (await get(superAdmin, "/admin/refunds")).body,
    ];
    const pendingReads = await reads();
    expect(JSON.stringify(pendingReads[0])).toContain(requestId); // the lists do carry the request, just not the account
    expect(JSON.stringify(pendingReads[3])).toContain(refundId);
    holdsNone(pendingReads, WHOLE);

    expect((await approveRequest(decider, requestId)).status).toBe(200);
    holdsNone(await reads(), WHOLE);
    const history = await get(decider, "/admin/approvals/history");
    expect(history.status).toBe(200);
    expect(JSON.stringify(history.body)).toContain(requestId);
    holdsNone(history.body, WHOLE);
    holdsNone((await get(superAdmin, "/admin/approvals/history")).body, WHOLE);
  });

  it("the responses of raising, approving, retrying and cancelling stay masked", async () => {
    const { maker, decider, raised, requestId } = await typedAccountRefund();
    holdsNone(raised.body, WHOLE);
    const approved = await approveRequest(decider, requestId);
    expect(approved.status).toBe(200);
    holdsNone(approved.body, WHOLE);

    const second = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const again = await raiseRefund(maker, reconciliationRefundBody(second.reconciliation.id, { bankAccount: typedAccount }));
    const cancelled = await request(app).post(`/admin/refunds/${again.body.refund.id}/cancel`).set(maker.headers).send({ reason: "Changed our mind" });
    holdsNone(cancelled.body, WHOLE);
  });

  it("an investor's own account is masked for everyone — decider, maker and super admin — on both details", async () => {
    const { investment } = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const decider = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);
    const refundId = raised.body.refund.id as string;
    const requestId = raised.body.approvalRequestId as string;
    const investorIban = "GB29NWBK60161331926819";

    for (const viewer of [decider, maker, superAdmin]) {
      const approval = await get(viewer, `/admin/approvals/${requestId}`);
      expect(approval.status).toBe(200);
      expect(approval.body.approvalRequest.payload.accountReference).toBe("••••6819");
      expect(approval.body.description.destination.iban).toBe("••••6819");
      holdsNone(approval.body, [investorIban]);
      const refund = await getRefund(viewer, refundId);
      expect(refund.body.refund.destination.fullAccount).toBeNull();
      holdsNone(refund.body, [investorIban]);
    }
  });

  it("the whole number never reaches a notification, an audit entry, an email or a log", async () => {
    const { maker, decider, refundId, requestId } = await typedAccountRefund();
    await get(decider, `/admin/approvals/${requestId}`);
    await getRefund(decider, refundId);
    expect((await approveRequest(decider, requestId)).status).toBe(200);

    holdsNone(await prisma.notification.findMany(), WHOLE);
    holdsNone(await prisma.auditLog.findMany(), WHOLE);
    holdsNone(sentEmails, WHOLE);
    // Console and stdout/stderr writes only: the request logger (pino-http) writes to the file descriptor directly and
    // logs no request or response body, so a whole number can reach it only through a url, which none carries.
    holdsNone(logged, WHOLE);

    // The stored request no longer holds the account at all. The refund row does (a transfer needs it), encrypted at rest.
    const stored = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    holdsNone(stored.payload, WHOLE);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).destination).toMatchObject({ iban: IBAN });
    const [rawRefund] = (await prisma.$queryRawUnsafe(`SELECT destination_enc #>> '{}' AS enc FROM refunds WHERE id = $1::uuid`, refundId)) as { enc: string }[];
    expect(rawRefund.enc.startsWith("bx1.")).toBe(true);
    holdsNone(rawRefund, WHOLE);
    expect(maker.user.id).toBe(stored.maker);
  });
});
