import { describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { generateBeneficiarySchema, validateBeneficiary } from "../../src/lib/airwallex";

import { checkWithAirwallex } from "../../src/investors/bank/airwallexCheck";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { AE_ADDRESS, AE_BANK_DETAILS, GB_ADDRESS, GB_BANK_DETAILS, KE_ADDRESS, KE_BANK_DETAILS, PK_ADDRESS, PK_BANK_DETAILS, DE_ADDRESS, DE_BANK_DETAILS } from "../factories/bank";

// Uses the REAL Airwallex client against the Airwallex SANDBOX for the two calls that move no money:
// the beneficiary schema and the beneficiary check (tests/setup.ts replaces both with a fake everywhere
// else, so this is the only place the real answers are parsed). Off by default:
//
//     AIRWALLEX_LIVE_TEST=1 npx vitest run tests/investors/bank-live-sandbox.test.ts
vi.mock("../../src/lib/airwallex", async () => await vi.importActual("../../src/lib/airwallex"));

const LIVE = process.env.AIRWALLEX_LIVE_TEST === "1";
const SANDBOX_HOSTS = ["api.sandbox.airwallex.com", "api-demo.airwallex.com"];

const shape = (bank: Record<string, string>, address: Record<string, string>): BankAccountShape => ({
  kind: "individual",
  legalName: "Test Person",
  firstName: "Test",
  lastName: "Person",
  address: { street: address.street, city: address.city, state: null, postcode: address.postcode ?? null, country: address.country },
  bankDetails: { bankName: bank.bankName, country: bank.country, iban: bank.iban ?? null, accountNumber: bank.accountNumber ?? null, swiftBic: bank.swiftBic },
});

describe.skipIf(!LIVE)("bank details against the real Airwallex sandbox", () => {
  it("is pointed at a sandbox, never a live account", () => {
    expect(SANDBOX_HOSTS).toContain(new URL(env.AIRWALLEX_BASE_URL!).hostname);
  });

  it("serves the schema for the launch countries, and for a country outside them", async () => {
    const gb = await generateBeneficiarySchema("GB", "PERSONAL");
    expect(gb!.find((f) => f.key === "iban")).toMatchObject({ required: true, pattern: "^GB[0-9]{2}[a-zA-Z0-9]{18}$" });
    const ke = await generateBeneficiarySchema("KE", "PERSONAL"); // USD over SWIFT to Kenya is supported
    expect(ke!.find((f) => f.key === "account_number")?.required).toBe(true);
    expect(ke!.some((f) => f.key === "iban")).toBe(false);
    const de = await generateBeneficiarySchema("DE", "COMPANY");
    expect(de!.find((f) => f.key === "iban")?.pattern).toBe("^DE[0-9]{2}[a-zA-Z0-9]{18}$");
    expect(de!.some((f) => f.key === "first_name")).toBe(false); // a company has no first name
    expect(await generateBeneficiarySchema("KP", "PERSONAL")).toBeNull(); // no schema: Airwallex cannot send there
  });

  it("accepts well-formed accounts in each country, and refuses a bad IBAN checksum", async () => {
    for (const [bank, address] of [[GB_BANK_DETAILS, GB_ADDRESS], [AE_BANK_DETAILS, AE_ADDRESS], [PK_BANK_DETAILS, PK_ADDRESS], [KE_BANK_DETAILS, KE_ADDRESS], [DE_BANK_DETAILS, DE_ADDRESS]] as const) {
      expect(await checkWithAirwallex(shape(bank, address)), bank.country).toEqual({ outcome: "validated" });
    }
    const bad = await checkWithAirwallex(shape({ ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" }, GB_ADDRESS));
    expect(bad.outcome).toBe("refused");
    if (bad.outcome === "refused") {
      expect(bad.errors).toEqual([expect.objectContaining({ field: "bankDetails.iban", message: expect.stringMatching(/check digits/) })]);
    }
  });

  it("refuses a missing postcode and an account number where an IBAN is required", async () => {
    const noPostcode = await checkWithAirwallex(shape(GB_BANK_DETAILS, { ...GB_ADDRESS, postcode: "" }));
    expect(noPostcode.outcome === "refused" && noPostcode.errors.some((e) => e.field === "accountAddress.postcode")).toBe(true);
    const noIban = await validateBeneficiary({ entityType: "individual", accountHolderName: "Test Person", firstName: "Test", lastName: "Person", bankName: "NatWest", bankCountry: "GB", accountNumber: "31926819", swiftBic: "NWBKGB2L", address: GB_ADDRESS });
    expect(noIban.ok).toBe(false);
  });
});
