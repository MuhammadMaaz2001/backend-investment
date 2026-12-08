import type { AccountKind } from "./types";

// What a bank-details form asks for, and what a save is refused for. ONE fixed list for every country, kept by
// the company and never derived from Airwallex (its own check runs in the background and only sets the status admins
// see, investors/bank/changes.ts). A save is refused only for a required field that is empty — never for a format.
//
// Required: bank country, bank name, the holder's first and last name (an individual; a company's holder is its
// registered name), an account number OR an IBAN, and a SWIFT/BIC. The holder's address is optional.

export interface BankFieldRequirement {
  /** The request-body path this value is sent in, e.g. `bankDetails.swiftBic`, `accountAddress.postcode`. */
  name: string;
  /** Written for the investor — use as the field's label. */
  label: string;
  required: boolean;
}

export interface BankRequirements {
  /** The bank's country (ISO alpha-2) the caller asked about; null when none has been chosen yet. */
  country: string | null;
  entityType: AccountKind;
  currency: "USD";
  fields: BankFieldRequirement[];
  /** Groups of fields where at least one must be given: always the account number or the IBAN. */
  oneOf: string[][];
}

/** The account number / IBAN pair: neither is required on its own, one of them is. */
export const ACCOUNT_REFERENCE_FIELDS = ["bankDetails.accountNumber", "bankDetails.iban"] as const;

const HOLDER_FIELDS: BankFieldRequirement[] = [
  { name: "accountHolder.firstName", label: "First name", required: true },
  { name: "accountHolder.lastName", label: "Last name", required: true },
];

const BANK_FIELDS: BankFieldRequirement[] = [
  { name: "bankDetails.country", label: "Bank country", required: true },
  { name: "bankDetails.bankName", label: "Bank name", required: true },
  { name: "bankDetails.iban", label: "IBAN", required: false },
  { name: "bankDetails.accountNumber", label: "Account number", required: false },
  { name: "bankDetails.swiftBic", label: "SWIFT/BIC code", required: true },
];

const ADDRESS_FIELDS: BankFieldRequirement[] = [
  { name: "accountAddress.country", label: "Country (account holder's address)", required: false },
  { name: "accountAddress.street", label: "Street address", required: false },
  { name: "accountAddress.city", label: "City", required: false },
  { name: "accountAddress.state", label: "State or region", required: false },
  { name: "accountAddress.postcode", label: "Postcode", required: false },
];

/** The fields of the form for an account holder of this kind, in the order the form asks for them. */
export function bankFieldsFor(kind: AccountKind): BankFieldRequirement[] {
  return [...(kind === "company" ? [] : HOLDER_FIELDS), ...BANK_FIELDS, ...ADDRESS_FIELDS];
}

export function bankRequirementsFor(country: string | null, kind: AccountKind): BankRequirements {
  return { country, entityType: kind, currency: "USD", fields: bankFieldsFor(kind), oneOf: [[...ACCOUNT_REFERENCE_FIELDS]] };
}
