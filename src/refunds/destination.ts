import { Prisma } from "../generated/prisma/client";
import type { BankAccountRow } from "../investors/bank/account";
import { bankDetailsForRead, maskReference, shapeFromAccount } from "../investors/bank/account";
import type { TransferBeneficiary } from "../lib/airwallex";
import { blindIndex } from "../security/crypto";
import type { z } from "zod";
import type { refundAddressSchema, refundBankAccountSchema } from "./schema";

/**
 * Where a refund goes — resolved once when the refund is raised and frozen on the refund (and, at
 * approval, on its payment): the approver approves exactly this, and a later change to the
 * investor's own record can never redirect an approved refund.
 *
 * Which account, and why (an investor's refund reads the account's details ONCE, when it is raised, and
 * that copy is what is sent — a change the investor makes afterwards does not redirect it; the approver
 * is told when the details last changed and whether they changed again after the refund was raised):
 *  - The deposit is tied to an investor (its investment is known): the investor's OWN payout
 *    account on file — the one already used for their distributions — and never one typed in
 *    beside the request. A refund can't be steered to an account an admin chose, and the
 *    investor's name is on it. The sender's name on the incoming payment is compared with the
 *    account holder and the result shown to the approver: a difference isn't an error (a company
 *    can pay on an investor's behalf) but it is exactly what a person approving should see.
 *  - The deposit is tied to no investor at all (no reference, or one that isn't ours): there is
 *    no account on file to use. The money goes back to its SENDER, so the person raising the
 *    refund supplies the account (asked of the sender out of band) and the account holder's
 *    name must match the sender's name on the incoming payment — refused otherwise. A refund is
 *    never sent to someone other than whoever sent the money without an investor's own account
 *    standing behind it. When the bank gave no sender name there is nothing to compare, and the
 *    approver is shown that the name could not be checked.
 */

export interface RefundDestination {
  source: "investor_account" | "admin_supplied";
  entityType: "individual" | "company";
  accountHolderName: string;
  bankName: string;
  bankCountry: string;
  iban: string | null;
  accountNumber: string | null;
  swiftBic: string;
  routingNumber: string | null;
  /** An individual's first and last name as the bank knows them; null for a company. */
  firstName: string | null;
  lastName: string | null;
  address: { street: string; city: string; state: string | null; postcode: string | null; country: string };
  /** The investing account this came from (null when an admin supplied the account) and when ITS details
   * last changed, as they were when the refund was raised. Shown to the approver. Absent on refunds raised before these existed. */
  accountId?: string | null;
  detailsChangedAt?: string | null;
  payerName: string | null;
  payerNameMatchesAccountHolder: boolean | null;
}

// Words a company's name is written with or without ("Acme Ltd" / "ACME Limited") that say
// nothing about who it is.
const COMPANY_SUFFIXES = new Set(["ltd", "limited", "llc", "inc", "incorporated", "corp", "corporation", "co", "company", "plc", "llp", "gmbh", "fze", "fzco", "pvt", "private", "pte", "sa", "ag", "bv", "nv"]);

/** A name reduced to what identifies it: no case, accents, punctuation, spacing or company suffix. */
export function normaliseName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !COMPANY_SUFFIXES.has(w))
    .join(" ");
}

export function namesMatch(a: string, b: string): boolean {
  const x = normaliseName(a);
  const y = normaliseName(b);
  return x.length > 0 && x === y;
}

export function compareWithPayer(holderName: string, payerName: string | null): boolean | null {
  const payer = payerName?.trim();
  return payer ? namesMatch(holderName, payer) : null;
}

/** A destination with its account number and IBAN masked to their last four characters (the other keys unchanged). */
export function maskedDestination<T extends { iban?: string | null; accountNumber?: string | null; routingNumber?: string | null }>(d: T): T {
  return { ...d, iban: maskReference(d.iban), accountNumber: maskReference(d.accountNumber), routingNumber: maskReference(d.routingNumber) } as T;
}

/** Same value, same text: keys sorted at every level, so a fingerprint does not depend on the order a record was built in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A keyed fingerprint of everything a transfer to this destination would use, so a change to it can be told without storing it. */
export function refundDestinationFingerprint(destination: unknown): string {
  return blindIndex("refund-destination", canonicalJson(destination));
}

/**
 * What a refund approval request stores (approval_requests.payload): the refund, the money, the account's last four characters and
 * a keyed fingerprint of the whole destination. Never the account number, IBAN, routing number, holder or address - those live
 * on the refund row (encrypted at rest), which is where the approver's detail view reads them from.
 */
export function refundApprovalPayload(input: { refundId: string; sourceType: string; sourceId: string | null; amount: string; currency: string | null; destination: RefundDestination }) {
  return {
    refundId: input.refundId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    amount: input.amount,
    currency: input.currency,
    accountReference: maskAccountReference(input.destination),
    destinationFingerprint: refundDestinationFingerprint(input.destination),
  };
}

/** A payload stored before the destination was kept out of it, brought to the current shape (idempotent: a current one is returned as it is). */
export function currentRefundPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { destination, ...rest } = payload as { destination?: unknown } & Record<string, unknown>;
  if (!destination || typeof destination !== "object") return payload;
  const d = destination as RefundDestination;
  return { ...rest, accountReference: maskAccountReference(d), destinationFingerprint: refundDestinationFingerprint(d) };
}

/** A refund approval's payload as it may be read. A request raised before the change still holds its destination in the stored payload;
 * it is never shown - the approver's full-number view comes from the refund row (describeRefund), whatever `reveal` says. */
export function redactRefundPayload(payload: unknown, _opts?: { reveal?: boolean }): unknown {
  return currentRefundPayload(payload);
}

export function maskAccountReference(destination: Pick<RefundDestination, "iban" | "accountNumber">): string {
  const value = destination.iban ?? destination.accountNumber ?? "";
  if (value.length <= 4) return value ? "••••" : "";
  return `••••${value.slice(-4)}`;
}

type AddressInput = z.infer<typeof refundAddressSchema>;
type BankAccountInput = z.infer<typeof refundBankAccountSchema>;

function cleanAddress(a: AddressInput): RefundDestination["address"] {
  return { street: a.street, city: a.city, state: a.state ?? null, postcode: a.postcode ?? null, country: a.country };
}

/** The investor's own account on file, exactly as it is now — holder, bank and address. Assumes the
 * account passed the readiness check (investors/bank/account.ts's evaluateAccountReadiness). */
export function destinationFromInvestorAccount(account: BankAccountRow & { id: string }, payerName: string | null): RefundDestination {
  const shape = shapeFromAccount(account);
  const bank = shape.bankDetails;
  return {
    source: "investor_account",
    entityType: account.type === "company" ? "company" : "individual",
    accountHolderName: account.legalName,
    firstName: shape.firstName,
    lastName: shape.lastName,
    bankName: bank.bankName!,
    bankCountry: bank.country!,
    iban: bank.iban ?? null,
    accountNumber: bank.accountNumber ?? null,
    swiftBic: bank.swiftBic!,
    routingNumber: bank.localClearingCode ?? null,
    address: {
      street: shape.address.street!,
      city: shape.address.city!,
      state: shape.address.state,
      postcode: shape.address.postcode,
      country: shape.address.country!,
    },
    accountId: account.id,
    detailsChangedAt: account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null,
    payerName,
    payerNameMatchesAccountHolder: compareWithPayer(account.legalName, payerName),
  };
}

export function destinationFromAdminInput(bank: BankAccountInput, address: AddressInput, payerName: string | null): RefundDestination {
  const individual = bank.entityType === "individual";
  const holder = individual ? `${bank.firstName} ${bank.lastName}` : bank.accountHolderName!;
  return {
    source: "admin_supplied",
    entityType: bank.entityType,
    accountHolderName: holder,
    firstName: individual ? bank.firstName! : null,
    lastName: individual ? bank.lastName! : null,
    bankName: bank.bankName,
    bankCountry: bank.bankCountry,
    iban: bank.iban ?? null,
    accountNumber: bank.accountNumber ?? null,
    swiftBic: bank.swiftBic,
    routingNumber: bank.routingNumber ?? null,
    address: cleanAddress(address),
    accountId: null,
    detailsChangedAt: null,
    payerName,
    payerNameMatchesAccountHolder: compareWithPayer(holder, payerName),
  };
}

export function toBeneficiary(d: RefundDestination): TransferBeneficiary {
  return {
    entityType: d.entityType,
    accountHolderName: d.accountHolderName,
    firstName: d.firstName ?? null,
    lastName: d.lastName ?? null,
    bankName: d.bankName,
    bankCountry: d.bankCountry,
    iban: d.iban,
    accountNumber: d.accountNumber,
    swiftBic: d.swiftBic,
    routingNumber: d.routingNumber,
    address: d.address,
  };
}

/** The read shape for an admin: the account reference masked to its last four characters. `reveal` (the
 * single refund detail, for a viewer who can decide the request or raised it) also carries the whole
 * account number, IBAN and clearing code, but only of an account an admin typed in; otherwise
 * `fullAccount` is null. */
export function destinationForRead(d: RefundDestination, opts?: { reveal?: boolean }) {
  return {
    fullAccount: opts?.reveal && d.source === "admin_supplied" ? { iban: d.iban, accountNumber: d.accountNumber, routingNumber: d.routingNumber } : null,
    source: d.source,
    entityType: d.entityType,
    accountHolderName: d.accountHolderName,
    bankName: d.bankName,
    bankCountry: d.bankCountry,
    accountReference: maskAccountReference(d),
    swiftBic: d.swiftBic,
    address: d.address,
    payerName: d.payerName,
    payerNameMatchesAccountHolder: d.payerNameMatchesAccountHolder,
  };
}

export function asDestination(json: Prisma.JsonValue): RefundDestination {
  return json as unknown as RefundDestination;
}
