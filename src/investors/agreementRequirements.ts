import { AgreementDetailsIncompleteError } from "../errors/AppError";
import { evaluateBankAccount } from "./bank/evaluate";
import { bankFieldsFor, ACCOUNT_REFERENCE_FIELDS } from "./bank/requirements";
import type { BankAccountShape } from "./bank/types";

// ==========================================================
// The one place that decides which details the investor must have provided before they can SIGN
// their agreement — and, because the API returns this list, the one place a frontend learns it
// from. Nothing here is enforced when the investor SAVES: someone part-way through the form is
// never blocked, they are only told what is still needed. It is enforced when the agreement is
// signed (esign/service.ts's signEnvelope), which refuses with the same list, before anything is
// signed or stored. See CLAUDE.md's agreement-requirements entry.
//
// The bank-account items are the same for every country (investors/bank/requirements.ts): bank country, bank
// name, the holder's first and last name, an account number or IBAN, and a SWIFT/BIC. The missing ones come from
// investors/bank/evaluate.ts, the same check a refund and a payout use; only an EMPTY required detail is listed,
// never a format complaint.
//
// Deliberately NOT required: next of kin (the agreement prints it when present; the business
// confirmed it stays optional) and tax id (the template's own row is optional).
// ==========================================================

export interface AgreementRequirement {
  /** Stable identifier — safe for a client to key on. */
  key: string;
  /** Written for the investor; use as the field's label. */
  label: string;
  /**
   * Where the client supplies it, as request-body paths (`bankDetails.swiftBic`). Usually one;
   * when there are several, any ONE of them satisfies the requirement (account number or IBAN).
   */
  fields: string[];
}

export interface MissingAgreementRequirement extends AgreementRequirement {
  /** A sentence for the investor saying what to add. */
  message: string;
}

export interface AgreementRequirements {
  /** True when nothing is missing — the agreement can be signed as far as these details go. */
  complete: boolean;
  /** Everything required of THIS investor, whether or not it is filled in — mark these fields as required. */
  required: AgreementRequirement[];
  /** The subset still missing, in the order the form asks for them. */
  missing: MissingAgreementRequirement[];
}

/** The facts the check reads — exactly what the investor's own record (and the agreement's party snapshot) holds. */
export interface AgreementRequirementsInput {
  partyType: "individual" | "business";
  identityDocumentType: string | null;
  identityDocumentNumber: string | null;
  bankAccount: {
    legalName: string;
    details: unknown;
    /** An individual's names and the account holder's address — absent on a snapshot frozen before they existed. */
    firstName?: string | null;
    lastName?: string | null;
    address?: { street: string | null; city: string | null; state: string | null; postcode: string | null; country: string | null } | null;
  } | null;
}

interface RequirementDef extends AgreementRequirement {
  message: string;
  appliesTo: "individual" | "business" | "both";
  isProvided(input: AgreementRequirementsInput, bank: Record<string, unknown>): boolean;
}

function has(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function bankDetailsOf(input: AgreementRequirementsInput): Record<string, unknown> {
  const details = input.bankAccount?.details;
  return details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
}

const REQUIREMENTS: RequirementDef[] = [
  // A company's identity is its registration number, which comes from its approved business
  // verification and is not entered on this form — so these two are for individuals only.
  {
    key: "identity_document_type",
    label: "Identity document type",
    fields: ["identityDocumentType"],
    message: "Choose the type of identity document you'll use, for example a passport.",
    appliesTo: "individual",
    isProvided: (i) => has(i.identityDocumentType),
  },
  {
    key: "identity_document_number",
    label: "Identity document number",
    fields: ["identityDocumentNumber"],
    message: "Enter your identity document number — it is printed on your agreement.",
    appliesTo: "individual",
    isProvided: (i) => has(i.identityDocumentNumber),
  },
];

const publicShape = ({ key, label, fields }: RequirementDef): AgreementRequirement => ({ key, label, fields });

const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function shapeOf(input: AgreementRequirementsInput): BankAccountShape | null {
  const account = input.bankAccount;
  if (!account) return null;
  const d = bankDetailsOf(input);
  return {
    kind: input.partyType === "business" ? "company" : "individual",
    legalName: textOf(account.legalName),
    firstName: textOf(account.firstName),
    lastName: textOf(account.lastName),
    address: {
      street: textOf(account.address?.street),
      city: textOf(account.address?.city),
      state: textOf(account.address?.state),
      postcode: textOf(account.address?.postcode),
      country: textOf(account.address?.country),
    },
    bankDetails: {
      bankName: textOf(d.bankName),
      country: textOf(d.country),
      accountNumber: textOf(d.accountNumber),
      iban: textOf(d.iban),
      swiftBic: textOf(d.swiftBic),
      localClearingCode: textOf(d.localClearingCode),
    },
  };
}

const keyOf = (name: string) => name.replace(/\./g, "_");

export function evaluateAgreementRequirements(input: AgreementRequirementsInput): AgreementRequirements {
  const applicable = REQUIREMENTS.filter((r) => r.appliesTo === "both" || r.appliesTo === input.partyType);
  const bank = bankDetailsOf(input);
  const missing: MissingAgreementRequirement[] = applicable
    .filter((r) => !r.isProvided(input, bank))
    .map((r) => ({ ...publicShape(r), message: r.message }));
  const required: AgreementRequirement[] = applicable.map(publicShape);

  // The bank account: the required details, from the one shared check.
  const kind = input.partyType === "business" ? "company" : "individual";
  const shape = shapeOf(input);
  for (const field of bankFieldsFor(kind).filter((f) => f.required)) {
    required.push({ key: keyOf(field.name), label: field.label, fields: [field.name] });
  }
  required.push({ key: "bankDetails_accountNumber_or_iban", label: "Account number or IBAN", fields: [...ACCOUNT_REFERENCE_FIELDS] });
  if (!shape) {
    missing.push({ key: "bank_account", label: "Payout bank account", fields: ["bankDetails"], message: "Add the bank account your payouts and refunds should be sent to." });
  } else {
    for (const issue of evaluateBankAccount(shape)) {
      missing.push({
        key: issue.name === "legalName" ? "bank_account_holder" : issue.label === "Account number or IBAN" ? "bankDetails_accountNumber_or_iban" : keyOf(issue.name),
        label: issue.label,
        fields: [issue.name],
        message: issue.message,
      });
    }
  }
  // Each missing item once, whichever list it came from.
  const seenKeys = new Set<string>();
  const uniqueMissing = missing.filter((m) => (seenKeys.has(m.key) ? false : (seenKeys.add(m.key), true)));
  return { complete: uniqueMissing.length === 0, required, missing: uniqueMissing };
}

/** Throws the signing refusal, naming what's missing in words the investor uses. No-op when complete. */
export function assertAgreementRequirementsMet(input: AgreementRequirementsInput): void {
  const { complete, missing } = evaluateAgreementRequirements(input);
  if (complete) return;
  throw new AgreementDetailsIncompleteError(
    `Your agreement can't be signed yet — please add: ${missing.map((m) => m.label).join(", ")}. Nothing has been signed.`,
    { missing },
  );
}
