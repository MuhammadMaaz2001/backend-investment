import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createUnmatchedDeposit, raiseRefund, reconciliationRefundBody, sendApprovedRefunds, approveRequest } from "../factories/refunds";

// A refund to the SENDER of an unidentified deposit goes to an account an admin typed in. Before the refund
// is raised (so before anyone is asked to approve it) the account is checked with the company's own rules and
// then Airwallex's validation; an individual's name is entered as a first and a last name, never one string
// that is split by guess.

const SENDER_IBAN = "GB82WEST12345698765432";
const individual = (overrides: Record<string, unknown> = {}) => ({
  entityType: "individual",
  firstName: "Jane Q",
  lastName: "Sender",
  bankName: "Barclays",
  bankCountry: "GB",
  iban: SENDER_IBAN,
  swiftBic: "BARCGB22",
  ...overrides,
});

async function setup(payerName = "Jane Q Sender") {
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { reconciliation } = await createUnmatchedDeposit({ payerName });
  return { maker, checker, reconciliation };
}
const nothingRaised = async () => {
  expect(await prisma.refund.count()).toBe(0);
  expect(await prisma.approvalRequest.count({ where: { entityType: "refund" } })).toBe(0);
};

describe("an admin-typed account is checked with Airwallex before the refund is raised", () => {
  it("raises when Airwallex accepts it — asked once, with the typed first and last name and address", async () => {
    const { maker, reconciliation } = await setup();
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual() }));
    expect(res.status).toBe(201);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect(fakeAirwallex.validateCalls[0]).toMatchObject({
      entityType: "individual",
      accountHolderName: "Jane Q Sender",
      firstName: "Jane Q",
      lastName: "Sender",
      bankCountry: "GB",
      iban: SENDER_IBAN,
      address: { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" },
    });
    // The two names are frozen on the refund as typed.
    const refund = await prisma.refund.findFirstOrThrow();
    expect(refund.destination).toMatchObject({ source: "admin_supplied", accountHolderName: "Jane Q Sender", firstName: "Jane Q", lastName: "Sender" });
  });

  it("refused by Airwallex: nothing is raised, no approval request exists, and the reason is in plain words", async () => {
    const { maker, reconciliation } = await setup();
    fakeAirwallex.failNextValidate("refuse");
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual() }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_ACCOUNT_REFUSED");
    expect(res.body.error.message).toMatch(/The bank network would not accept this account, so the refund was not raised/);
    expect(res.body.error.details.errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/required/i) })]);
    await nothingRaised();
    expect(fakeAirwallex.validateCalls).toHaveLength(1);

    // The deposit is still free to be refunded once the account is fixed.
    const retry = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual() }));
    expect(retry.status).toBe(201);
  });

  it("Airwallex cannot be asked: nothing is raised (503), and a retry works once it can", async () => {
    const { maker, reconciliation } = await setup();
    fakeAirwallex.failNextValidate("unreachable");
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual() }));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("REFUND_ACCOUNT_NOT_CHECKED");
    expect(res.body.error.message).toMatch(/could not be asked to check this account right now/);
    await nothingRaised();
    expect((await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual() }))).status).toBe(201);
  });

  it("the company holds the details to no format of its own: a bad IBAN reaches Airwallex, which refuses it and nothing is raised; a SWIFT/BIC of another country is Airwallex's to judge too", async () => {
    const { maker, reconciliation } = await setup();
    const badChecksum = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual({ iban: "GB00WEST12345698765432" }) }));
    expect(badChecksum.status).toBe(422);
    expect(badChecksum.body.error.code).toBe("REFUND_ACCOUNT_REFUSED");
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    await nothingRaised();

    const otherCountrySwift = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual({ swiftBic: "DEUTDEFF" }) }));
    expect(otherCountrySwift.status).toBe(201); // no rule of ours stops it; the fake Airwallex accepted it
    expect(fakeAirwallex.validateCalls).toHaveLength(2);
  });

  it("a name that does not match the sender is still refused first, before anything is asked of Airwallex", async () => {
    const { maker, reconciliation } = await setup("Jane Q Sender");
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual({ firstName: "Someone", lastName: "Else" }) }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_PAYER_MISMATCH");
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
  });

  it("a validated account goes all the way: approved, sent with the typed names, never a guessed split", async () => {
    const { maker, checker, reconciliation } = await setup("Mary Jane van der Berg");
    const raised = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual({ firstName: "Mary Jane", lastName: "van der Berg" }) }));
    expect(raised.status).toBe(201);
    expect((await approveRequest(checker, raised.body.approvalRequestId)).status).toBe(200);
    expect(await sendApprovedRefunds()).toBe(1);
    // A split of the full name on its last space would have sent first "Mary Jane van der" / last "Berg".
    expect(fakeAirwallex.createCalls[0].beneficiary).toMatchObject({ firstName: "Mary Jane", lastName: "van der Berg", accountHolderName: "Mary Jane van der Berg" });
  });
});

describe("an individual's name is two fields, a company's is one", () => {
  it("an individual needs a first and a last name, and one combined name is refused", async () => {
    const { maker, reconciliation } = await setup();
    const body = (bankAccount: Record<string, unknown>) => reconciliationRefundBody(reconciliation.id, { bankAccount });
    const combined = await raiseRefund(maker, body({ ...individual(), firstName: undefined, lastName: undefined, accountHolderName: "Jane Q Sender" }));
    expect(combined.status).toBe(422);
    expect(JSON.stringify(combined.body)).toMatch(/first name is required/);
    expect(JSON.stringify(combined.body)).toMatch(/send the first and last name as separate fields/);

    const missingLast = await raiseRefund(maker, body({ ...individual(), lastName: undefined }));
    expect(missingLast.status).toBe(422);
    expect(JSON.stringify(missingLast.body)).toMatch(/last name is required/);

    const both = await raiseRefund(maker, body({ ...individual(), accountHolderName: "Jane Q Sender" }));
    expect(both.status).toBe(422);
    await nothingRaised();
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
  });

  it("a company is held in its registered name: first and last names are refused", async () => {
    const { maker, reconciliation } = await setup("Acme Holdings Ltd");
    const company = { entityType: "company", accountHolderName: "Acme Holdings Ltd", bankName: "Barclays", bankCountry: "GB", iban: SENDER_IBAN, swiftBic: "BARCGB22" };
    const withNames = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: { ...company, firstName: "Jane", lastName: "Sender" } }));
    expect(withNames.status).toBe(422);
    expect(JSON.stringify(withNames.body)).toMatch(/registered name/);
    const noName = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: { ...company, accountHolderName: undefined } }));
    expect(noName.status).toBe(422);
    await nothingRaised();

    const ok = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: company }));
    expect(ok.status).toBe(201);
    expect(fakeAirwallex.validateCalls[0]).toMatchObject({ entityType: "company", accountHolderName: "Acme Holdings Ltd", firstName: null, lastName: null });
    expect((await prisma.refund.findFirstOrThrow()).destination).toMatchObject({ entityType: "company", firstName: null, lastName: null });
  });

  it("the first and last name are each limited to 50 characters, as Airwallex limits them", async () => {
    const { maker, reconciliation } = await setup();
    const res = await raiseRefund(maker, reconciliationRefundBody(reconciliation.id, { bankAccount: individual({ firstName: "J".repeat(51) }) }));
    expect(res.status).toBe(422);
    await nothingRaised();
  });
});
