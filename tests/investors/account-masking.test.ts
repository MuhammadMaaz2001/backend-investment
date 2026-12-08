import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { authHeaderFor } from "../helpers/auth";
import { maskBankDetailsRecord } from "../../src/investors/bank/account";
import {
  INVESTOR_BANK,
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  investmentRefundBody,
  raiseRefund,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

// No response, to an investor or to an admin, carries a whole account number or IBAN of an investor's or a
// refund recipient's account: they are masked to their last four characters. The whole values stay in the
// stored records (a payment needs them) and on the signed PDF. The one exception is an account an admin typed in
// for an unidentified sender, whole on the single detail for whoever can decide it or raised it
// (tests/refunds/full-account-reveal.test.ts).

const INVESTOR_IBAN = INVESTOR_BANK.iban; // GB29NWBK60161331926819
const INVESTOR_ACCOUNT_NUMBER = "98765432";
const SENDER_IBAN = "GB82WEST12345698765432";
const SENDER_ACCOUNT_NUMBER = "55566677";

/** Every whole value that must never appear, in any spelling a response could print it. */
const SECRETS = [INVESTOR_IBAN, INVESTOR_ACCOUNT_NUMBER, SENDER_IBAN, SENDER_ACCOUNT_NUMBER, "GB29 NWBK 6016 1331 9268 19", "GB82 WEST 1234 5698 7654 32"];

function expectNoFullAccount(res: { status: number; body: unknown }, label: string) {
  expect(res.status, `${label} should have answered`).toBeLessThan(300);
  const text = JSON.stringify(res.body);
  for (const secret of SECRETS) expect(text, `${label} must not contain ${secret}`).not.toContain(secret);
}

describe("an account number and IBAN are masked in every JSON response", () => {
  it("the signed agreement's snapshot on the investor's own investment reads, and the admin detail", async () => {
    const f = await createFundedInvestment({ bank: { ...INVESTOR_BANK, accountNumber: INVESTOR_ACCOUNT_NUMBER } });
    const investorHeaders = authHeaderFor(f.user.id, { roles: ["investor"] });
    const admin = await createAdminWith(["finance_admin"]);

    // The stored snapshot is untouched — the whole values are what was printed on the agreement.
    const stored = await prisma.investment.findUniqueOrThrow({ where: { id: f.investment.id } });
    const storedDetails = (stored.agreementPartySnapshot as { bankDetails: { details: Record<string, string> } }).bankDetails.details;
    expect(storedDetails.iban).toBe(INVESTOR_IBAN);
    expect(storedDetails.accountNumber).toBe(INVESTOR_ACCOUNT_NUMBER);

    const one = await request(app).get(`/investments/${f.investment.id}`).set(investorHeaders);
    expectNoFullAccount(one, "GET /investments/:id");
    expect(one.body.investment.agreementPartySnapshot.bankDetails.details).toMatchObject({ iban: "••••6819", accountNumber: "••••5432", bankName: INVESTOR_BANK.bankName, country: "GB", swiftBic: INVESTOR_BANK.swiftBic });
    expect(one.body.investment.agreementPartySnapshot.bankDetails.legalName).toBe("Amara Okafor");

    expectNoFullAccount(await request(app).get("/investments").set(investorHeaders), "GET /investments");

    const adminOne = await request(app).get(`/admin/investments/${f.investment.id}`).set(admin.headers);
    expectNoFullAccount(adminOne, "GET /admin/investments/:id");
    expect(adminOne.body.investment.agreementPartySnapshot.bankDetails.details.iban).toBe("••••6819");
    expectNoFullAccount(await request(app).get("/admin/investments").set(admin.headers), "GET /admin/investments");

    // The investor's own account views were already masked and stay so.
    expectNoFullAccount(await request(app).get("/investors/me/bank-account").set(investorHeaders), "GET /investors/me/bank-account");
    expectNoFullAccount(await request(app).get("/investors/me/agreement-profile").set(investorHeaders), "GET /investors/me/agreement-profile");
    expectNoFullAccount(await request(app).get(`/admin/investors/${f.investorProfile.id}/bank-account`).set(admin.headers), "GET /admin/investors/:id/bank-account");
  });

  it("a refund to an investor's own account: the raise, the reads, the approval and its description — and the money still goes to the whole account", async () => {
    const f = await createFundedInvestment({ bank: { ...INVESTOR_BANK, accountNumber: INVESTOR_ACCOUNT_NUMBER } });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);

    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: f.investment.id }).set(maker.headers);
    expectNoFullAccount(preview, "GET /admin/refunds/preview");

    const raised = await raiseRefund(maker, investmentRefundBody(f.investment.id));
    expect(raised.status).toBe(201);
    expectNoFullAccount(raised, "POST /admin/refunds");
    const approvalId = raised.body.approvalRequestId as string;
    const refundId = raised.body.refund.id as string;

    // What the approver reads: the detail (stored payload + description), the lists and the history.
    const detail = await request(app).get(`/admin/approvals/${approvalId}`).set(checker.headers);
    expectNoFullAccount(detail, "GET /admin/approvals/:id");
    expect(detail.body.description.destination).toMatchObject({ accountHolderName: "Amara Okafor", bankName: INVESTOR_BANK.bankName, swiftBic: INVESTOR_BANK.swiftBic, iban: "••••6819" });
    // The request itself holds no account: its last four and a keyed fingerprint.
    expect(detail.body.approvalRequest.payload.destination).toBeUndefined();
    expect(detail.body.approvalRequest.payload.accountReference).toBe("••••6819");
    expectNoFullAccount(await request(app).get("/admin/approvals").set(checker.headers), "GET /admin/approvals");
    expectNoFullAccount(await request(app).get("/admin/approvals/mine").set(maker.headers), "GET /admin/approvals/mine");
    expectNoFullAccount(await request(app).get("/admin/refunds").set(maker.headers), "GET /admin/refunds");
    expectNoFullAccount(await request(app).get(`/admin/refunds/${refundId}`).set(maker.headers), "GET /admin/refunds/:id");

    // The stored copy is whole, because it is what is sent.
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    expect((refund.destination as { iban: string }).iban).toBe(INVESTOR_IBAN);

    expectNoFullAccount(await approveRequest(checker, approvalId), "POST /admin/approvals/:id/approve");
    expect(await sendApprovedRefunds()).toBe(1);
    expect(fakeAirwallex.createCalls[0].beneficiary).toMatchObject({ iban: INVESTOR_IBAN, accountNumber: INVESTOR_ACCOUNT_NUMBER });

    expectNoFullAccount(await request(app).get("/admin/approvals/history").set(checker.headers), "GET /admin/approvals/history");
    expectNoFullAccount(await request(app).get(`/admin/refunds/${refundId}`).set(maker.headers), "GET /admin/refunds/:id (sent)");
  });

  it("a refund to an account an admin typed for an unidentified sender: whole only on the single detail, for its decider and maker", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { reconciliation } = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const bankAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "Barclays", bankCountry: "GB", iban: SENDER_IBAN, accountNumber: SENDER_ACCOUNT_NUMBER, swiftBic: "BARCGB22" };

    const raised = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount }));
    expect(raised.status).toBe(201);
    expectNoFullAccount(raised, "POST /admin/refunds (sender)");
    const approvalId = raised.body.approvalRequestId as string;

    const detail = await request(app).get(`/admin/approvals/${approvalId}`).set(checker.headers);
    // The decider reads the account whole here, to check it was typed correctly.
    expect(detail.body.approvalRequest.payload.destination).toBeUndefined();
    expect(detail.body.description.destination).toMatchObject({ iban: SENDER_IBAN, accountNumber: SENDER_ACCOUNT_NUMBER, accountHolderName: "Jane Q Sender" });
    expectNoFullAccount(await request(app).get("/admin/approvals").set(checker.headers), "GET /admin/approvals (sender)");
    expectNoFullAccount(await request(app).get("/admin/refunds").set(maker.headers), "GET /admin/refunds (sender)");

    const makerDetail = await request(app).get(`/admin/refunds/${raised.body.refund.id}`).set(maker.headers);
    expect(makerDetail.body.refund.destination.fullAccount).toMatchObject({ iban: SENDER_IBAN, accountNumber: SENDER_ACCOUNT_NUMBER });
    expect(makerDetail.body.refund.destination.accountReference).toBe("••••5432");
    expectNoFullAccount(await approveRequest(checker, approvalId), "POST /admin/approvals/:id/approve (sender)");
    expect(await sendApprovedRefunds()).toBe(1);
    expect(fakeAirwallex.createCalls[0].beneficiary).toMatchObject({ iban: SENDER_IBAN, accountNumber: SENDER_ACCOUNT_NUMBER, firstName: "Jane Q", lastName: "Sender" });
    expectNoFullAccount(await request(app).get("/admin/approvals/history").set(checker.headers), "GET /admin/approvals/history (sender)");
  });
});

describe("maskBankDetailsRecord", () => {
  it("masks the account number, IBAN and clearing code to their last four characters and leaves every other key", () => {
    expect(maskBankDetailsRecord({ bankName: "NatWest", country: "GB", iban: INVESTOR_IBAN, accountNumber: "12345678", localClearingCode: "601613", swiftBic: "NWBKGB2L", extra: { a: "1" } })).toEqual({
      bankName: "NatWest",
      country: "GB",
      iban: "••••6819",
      accountNumber: "••••5678",
      localClearingCode: "••••1613",
      swiftBic: "NWBKGB2L",
      extra: { a: "1" },
    });
    expect(maskBankDetailsRecord({ iban: "AB1" })).toEqual({ iban: "••••" }); // too short to show any of it
    expect(maskBankDetailsRecord({})).toEqual({});
  });
});
