import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createApprovedInvestor, createUser } from "../factories/users";
import { createValidatedAccount, GB_BANK_DETAILS, gbChangeBody } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { settleBankValidations } from "../../src/investors/bank/changes";

// A value the API shows masked (••••4567) must never be saved back as if it were the value. Leaving a field out keeps what is stored;
// sending the mask gets a plain-words 422 for that field, not a complaint about characters.

const FULL_NUMBER = "AB1234567";
const PROFILE = "/investors/me/agreement-profile";

async function investorWithNumber() {
  const { user, investorProfile } = await createUser();
  const headers = authHeaderFor(user.id);
  const saved = await request(app).patch(PROFILE).set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: FULL_NUMBER });
  expect(saved.status).toBe(200);
  return { user, investorProfile, headers };
}
const stored = async (investorId: string) => (await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId } })).identityDocumentNumber;

describe("identity document number", () => {
  it("a PATCH that leaves the number out keeps the stored one (what the form sends when it is unchanged)", async () => {
    const { investorProfile, headers } = await investorWithNumber();
    const read = await request(app).get(PROFILE).set(headers);
    expect(read.body.agreementProfile.identityDocumentNumber).toBe("••••4567");

    const res = await request(app).patch(PROFILE).set(headers).send({ identityDocumentType: "national_id", nextOfKin: { name: "Jane Doe" } });
    expect(res.status).toBe(200);
    expect(await stored(investorProfile.id)).toBe(FULL_NUMBER);
    expect(res.body.agreementProfile.identityDocumentNumber).toBe("••••4567");
  });

  it("sending the masked value back is 422 with a message that says what to do, and changes nothing", async () => {
    const { investorProfile, headers } = await investorWithNumber();
    for (const masked of ["••••4567", "••••", "AB•••4567", "●●●●4567"]) {
      const res = await request(app).patch(PROFILE).set(headers).send({ identityDocumentNumber: masked });
      expect(res.status, masked).toBe(422);
      expect(res.body.error.details.fieldErrors.identityDocumentNumber, masked).toEqual(["Enter the full document number or leave it unchanged"]);
    }
    expect(await stored(investorProfile.id)).toBe(FULL_NUMBER);
  });

  it("a different, ordinary bad number still gets the character message, and a real new number still saves", async () => {
    const { investorProfile, headers } = await investorWithNumber();
    const bad = await request(app).patch(PROFILE).set(headers).send({ identityDocumentNumber: "AB#12345" });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.fieldErrors.identityDocumentNumber).toEqual(["Only letters, digits, spaces, hyphens and slashes are allowed"]);
    const good = await request(app).patch(PROFILE).set(headers).send({ identityDocumentNumber: "ZZ7654321" });
    expect(good.status).toBe(200);
    expect(await stored(investorProfile.id)).toBe("ZZ7654321");
  });

  it("the same applies to the correction made while signing", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id);
    // Not an envelope route's concern: the shared field schema refuses the mask before any envelope is looked at.
    const res = await request(app).patch("/esign/envelopes/00000000-0000-0000-0000-000000000000/party-details").set(headers).send({ identityDocumentNumber: "••••4567" });
    expect(res.status).toBe(422);
    expect(res.body.error.details.fieldErrors.identityDocumentNumber).toEqual(["Enter the full document number or leave it unchanged"]);
    const tax = await request(app).patch("/esign/envelopes/00000000-0000-0000-0000-000000000000/party-details").set(headers).send({ taxId: "••••1234" });
    expect(tax.status).toBe(422);
    expect(tax.body.error.details.fieldErrors.taxId).toEqual(["Enter the full tax ID or leave it unchanged"]);
  });
});

describe("bank details", () => {
  it("a masked account number, IBAN or clearing code is refused in plain words and the saved account is untouched", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id);
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    const before = (await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails;

    const read = await request(app).get("/investors/me/bank-account").set(headers);
    expect(read.body.bankAccount.bankDetails.accountReference).toBe("••••6819");

    for (const [field, message] of [
      ["iban", "Enter the full account number or IBAN, or leave the bank details unchanged"],
      ["accountNumber", "Enter the full account number or IBAN, or leave the bank details unchanged"],
      ["localClearingCode", "Enter the full sort code or routing number, or leave the bank details unchanged"],
    ] as const) {
      const res = await request(app)
        .post("/investors/me/bank-account/changes")
        .set(headers)
        .send({ bankDetails: { ...GB_BANK_DETAILS, [field]: "••••6819" } });
      expect(res.status, field).toBe(422);
      expect(res.body.error.details.fieldErrors[`bankDetails`] ?? res.body.error.details.fieldErrors[field], field).toEqual([message]);
    }
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails).toEqual(before);
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
  });

  it("sending only the parts that changed keeps the rest: an omitted bankDetails leaves the saved account alone", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id);
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    const res = await request(app).patch(PROFILE).set(headers).send({ identityDocumentType: "passport" });
    expect(res.status).toBe(200);
    expect(res.body.bankAccountChange).toBeNull();
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails).toMatchObject({ iban: GB_BANK_DETAILS.iban });
  });
});

describe("empty required bank details come back per field", () => {
  it("a first entry with required details empty is 422 with details.fieldErrors for each, and saves nothing", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id);
    const res = await request(app)
      .post("/investors/me/bank-account/changes")
      .set(headers)
      .send({ accountAddress: { street: "1 Test Street", city: "London", country: "GB" }, bankDetails: { bankName: "NatWest", country: "GB", accountNumber: "31926819" } });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    const { fieldErrors, issues } = res.body.error.details;
    expect(Object.keys(fieldErrors).sort()).toEqual(["accountHolder.firstName", "accountHolder.lastName", "bankDetails.swiftBic"]);
    for (const messages of Object.values(fieldErrors)) expect(messages).toEqual([expect.any(String)]);
    expect(issues.map((i: { field: string }) => i.field).sort()).toEqual(Object.keys(fieldErrors).sort());
    expect(await prisma.investingAccount.count({ where: { investorId: investorProfile.id } })).toBe(0);
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
  });

  it("a change to saved details with a required field emptied is refused the same way: no code sent, saved account untouched", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id);
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    const before = (await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails;
    const res = await request(app)
      .post("/investors/me/bank-account/changes")
      .set(headers)
      .send({ bankDetails: { bankName: "Changed Bank", country: "GB", iban: GB_BANK_DETAILS.iban } });
    expect(res.status).toBe(422);
    expect(Object.keys(res.body.error.details.fieldErrors)).toEqual(["bankDetails.swiftBic"]);
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails).toEqual(before);
  });

  it("a value with a wrong format is not a reason to refuse: only the empty required details come back", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const res = await request(app)
      .post("/investors/me/bank-account/changes")
      .set(authHeaderFor(user.id))
      .send({ bankDetails: { bankName: "NatWest", country: "GB", accountNumber: "31926819", swiftBic: "NWBKDE2L" } });
    expect(res.status).toBe(422);
    const keys = Object.keys(res.body.error.details.fieldErrors).sort();
    expect(keys).toEqual(["accountHolder.firstName", "accountHolder.lastName"]); // the German-lettered SWIFT is accepted
  });

  it("an existing incomplete record stays as it is: the same details sent again change nothing, and reads still work", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id);
    // Saved before the rule: a real record with no SWIFT/BIC and no names.
    const account = await prisma.investingAccount.create({
      data: { investorId: investorProfile.id, type: "individual", legalName: "Amara Okafor", bankDetails: { bankName: "NatWest", country: "GB", accountNumber: "31926819" }, validationStatus: "not_validated" },
    });
    const read = await request(app).get("/investors/me/bank-account").set(headers);
    expect(read.status).toBe(200);
    expect(read.body.readiness.complete).toBe(false);
    expect(read.body.readiness.missing.length).toBeGreaterThan(0);

    const again = await request(app).post("/investors/me/bank-account/changes").set(headers).send({ bankDetails: { bankName: "NatWest", country: "GB", accountNumber: "31926819" } });
    // Exactly what is saved, sent again: nothing differs, so nothing is judged and nothing happens (the investor fixes it when they next change it).
    expect(again.status).toBe(200);
    expect(again.body.outcome.status).toBe("unchanged");
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).bankDetails).toMatchObject({ accountNumber: "31926819" });
    // A change that is still incomplete is refused whole, like any other save.
    const worse = await request(app).post("/investors/me/bank-account/changes").set(headers).send({ bankDetails: { bankName: "Other Bank", country: "GB", accountNumber: "31926819" } });
    expect(worse.status).toBe(422);
  });
});

describe("Airwallex's answer to a first entry is not in the save response", () => {
  it("a refused first entry is saved (200) and the response carries nothing of what Airwallex objected to", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    fakeAirwallex.failNextValidate("refuse");
    const res = await request(app).post("/investors/me/bank-account/changes").set(authHeaderFor(user.id)).send(gbChangeBody("Amara Okafor"));
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    expect(res.body.outcome).not.toHaveProperty("validationFieldErrors");
    expect(res.body.outcome.bankAccount).not.toHaveProperty("validation");
    expect(Object.keys(res.body.outcome.readiness).sort()).toEqual(["complete", "missing"]);
    await settleBankValidations();
    expect((await prisma.investingAccount.findFirstOrThrow({ where: { investorId: investorProfile.id } })).validationStatus).toBe("refused");
  });
});
