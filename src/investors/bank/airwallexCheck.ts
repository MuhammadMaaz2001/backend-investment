import { AirwallexError, validateBeneficiary, type TransferBeneficiary } from "../../lib/airwallex";
import { describeFieldError } from "../../lib/airwallexBeneficiary";
import type { BankAccountShape } from "./types";
import { env } from "../../config/env";

// Asks Airwallex whether it would accept an account. Run once local checks have passed (the form has
// already told the investor everything it can on its own) — on submit, and later by the retry job for
// details saved while Airwallex could not be asked.

export type AirwallexCheck =
  | { outcome: "validated" }
  | { outcome: "refused"; errors: { field: string | null; message: string }[]; message: string }
  | { outcome: "unavailable" }
  // This deployment has no Airwallex (fully manual): nothing is asked, nothing is recorded, and an account counts as usable when it is complete.
  | { outcome: "not_connected" };

/** Airwallex's field -> the request-body path an investor corrects it at. */
const REQUEST_FIELD: Record<string, string> = {
  iban: "bankDetails.iban",
  swift_code: "bankDetails.swiftBic",
  account_number: "bankDetails.accountNumber",
  bank_name: "bankDetails.bankName",
  bank_country_code: "bankDetails.country",
  first_name: "accountHolder.firstName",
  last_name: "accountHolder.lastName",
  street_address: "accountAddress.street",
  city: "accountAddress.city",
  state: "accountAddress.state",
  postcode: "accountAddress.postcode",
  country_code: "accountAddress.country",
};

/** The account as the beneficiary Airwallex checks (and, for a refund, pays). Assumes it passed the local checks. */
export function beneficiaryFromShape(shape: BankAccountShape): TransferBeneficiary {
  const b = shape.bankDetails;
  return {
    entityType: shape.kind,
    accountHolderName: shape.legalName ?? "",
    firstName: shape.firstName,
    lastName: shape.lastName,
    bankName: b.bankName ?? "",
    bankCountry: b.country ?? "",
    iban: b.iban ?? null,
    accountNumber: b.accountNumber ?? null,
    swiftBic: b.swiftBic ?? "",
    routingNumber: b.localClearingCode ?? null,
    address: {
      street: shape.address.street ?? "",
      city: shape.address.city ?? "",
      state: shape.address.state,
      postcode: shape.address.postcode,
      country: shape.address.country ?? "",
    },
  };
}

export async function checkWithAirwallex(shape: BankAccountShape): Promise<AirwallexCheck> {
  if (!env.AIRWALLEX_CONNECTED) return { outcome: "not_connected" };
  try {
    const result = await validateBeneficiary(beneficiaryFromShape(shape));
    if (result.ok) return { outcome: "validated" };
    const errors = result.errors.map((e) => ({
      field: REQUEST_FIELD[e.source.split(".").pop() ?? ""] ?? null,
      message: describeFieldError(e),
    }));
    const message = errors.length > 0 ? errors.map((e) => e.message).join(" ") : "The bank network did not accept these details.";
    return { outcome: "refused", errors, message };
  } catch (err) {
    if (err instanceof AirwallexError) return { outcome: "unavailable" };
    throw err;
  }
}
