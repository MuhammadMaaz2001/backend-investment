import { describe, expect, it } from "vitest";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import { bankFieldsFor, bankRequirementsFor } from "../../src/investors/bank/requirements";
import { compactBankReference } from "../../src/investors/bank/iban";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { AE_ADDRESS, AE_BANK_DETAILS, DE_ADDRESS, DE_BANK_DETAILS, GB_ADDRESS, GB_BANK_DETAILS, KE_ADDRESS, KE_BANK_DETAILS, PK_ADDRESS, PK_BANK_DETAILS } from "../factories/bank";

// The one shared check for a payout account (investors/bank/evaluate.ts): the same required details for every country,
// judged only by "is it given" - never by a format, a country's own rules or anything Airwallex says.

function individual(bank: Record<string, string | null>, address: Record<string, string | null>, over: Partial<BankAccountShape> = {}): BankAccountShape {
  return {
    kind: "individual",
    legalName: "Amara Okafor",
    firstName: "Amara",
    lastName: "Okafor",
    address: { street: address.street ?? null, city: address.city ?? null, state: address.state ?? null, postcode: address.postcode ?? null, country: address.country ?? null },
    bankDetails: { bankName: bank.bankName, country: bank.country, iban: bank.iban ?? null, accountNumber: bank.accountNumber ?? null, swiftBic: bank.swiftBic },
    ...over,
  };
}

const names = (issues: { name: string }[]) => issues.map((i) => i.name);

const COUNTRIES: [string, Record<string, string>, Record<string, string>][] = [
  ["GB", GB_BANK_DETAILS, GB_ADDRESS],
  ["AE", AE_BANK_DETAILS, AE_ADDRESS],
  ["PK", PK_BANK_DETAILS, PK_ADDRESS],
  ["KE", KE_BANK_DETAILS, KE_ADDRESS],
  ["DE", DE_BANK_DETAILS, DE_ADDRESS],
];

describe("the required details are the same for every country", () => {
  it("a complete account passes in each country", () => {
    for (const [country, bank, address] of COUNTRIES) expect(evaluateBankAccount(individual(bank, address)), country).toEqual([]);
  });

  it("the holder's address is optional: none of it is needed, in any country", () => {
    for (const [country, bank] of COUNTRIES) expect(evaluateBankAccount(individual(bank, {})), country).toEqual([]);
  });

  it("an empty account lists every required detail once, in the order the form asks for them", () => {
    const empty = individual({}, {}, { firstName: null, lastName: null, legalName: null });
    expect(names(evaluateBankAccount(empty))).toEqual([
      "accountHolder.firstName",
      "accountHolder.lastName",
      "bankDetails.country",
      "bankDetails.bankName",
      "bankDetails.swiftBic",
      "bankDetails.accountNumber",
    ]);
  });

  it("each required detail is reported on its own when it alone is empty", () => {
    const gb = () => individual(GB_BANK_DETAILS, GB_ADDRESS);
    const cases: [string, (a: BankAccountShape) => void][] = [
      ["accountHolder.firstName", (a) => (a.firstName = null)],
      ["accountHolder.lastName", (a) => (a.lastName = null)],
      ["bankDetails.country", (a) => (a.bankDetails.country = null)],
      ["bankDetails.bankName", (a) => (a.bankDetails.bankName = "   ")],
      ["bankDetails.swiftBic", (a) => (a.bankDetails.swiftBic = null)],
    ];
    for (const [name, blank] of cases) {
      const account = gb();
      blank(account);
      const issues = evaluateBankAccount(account);
      expect(names(issues), name).toEqual([name]);
      expect(issues[0], name).toMatchObject({ kind: "missing", message: expect.stringMatching(/is required\.$/) });
    }
  });

  it("an individual must give a first and last name; a company gives neither (its registered name is the holder)", () => {
    expect(names(evaluateBankAccount(individual(GB_BANK_DETAILS, GB_ADDRESS, { firstName: null, lastName: null })))).toEqual(["accountHolder.firstName", "accountHolder.lastName"]);
    const company: BankAccountShape = { ...individual(GB_BANK_DETAILS, GB_ADDRESS, { firstName: null, lastName: null }), kind: "company", legalName: "Acme Capital Ltd" };
    expect(evaluateBankAccount(company)).toEqual([]);
    expect(names(evaluateBankAccount({ ...company, legalName: null }))).toEqual(["legalName"]);
  });
});

describe("no value is held to a format", () => {
  const gb = (bank: Record<string, string | null>) => evaluateBankAccount(individual({ ...GB_BANK_DETAILS, ...bank }, GB_ADDRESS));

  it("an IBAN: no format, length, check-digit or country rule", () => {
    expect(gb({ iban: "GB00NWBK60161331926819" })).toEqual([]); // check digits don't add up
    expect(gb({ iban: "GB29NWBK6016133192681" })).toEqual([]); // wrong length
    expect(gb({ iban: DE_BANK_DETAILS.iban })).toEqual([]); // another country's IBAN on a UK bank
    expect(gb({ iban: "12345678" })).toEqual([]); // not an IBAN at all
  });

  it("an account number alone is as good as an IBAN alone, and one of the two is required", () => {
    expect(gb({ iban: null, accountNumber: "12345678" })).toEqual([]);
    const none = gb({ iban: null, accountNumber: null });
    expect(none).toEqual([expect.objectContaining({ name: "bankDetails.accountNumber", label: "Account number or IBAN", kind: "missing" })]);
  });

  it("a SWIFT/BIC: any length, any characters, any country's letters", () => {
    expect(gb({ swiftBic: "DEUTDEFF" })).toEqual([]); // a German code on a UK bank
    expect(gb({ swiftBic: "ABC" })).toEqual([]);
    expect(gb({ swiftBic: "NOT A CODE!" })).toEqual([]);
  });

  it("an address in any shape, with no postcode, state or country", () => {
    expect(evaluateBankAccount(individual(GB_BANK_DETAILS, { street: "Somewhere" }))).toEqual([]);
    expect(evaluateBankAccount(individual(GB_BANK_DETAILS, { postcode: "540" }))).toEqual([]);
  });

  it("IBANs and account numbers are stored trimmed, upper-cased and without spaces", () => {
    expect(compactBankReference(" gb29 nwbk 6016 1331 9268 19 ")).toBe("GB29NWBK60161331926819");
  });
});

describe("the requirements an investor's form is built from", () => {
  it("list the same fields whatever the country, with no pattern and no list of options", () => {
    const gb = bankRequirementsFor("GB", "individual");
    for (const country of ["AE", "PK", "KE", "DE", null]) {
      const other = bankRequirementsFor(country, "individual");
      expect(other.fields).toEqual(gb.fields);
      expect(other.oneOf).toEqual([["bankDetails.accountNumber", "bankDetails.iban"]]);
    }
    for (const field of gb.fields) expect(Object.keys(field).sort()).toEqual(["label", "name", "required"]);
  });

  it("require exactly: bank country, bank name, SWIFT/BIC and an individual's two names; the address and the IBAN/account number are not required on their own", () => {
    const required = bankFieldsFor("individual").filter((f) => f.required).map((f) => f.name);
    expect(required).toEqual(["accountHolder.firstName", "accountHolder.lastName", "bankDetails.country", "bankDetails.bankName", "bankDetails.swiftBic"]);
    expect(bankFieldsFor("company").filter((f) => f.required).map((f) => f.name)).toEqual(["bankDetails.country", "bankDetails.bankName", "bankDetails.swiftBic"]);
    expect(bankFieldsFor("individual").filter((f) => f.name.startsWith("accountAddress.")).every((f) => !f.required)).toBe(true);
  });
});
