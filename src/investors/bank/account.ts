import type { BankValidationStatus, InvestingAccount, Prisma } from "../../generated/prisma/client";
import { PLATFORM_CURRENCY, BANK_CHANGE_MAX_RESENDS } from "../../config/constants";
import { env } from "../../config/env";
import { evaluateBankAccount, type BankIssue } from "./evaluate";
import type { AccountKind, BankAccountShape, StoredBankDetails } from "./types";

/**
 * An investing account's bank details as they are read out: without a `currency`. Records saved
 * while the form still asked for one may hold a value (one holds "EWE", which is not a currency);
 * it is never trusted or shown, because every account is USD — see PLATFORM_CURRENCY. Everything
 * that reads the stored JSON goes through this, so the stale value can't travel any further.
 */
export function bankDetailsForRead(stored: Prisma.JsonValue | null | undefined): Record<string, unknown> {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const { currency: _ignored, ...rest } = stored as Record<string, unknown>;
  return rest;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** What the checks need of a payout account: an investor's (InvestingAccount) or an agent's (AgentBankAccount, always an individual: no `type`). */
export interface BankAccountRow {
  type?: string | null;
  legalName: string;
  firstName: string | null;
  lastName: string | null;
  addressStreet: string | null;
  addressCity: string | null;
  addressState: string | null;
  addressPostcode: string | null;
  addressCountry: string | null;
  bankDetails: Prisma.JsonValue;
  detailsChangedAt: Date | null;
  validationStatus: BankValidationStatus;
  validatedAt: Date | null;
  validationMessage: string | null;
}

export function storedDetailsOf(account: Pick<BankAccountRow, "bankDetails">): StoredBankDetails {
  const raw = bankDetailsForRead(account.bankDetails);
  return {
    bankName: text(raw.bankName),
    country: text(raw.country),
    accountNumber: text(raw.accountNumber),
    iban: text(raw.iban),
    swiftBic: text(raw.swiftBic),
    localClearingCode: text(raw.localClearingCode),
    additionalDetails: raw.additionalDetails && typeof raw.additionalDetails === "object" ? (raw.additionalDetails as Record<string, string>) : null,
  };
}

/** The account as the checks and the Airwallex call see it. */
export function shapeFromAccount(account: BankAccountRow): BankAccountShape {
  return {
    kind: account.type === "company" ? "company" : "individual",
    legalName: text(account.legalName),
    firstName: text(account.firstName),
    lastName: text(account.lastName),
    address: {
      street: text(account.addressStreet),
      city: text(account.addressCity),
      state: text(account.addressState),
      postcode: text(account.addressPostcode),
      country: text(account.addressCountry),
    },
    bankDetails: storedDetailsOf(account),
  };
}

/** Whether any bank details exist yet. Their absence is what lets a first entry apply without a code. */
export function hasBankDetails(shape: BankAccountShape): boolean {
  const d = shape.bankDetails;
  return Boolean(d.bankName || d.iban || d.accountNumber);
}

/** The `bank_details` JSON stored for a shape — only values that are set. */
export function bankDetailsJson(d: StoredBankDetails): Prisma.InputJsonValue {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (v === null || v === undefined || v === "") continue;
    if (k === "additionalDetails" && typeof v === "object" && Object.keys(v as object).length === 0) continue;
    out[k] = v;
  }
  return out as Prisma.InputJsonValue;
}

// ---------------------------------------------------------------- masking

/** "••••6819": never more than the last four characters of an account number or IBAN. */
export function maskReference(value: string | null | undefined): string | null {
  const v = text(value);
  if (!v) return null;
  const compact = v.replace(/\s+/g, "");
  return compact.length <= 4 ? "••••" : `••••${compact.slice(-4)}`;
}

/**
 * Stored bank details (a record from the JSON column or a signed snapshot) with the account number, IBAN and
 * local clearing code masked to their last four characters and every other key as it was. For anything that
 * returns an account's details under their own names (the signed agreement's snapshot): no response carries
 * a whole account number or IBAN — the signed PDF alone does.
 */
export function maskBankDetailsRecord(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...details };
  for (const key of ["iban", "accountNumber", "localClearingCode"]) {
    if (typeof out[key] === "string") out[key] = maskReference(out[key] as string);
  }
  return out;
}

/** The bank details an investor or an admin may see: the account number and IBAN masked to their last four. */
export function maskedBankDetails(d: StoredBankDetails) {
  return {
    bankName: d.bankName ?? null,
    country: d.country ?? null,
    accountReference: maskReference(d.iban ?? d.accountNumber ?? null),
    swiftBic: d.swiftBic ?? null,
    localClearingCode: maskReference(d.localClearingCode ?? null),
  };
}

function maskName(name: string | null): string | null {
  if (!name) return null;
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${w[0]}•••`)
    .join(" ");
}

/** What the permanent history keeps of a set of details: enough to tell two apart, never enough to use. */
export function maskedForHistory(shape: BankAccountShape) {
  const b = shape.bankDetails;
  return {
    holder: maskName(shape.legalName),
    bankName: b.bankName ?? null,
    bankCountry: b.country ?? null,
    accountReference: maskReference(b.iban ?? b.accountNumber ?? null),
    swift: b.swiftBic ? `${b.swiftBic.slice(0, 4)}•••` : null,
    addressCity: shape.address.city ?? null,
    addressCountry: shape.address.country ?? null,
  };
}

// ---------------------------------------------------------------- readiness

export interface BankReadiness {
  /** Nothing required is missing. */
  complete: boolean;
  issues: BankIssue[];
  validationStatus: BankValidationStatus;
  validatedAt: Date | null;
  validationMessage: string | null;
  /** Complete AND accepted by Airwallex: the only state a refund or payout may be sent to. Admin views only. */
  ready: boolean;
}

export function evaluateAccountReadiness(account: BankAccountRow | null): BankReadiness {
  if (!account) {
    return {
      complete: false,
      issues: [{ name: "bankAccount", label: "Payout bank account", kind: "missing", message: "Add the bank account your payouts and refunds should be sent to." }],
      validationStatus: "not_validated",
      validatedAt: null,
      validationMessage: null,
      ready: false,
    };
  }
  const issues = evaluateBankAccount(shapeFromAccount(account));
  const complete = issues.length === 0;
  return {
    complete,
    issues,
    validationStatus: account.validationStatus,
    validatedAt: account.validatedAt,
    validationMessage: account.validationMessage,
    ready: complete && account.validationStatus === "validated",
  };
}

// ---------------------------------------------------------------- views

/** Who is reading. Airwallex's check of the details runs in the background and is shown to admins only: an investor's view carries none of it. */
export type BankAudience = "investor" | "admin";

/** The investor's or an admin's view of an account: masked, with its change time and, for an admin only, its validation state. */
export function bankAccountView(account: BankAccountRow & { id: string }, audience: BankAudience = "investor") {
  const shape = shapeFromAccount(account);
  const validation =
    audience === "admin"
      ? { validation: { status: account.validationStatus, validatedAt: account.validatedAt ? account.validatedAt.toISOString() : null, message: account.validationMessage } }
      : {};
  return {
    id: account.id,
    entityType: shape.kind,
    legalName: account.legalName,
    firstName: shape.firstName,
    lastName: shape.lastName,
    currency: PLATFORM_CURRENCY,
    address: shape.address.street || shape.address.city || shape.address.country ? shape.address : null,
    bankDetails: maskedBankDetails(shape.bankDetails),
    detailsChangedAt: account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null,
    ...validation,
  };
}

/** `complete` and what is missing for everyone; whether the bank network accepted the details (`ready`, `validationStatus`) for an admin only. */
export function readinessView(r: BankReadiness, audience: BankAudience = "investor") {
  const missing = r.issues.map((i) => ({ field: i.name, label: i.label, kind: i.kind, message: i.message }));
  return audience === "admin" ? { complete: r.complete, ready: r.ready, missing, validationStatus: r.validationStatus } : { complete: r.complete, missing };
}

export function pendingChangeView(row: { id: string; expiresAt: Date; lastSentAt: Date; sends: number; attempts: number }) {
  const cooldownEnds = new Date(row.lastSentAt.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000);
  return {
    id: row.id,
    expiresAt: row.expiresAt.toISOString(),
    resendAvailableAt: cooldownEnds.toISOString(),
    resendsLeft: Math.max(0, BANK_CHANGE_MAX_RESENDS - (row.sends - 1)),
    attemptsLeft: Math.max(0, env.OTP_MAX_ATTEMPTS - row.attempts),
  };
}

export function accountKindOf(kycType: string | null | undefined): AccountKind {
  return kycType === "business" ? "company" : "individual";
}
