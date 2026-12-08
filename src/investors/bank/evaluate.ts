import { bankFieldsFor, ACCOUNT_REFERENCE_FIELDS } from "./requirements";
import type { BankAccountShape } from "./types";

// The ONE place that decides whether a payout bank account is complete. Used when details are submitted, when the
// agreement is signed, when a refund is raised and by the retry job, so those can never disagree. It needs no
// network and holds nothing to a format: a detail is either given or it is missing (requirements.ts has the list).
// Airwallex's own check (lib/airwallex.ts's validateBeneficiary) is a second, separate step that runs in the
// background; its answer is only recorded as the account's validation status and is never a reason to refuse a save.

export interface BankIssue {
  /** The request-body path of the field (`bankDetails.swiftBic`), or `legalName` / `bankAccount` for the whole. */
  name: string;
  label: string;
  kind: "missing";
  /** A sentence for the investor. */
  message: string;
}

function has(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** The value a requirement's `name` reads from the account. */
export function valueOf(account: BankAccountShape, name: string): string | null {
  const b = account.bankDetails;
  const a = account.address;
  const raw =
    name === "accountHolder.firstName" ? account.firstName
    : name === "accountHolder.lastName" ? account.lastName
    : name === "bankDetails.bankName" ? b.bankName
    : name === "bankDetails.country" ? b.country
    : name === "bankDetails.iban" ? b.iban
    : name === "bankDetails.accountNumber" ? b.accountNumber
    : name === "bankDetails.swiftBic" ? b.swiftBic
    : name === "accountAddress.street" ? a.street
    : name === "accountAddress.city" ? a.city
    : name === "accountAddress.state" ? a.state
    : name === "accountAddress.postcode" ? a.postcode
    : name === "accountAddress.country" ? a.country
    : null;
  return has(raw) ? raw.trim() : null;
}

/** Every required detail that is empty, one finding per field, in the order the form asks for them. */
export function evaluateBankAccount(account: BankAccountShape): BankIssue[] {
  const issues: BankIssue[] = [];

  if (account.kind === "company" && !has(account.legalName)) {
    issues.push({ name: "legalName", label: "Company name", kind: "missing", message: "The company's registered name is missing from its business record, so it can't be used as the account holder. Please contact support." });
  }

  for (const field of bankFieldsFor(account.kind)) {
    if (field.required && valueOf(account, field.name) === null) issues.push({ name: field.name, label: field.label, kind: "missing", message: `${field.label} is required.` });
  }

  if (ACCOUNT_REFERENCE_FIELDS.every((name) => valueOf(account, name) === null)) {
    issues.push({ name: "bankDetails.accountNumber", label: "Account number or IBAN", kind: "missing", message: "Enter your account number or your IBAN." });
  }
  return issues;
}
