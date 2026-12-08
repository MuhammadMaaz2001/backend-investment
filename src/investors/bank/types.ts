/** One field of Airwallex's beneficiary schema, reduced to what the company uses. */
export interface SchemaField {
  /** Airwallex's own key, e.g. `iban`, `swift_code`, `postcode`. */
  key: string;
  required: boolean;
  /** A regular expression the value must match, as Airwallex states it; null when it states none. */
  pattern: string | null;
}

export type EntityKind = "PERSONAL" | "COMPANY";

/** The investor-facing name for an account's holder type. */
export type AccountKind = "individual" | "company";

export interface BankAddress {
  street: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string | null;
}

/** The part of an investing account that lives in its `bank_details` JSON. */
export interface StoredBankDetails {
  bankName?: string | null;
  country?: string | null;
  accountNumber?: string | null;
  iban?: string | null;
  swiftBic?: string | null;
  localClearingCode?: string | null;
  additionalDetails?: Record<string, string> | null;
}

/** Everything about a payout account that is checked and sent: the one shape the local rules, the
 * Airwallex check, the readiness check and a refund's destination are all built from. */
export interface BankAccountShape {
  kind: AccountKind;
  /** The account holder as the bank knows them: an individual's first + last name, a company's registered name. */
  legalName: string | null;
  firstName: string | null;
  lastName: string | null;
  address: BankAddress;
  bankDetails: StoredBankDetails;
}
