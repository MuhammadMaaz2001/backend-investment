import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runBankValidationRetry } from "../../src/investors/bank/changes";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { GB_ADDRESS, gbChangeBody, setBankAccountViaApi } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";
import {
  INVESTOR_BANK,
  createAdminWith,
  createFundedInvestment,
  createUnmatchedDeposit,
  getRefund,
  investmentRefundBody,
  raiseAndApprove,
  raiseRefund,
  reconciliationRefundBody,
  sendApprovedRefunds,
} from "../factories/refunds";

// A refund goes to the account the investor set up (investors/bank), and only to details the bank
// network accepted. It reads those details ONCE, when it is raised: the approver is shown how recently
// they changed, and whether they changed again afterwards.

const DAY = 24 * 60 * 60 * 1000;

async function funded() {
  const f = await createFundedInvestment();
  const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: f.investorProfile.id } });
  return { ...f, account, maker: await createAdminWith(["finance_admin"]), checker: await createAdminWith(["admin"]) };
}

describe("a refund needs complete, validated payout details", () => {
  it("is refused when the investor's details are incomplete, naming what is missing in plain words", async () => {
    const { investment, maker, account } = await funded();
    await prisma.investingAccount.update({ where: { id: account.id }, data: { firstName: null, lastName: null } });

    const res = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
    expect(res.body.error.details.missing.sort()).toEqual(["First name", "Last name"]);
    expect(res.body.error.message).toMatch(/has not finished adding their payout bank account/);
    expect(res.body.error.message).not.toMatch(/accountHolder|accountAddress|bankDetails\./);
    expect(await prisma.refund.count()).toBe(0);

    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: investment.id }).set(maker.headers);
    expect(preview.body.canRaise).toBe(false);
    expect(preview.body.destination.missing.sort()).toEqual(["First name", "Last name"]);
  });

  it("a malformed IBAN is no longer 'incomplete' on our side — it is whatever Airwallex said, and a refund goes only to validated details", async () => {
    const { investment, maker, account } = await funded();
    const malformed = { ...INVESTOR_BANK, iban: "GB00NWBK60161331926819" }; // check digits don't add up

    // Refused by Airwallex when it was saved: a refund is refused with the reason.
    await prisma.investingAccount.update({ where: { id: account.id }, data: { bankDetails: malformed, validationStatus: "refused", validatedAt: null, validationMessage: "The IBAN is not valid." } });
    const refused = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("REFUND_DESTINATION_REFUSED");

    // Saved while Airwallex could not be asked: refused until it has checked them.
    await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "not_validated", validationMessage: null } });
    const waiting = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(waiting.status).toBe(422);
    expect(waiting.body.error.code).toBe("REFUND_DESTINATION_NOT_VALIDATED");
    expect(await prisma.refund.count()).toBe(0);
  });

  it("is refused while the details are not yet validated, and goes through once the retry job validates them", async () => {
    const { investment, maker, account } = await funded();
    await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "not_validated", validatedAt: null } });

    const refused = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("REFUND_DESTINATION_NOT_VALIDATED");
    expect(refused.body.error.message).toMatch(/not been checked with the bank network yet/);
    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: investment.id }).set(maker.headers);
    expect(preview.body).toMatchObject({ canRaise: false, destination: { investorAccount: { validationStatus: "not_validated" } } });

    expect(await runBankValidationRetry()).toMatchObject({ validated: 1 });
    const ok = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(ok.status).toBe(201);
  });

  it("is refused when Airwallex refused the details, with the reason", async () => {
    const { investment, maker, account } = await funded();
    await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "refused", validatedAt: null, validationMessage: "The account number is required." } });
    const res = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_REFUSED");
    expect(res.body.error.message).toMatch(/did not accept the investor's payout bank details: The account number is required\./);
  });

  it("details saved while Airwallex was unreachable are not refundable until validated", async () => {
    const f = await createFundedInvestment({ bank: null }); // an investor with no account yet
    const maker = await createAdminWith(["finance_admin"]);
    const headers = authHeaderFor(f.user.id, { roles: ["investor"] });
    fakeAirwallex.failNextValidate("unreachable");
    await setBankAccountViaApi(headers, f.user.email, gbChangeBody(f.investorProfile.fullName));
    // The investment predates the account, so link it the way commit/signing would have.
    const created = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: f.investorProfile.id } });
    await prisma.investment.update({ where: { id: f.investment.id }, data: { investingAccountId: created.id } });

    const blocked = await raiseRefund(maker, investmentRefundBody(f.investment.id));
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("REFUND_DESTINATION_NOT_VALIDATED");
    expect(await runBankValidationRetry()).toMatchObject({ validated: 1 });
    expect((await raiseRefund(maker, investmentRefundBody(f.investment.id))).status).toBe(201);
  });

  it("an investor's refund takes the address from their own account, and an address typed beside it is refused", async () => {
    const { investment, maker } = await funded();
    const refused = await raiseRefund(maker, investmentRefundBody(investment.id, { beneficiaryAddress: GB_ADDRESS }));
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("REFUND_ADDRESS_NOT_ALLOWED");
    expect(await prisma.refund.count()).toBe(0);
  });

  it("a refund to an unidentified sender still needs the address typed with the account", async () => {
    const maker = await createAdminWith(["finance_admin"]);
    const { reconciliation } = await createUnmatchedDeposit({ payerName: "Jane Q Sender" });
    const senderAccount = { entityType: "individual", firstName: "Jane Q", lastName: "Sender", bankName: "NatWest", bankCountry: "GB", iban: INVESTOR_BANK.iban, swiftBic: INVESTOR_BANK.swiftBic };
    const res = await raiseRefund(maker, { sourceType: "reconciliation", sourceId: reconciliation.id, reason: "No investment could be found", bankAccount: senderAccount });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_REQUIRED");
    const ok = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: senderAccount }));
    expect(ok.status).toBe(201);
    expect(ok.body.refund.bankDetailsChange).toBeNull(); // no investor account behind it
  });

  it("sends the investor's first and last name and structured address to Airwallex", async () => {
    const { investment, maker, checker } = await funded();
    await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
    expect(await sendApprovedRefunds()).toBe(1);
    const beneficiary = fakeAirwallex.createCalls[0].beneficiary;
    expect(beneficiary).toMatchObject({
      entityType: "individual",
      accountHolderName: "Amara Okafor",
      firstName: "Amara",
      lastName: "Okafor",
      bankCountry: "GB",
      address: { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" },
    });
  });
});

describe("the approver is told when the details last changed", () => {
  it("shows how many days ago they changed, on the refund and on the approval request", async () => {
    const { investment, maker, account } = await funded();
    await prisma.investingAccount.update({ where: { id: account.id }, data: { detailsChangedAt: new Date(Date.now() - 3 * DAY - 60_000) } });
    const raised = await raiseRefund(maker, investmentRefundBody(investment.id));
    expect(raised.status).toBe(201);

    const expected = { daysAgo: 3, changedAfterRaised: false, note: "The investor's bank details were changed 3 days ago." };
    expect(raised.body.refund.bankDetailsChange).toMatchObject(expected);
    expect((await getRefund(maker, raised.body.refund.id)).body.refund.bankDetailsChange).toMatchObject(expected);

    const approvalId = raised.body.approvalRequestId;
    const approver = await createAdminWith(["admin"]);
    const detail = await request(app).get(`/admin/approvals/${approvalId}`).set(approver.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.approvalRequest.subject).toMatchObject({
      accountDetailsNote: "The investor's bank details were changed 3 days ago.",
      accountChangedAfterRaised: false,
      accountDetailsChangedAt: expect.any(String),
    });
    expect(detail.body.approvalRequest.description ?? "").toBeDefined();
    const list = await request(app).get("/admin/approvals").set(approver.headers);
    expect(list.body.approvalRequests.find((r: { id: string }) => r.id === approvalId).subject.accountDetailsNote).toMatch(/3 days ago/);
  });

  it("says 'today' for a change made today, and that it was not recorded when it was not", async () => {
    const a = await funded();
    const today = await raiseRefund(a.maker, investmentRefundBody(a.investment.id));
    expect(today.body.refund.bankDetailsChange).toMatchObject({ daysAgo: 0, note: "The investor's bank details were changed today." });

    const b = await funded();
    await prisma.investingAccount.update({ where: { id: b.account.id }, data: { detailsChangedAt: null } });
    const unknown = await raiseRefund(b.maker, investmentRefundBody(b.investment.id));
    expect(unknown.body.refund.bankDetailsChange).toEqual({ changedAt: null, daysAgo: null, changedAfterRaised: false, note: "When these bank details were last changed was not recorded." });
  });

  it("the preview shows the same before anything is raised", async () => {
    const { investment, maker, account } = await funded();
    await prisma.investingAccount.update({ where: { id: account.id }, data: { detailsChangedAt: new Date(Date.now() - 10 * DAY) } });
    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: investment.id }).set(maker.headers);
    expect(preview.body.destination.investorAccount.bankDetailsChange).toMatchObject({ daysAgo: 10, changedAfterRaised: false });
  });
});

describe("a refund keeps the details it was raised with", () => {
  it("sends to the details at the time it was raised even if the investor changes them afterwards, and the approver is told", async () => {
    const f = await funded();
    const headers = authHeaderFor(f.user.id, { roles: ["investor"] });
    const raised = await raiseRefund(f.maker, investmentRefundBody(f.investment.id));
    expect(raised.status).toBe(201);
    expect(raised.body.refund.bankDetailsChange.changedAfterRaised).toBe(false);

    // The investor now changes their account, through the real change flow.
    await setBankAccountViaApi(headers, f.user.email, gbChangeBody(f.investorProfile.fullName, { bankDetails: { bankName: "Other Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" } }));

    // The approver sees the refund still goes to the details it was raised with — and that they changed since.
    const refund = (await getRefund(f.maker, raised.body.refund.id)).body.refund;
    expect(refund.bankDetailsChange.changedAfterRaised).toBe(true);
    expect(refund.bankDetailsChange.note).toMatch(/changed again after this refund was raised; the refund still goes to the details as they were when it was raised/);
    expect(refund.destination.bankName).toBe(INVESTOR_BANK.bankName);
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequestId}`).set(f.checker.headers);
    expect(detail.body.approvalRequest.subject.accountChangedAfterRaised).toBe(true);

    await request(app).post(`/admin/approvals/${raised.body.approvalRequestId}/approve`).set(f.checker.headers).send({});
    expect(await sendApprovedRefunds()).toBe(1);
    expect(fakeAirwallex.createCalls[0].beneficiary.iban).toBe(INVESTOR_BANK.iban); // the old one, as raised
    expect(fakeAirwallex.createCalls[0].beneficiary.bankName).toBe(INVESTOR_BANK.bankName);
  });
});
