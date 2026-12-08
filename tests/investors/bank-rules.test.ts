import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { isCountryCode } from "../../src/lib/country";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import { evaluateAgreementRequirements } from "../../src/investors/agreementRequirements";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { DE_ADDRESS, GB_ADDRESS, GB_BANK_DETAILS, gbChangeBody } from "../factories/bank";

// Local bank-details rules: each missing item once, no format checked, and which country codes exist.

const shape = (bankDetails: BankAccountShape["bankDetails"], overrides: Partial<BankAccountShape> = {}): BankAccountShape => ({
  kind: "individual",
  legalName: "Amara Okafor",
  firstName: "Amara",
  lastName: "Okafor",
  address: { street: GB_ADDRESS.street, city: GB_ADDRESS.city, state: null, postcode: GB_ADDRESS.postcode, country: "GB" },
  bankDetails,
  ...overrides,
});
const fieldsOf = (issues: { name: string }[]) => issues.map((i) => i.name);

describe("each missing item is listed once", () => {
  it("no field appears twice, however empty the account is", () => {
    const empty = evaluateBankAccount(shape({}, { firstName: null, lastName: null, legalName: null, address: { street: null, city: null, state: null, postcode: null, country: null } }));
    expect(new Set(fieldsOf(empty)).size).toBe(empty.length);
    expect(empty.filter((i) => i.label.includes("IBAN"))).toHaveLength(1); // "Account number or IBAN", once
  });

  it("readiness.missing on the investor's account endpoint lists every field once, and says nothing of the bank network", async () => {
    const { user, investorProfile } = await createUser({ fullName: "Amara Okafor" });
    await prisma.investingAccount.create({
      data: { investorId: investorProfile.id, type: "individual", legalName: "Amara Okafor", firstName: "Amara", lastName: "Okafor", addressStreet: DE_ADDRESS.street, addressCity: "Berlin", addressCountry: "DE", bankDetails: { bankName: "Deutsche Bank", country: "DE", swiftBic: "DEUTDEFF" } },
    });
    const res = await request(app).get("/investors/me/bank-account").set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.status).toBe(200);
    const fields = res.body.readiness.missing.map((m: { field: string }) => m.field);
    expect(fields).toEqual(["bankDetails.accountNumber"]);
    expect(res.body.readiness.missing.filter((m: { label: string }) => m.label === "Account number or IBAN")).toHaveLength(1);
    expect(Object.keys(res.body.readiness).sort()).toEqual(["complete", "missing"]);
    expect(res.body.bankAccount.validation).toBeUndefined();
  });

  it("the agreement's missing list repeats no item either, and lists only empty required details", () => {
    const input = {
      partyType: "individual" as const,
      identityDocumentType: null,
      identityDocumentNumber: null,
      bankAccount: { legalName: "Amara Okafor", firstName: "Amara", lastName: "Okafor", address: { street: "1 Test Street", city: "Berlin", state: null, postcode: "1", country: "DE" }, details: { bankName: "Deutsche Bank", country: "DE", swiftBic: "x" } },
    };
    const keys = evaluateAgreementRequirements(input).missing.map((m) => m.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k === "bankDetails_accountNumber_or_iban")).toHaveLength(1);
    expect(keys).toEqual(["identity_document_type", "identity_document_number", "bankDetails_accountNumber_or_iban"]);
  });
});

describe("no format is checked on a save", () => {
  it("through the API: a UK account with a German SWIFT code, a short postcode and no address at all is saved", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { accountAddress: {}, bankDetails: { ...GB_BANK_DETAILS, swiftBic: "DEUTDEFF" } }));
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    expect(res.body.outcome.readiness).toEqual({ complete: true, missing: [] });
    const odd = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, swiftBic: "ab" }, accountAddress: { postcode: "540" } }));
    expect(odd.status).toBe(202); // a change to details that exist: waits for its emailed code, but is not refused
  });

  it("through the API: only an EMPTY required detail is refused, and every one is named at once", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send({ accountHolder: {}, bankDetails: { bankName: "  ", iban: " " } });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    expect(Object.keys(res.body.error.details.fieldErrors).sort()).toEqual([
      "accountHolder.firstName",
      "accountHolder.lastName",
      "bankDetails.accountNumber",
      "bankDetails.bankName",
      "bankDetails.country",
      "bankDetails.swiftBic",
    ]);
    expect(res.body.error.details.issues.every((i: { kind: string }) => i.kind === "missing")).toBe(true);
    expect(await prisma.investingAccount.count()).toBe(0);
  });
});

describe("country codes: only real countries", () => {
  const PSEUDO_AND_NON_COUNTRIES = ["XA", "XB", "EZ", "EU", "UN", "ZZ", "QO", "AC", "CP", "CQ", "DG", "EA", "IC", "TA", "AA", "QM", "QZ", "XC", "XZ", "UK", "FX"];

  it("refuses pseudo-regions, groupings and the reserved non-country codes", () => {
    for (const code of PSEUDO_AND_NON_COUNTRIES) expect(isCountryCode(code), code).toBe(false);
  });

  it("accepts the ISO 3166-1 states and territories, and Kosovo", () => {
    for (const code of ["GB", "AE", "PK", "KE", "US", "DE", "FR", "GG", "JE", "IM", "HK", "TW", "PS", "XK", "AX", "CW"]) expect(isCountryCode(code), code).toBe(true);
    let accepted = 0;
    for (let a = 65; a <= 90; a += 1) for (let b = 65; b <= 90; b += 1) if (isCountryCode(String.fromCharCode(a, b))) accepted += 1;
    expect(accepted).toBe(250); // the 249 ISO codes plus XK — a change here means the runtime's country data changed
  });

  it("refuses lower case, wrong length, digits and the empty string", () => {
    for (const code of ["gb", "G", "GBR", "G1", "", " GB"]) expect(isCountryCode(code), JSON.stringify(code)).toBe(false);
  });

  it("the requirements endpoint refuses a pseudo-region with a 422 and accepts a real country", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    for (const country of ["XA", "XB", "EZ", "EU", "UN", "ZZ", "QO", "UK"]) {
      const res = await request(app).get("/investors/me/bank-account/requirements").query({ country }).set(headers);
      expect(res.status, country).toBe(422);
    }
    expect((await request(app).get("/investors/me/bank-account/requirements").query({ country: "GB" }).set(headers)).status).toBe(200);
  });

  it("a pseudo-region is refused as the bank's country and as the address's country when saving", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const bankSide = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, country: "XA" } }));
    expect(bankSide.status).toBe(422);
    const addressSide = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { accountAddress: { ...GB_ADDRESS, country: "EZ" } }));
    expect(addressSide.status).toBe(422);
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
  });
});
