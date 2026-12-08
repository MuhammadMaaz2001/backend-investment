/**
 * What an Airwallex beneficiary looks like, and how the company's own destination details become one.
 * Pure (no network, no env) so the real client and the test fake build exactly the same thing, and
 * so it can be unit-tested. See lib/airwallex.ts for the calls.
 */

export interface TransferBeneficiary {
  entityType: "individual" | "company";
  /** The company's name, or the individual's full name — Airwallex's `account_name`. */
  accountHolderName: string;
  /** An individual's given and family names. Where absent the full name is split (admin-typed accounts only). */
  firstName?: string | null;
  lastName?: string | null;
  bankName: string;
  /** ISO 3166-1 alpha-2. */
  bankCountry: string;
  iban?: string | null;
  accountNumber?: string | null;
  swiftBic: string;
  /** A US ABA routing number; sent only for a US bank, and only when one was supplied. */
  routingNumber?: string | null;
  address: {
    street: string;
    city: string;
    state?: string | null;
    postcode?: string | null;
    /** ISO 3166-1 alpha-2. */
    country: string;
  };
}

/** The `beneficiary` object Airwallex's transfer-create and beneficiary-validate calls take. */
export function buildBeneficiary(b: TransferBeneficiary) {
  const bank: Record<string, string> = {
    account_currency: "USD",
    account_name: b.accountHolderName,
    bank_country_code: b.bankCountry,
    swift_code: b.swiftBic,
    bank_name: b.bankName,
  };
  if (b.iban) bank.iban = b.iban;
  if (b.accountNumber) bank.account_number = b.accountNumber;
  if (b.bankCountry === "US" && b.routingNumber) {
    bank.account_routing_type1 = "aba";
    bank.account_routing_value1 = b.routingNumber;
  }

  const address: Record<string, string> = { country_code: b.address.country, street_address: b.address.street, city: b.address.city };
  if (b.address.state) address.state = b.address.state;
  if (b.address.postcode) address.postcode = b.address.postcode;

  if (b.entityType === "company") {
    return { entity_type: "COMPANY", company_name: b.accountHolderName, address, bank_details: bank };
  }
  if (b.firstName?.trim() && b.lastName?.trim()) {
    return { entity_type: "PERSONAL", first_name: b.firstName.trim(), last_name: b.lastName.trim(), address, bank_details: bank };
  }
  const parts = b.accountHolderName.trim().split(/\s+/);
  const lastName = parts.length > 1 ? parts[parts.length - 1] : parts[0];
  const firstName = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
  return { entity_type: "PERSONAL", first_name: firstName, last_name: lastName, address, bank_details: bank };
}

export type BuiltBeneficiary = ReturnType<typeof buildBeneficiary>;

// The last path segment of Airwallex's `source` for a bad field, in words a person recognises.
export const FIELD_LABELS: Record<string, string> = {
  iban: "IBAN",
  swift_code: "SWIFT/BIC",
  account_number: "account number",
  account_name: "account holder name",
  bank_country_code: "bank country",
  bank_name: "bank name",
  account_routing_value1: "routing number",
  street_address: "street",
  city: "city",
  postcode: "postcode",
  state: "state",
  country_code: "country",
  first_name: "first name",
  last_name: "last name",
  company_name: "company name",
};

export function fieldLabel(source: string): string {
  const last = source.split(".").pop() ?? source;
  const label = FIELD_LABELS[last] ?? last.replace(/_/g, " ");
  return source.includes(".address.") ? `${label} (in the address)` : label;
}

export interface BeneficiaryFieldError {
  /** Airwallex's path, e.g. beneficiary.bank_details.iban. */
  source: string;
  code: string | null;
}

/**
 * A refusal in plain words. Airwallex's own codes (observed live): 001 required and missing, 083 an
 * IBAN whose check digits don't add up, 036 an IBAN from another country, 032 a SWIFT/BIC from
 * another country. Anything else is described without guessing at why.
 */
export function describeFieldError(error: BeneficiaryFieldError): string {
  const label = fieldLabel(error.source);
  switch (error.code) {
    case "001":
      return `The ${label} is required.`;
    case "083":
      return `The ${label} isn't a valid number — its check digits don't add up. Please check it against your bank statement.`;
    case "036":
      return `The ${label} doesn't belong to a bank in the country you chose.`;
    case "032":
      return `The ${label} doesn't match the country of your bank.`;
    default:
      return `The ${label} isn't in a format the bank network accepts.`;
  }
}
