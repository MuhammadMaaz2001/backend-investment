import { Prisma } from "../generated/prisma/client";
import { env } from "../config/env";
import { AirwallexError } from "./airwallexError";
import { buildBeneficiary, fieldLabel, type BeneficiaryFieldError, type TransferBeneficiary } from "./airwallexBeneficiary";
import type { SchemaField } from "../investors/bank/types";
import { BRAND } from "../config/brand";

/**
 * The Airwallex API client — outbound payments only (the inbound side is a webhook and never
 * calls Airwallex). Everything here was confirmed live against the Airwallex sandbox before it
 * was written:
 *
 *  - Sign-in: POST /api/v1/authentication/login with x-client-id / x-api-key returns a bearer token
 *    and its expiry.
 *  - POST /api/v1/transfers/create with `request_id` is the idempotency key. A second create with
 *    the same request_id is refused with HTTP 400, code `duplicate_request_id`, and `details.id` names
 *    the transfer the first one created — so re-sending can never send twice.
 *  - The response carries the fee Airwallex charged (`fee_amount`, `fee_currency`) and, with
 *    `fee_paid_by: PAYER`, `amount_beneficiary_receives` equals the amount asked for while
 *    `amount_payer_pays` is that amount plus the fee: the recipient is never charged.
 *  - GET /api/v1/transfers?request_id=... finds a transfer by the key it was created with.
 *  - A transfer to a bank in the UK (or most countries) needs a structured beneficiary address:
 *    street, city, postcode and country, and an IBAN (or account number) with the SWIFT/BIC.
 *
 * Errors carry `definitive`: true means Airwallex refused the request and nothing was created (so
 * the same request may be corrected and re-sent); false means the outcome is unknown (timeout,
 * network, 5xx, 429) — the caller must look the transfer up by its request_id before doing
 * anything else. Credentials and tokens are never logged or put in an error message.
 */

export type { TransferBeneficiary } from "./airwallexBeneficiary";

export interface CreateTransferInput {
  requestId: string;
  amount: Prisma.Decimal;
  currency: string;
  /** What the recipient's bank statement shows. */
  reference: string;
  beneficiary: TransferBeneficiary;
}

export interface AirwallexTransfer {
  id: string;
  requestId: string | null;
  /** Airwallex's own status word, e.g. SCHEDULED, PROCESSING, PAID, FAILED. */
  status: string;
  /** The fee Airwallex charged the company for this transfer; null if the response did not say. */
  feeAmount: Prisma.Decimal | null;
  feeCurrency: string | null;
  /** The amount the transfer was created for (what the recipient is to receive); null if the response did not say. */
  amount: Prisma.Decimal | null;
  currency: string | null;
}

/** A deposit as Airwallex lists it (GET /api/v1/deposits) - only what the daily comparison reads. */
export interface AirwallexDeposit {
  id: string;
  /** Airwallex's own word: PENDING, SETTLED, REJECTED or REVERSED. */
  status: string;
  amount: Prisma.Decimal;
  currency: string;
  createdAt: Date | null;
}

export { AirwallexError };

const REQUEST_TIMEOUT_MS = 20_000;

/** A refusal from Airwallex, in plain words for the admin who sees the failed refund. */
function describeRefusal(body: { code?: string; message?: string; details?: { errors?: { source?: string }[] } } | null): string {
  const fields = (body?.details?.errors ?? []).map((e) => (e.source ? fieldLabel(e.source) : null)).filter((f): f is string => Boolean(f));
  if (body?.code === "validation_failed" && fields.length > 0) {
    return `Airwallex would not accept the destination details. Missing or invalid: ${[...new Set(fields)].join(", ")}.`;
  }
  const detail = body?.message?.trim();
  return detail ? `Airwallex did not accept the transfer: ${detail}` : "Airwallex did not accept the transfer.";
}

let cachedToken: { token: string; expiresAt: number } | null = null;

/** Test hook — the token cache is module state. */
export function __resetAirwallexTokenForTests(): void {
  cachedToken = null;
}

function requireConfig(): { baseUrl: string; clientId: string; apiKey: string } {
  const { AIRWALLEX_BASE_URL: baseUrl, AIRWALLEX_CLIENT_ID: clientId, AIRWALLEX_API_KEY: apiKey } = env;
  if (!baseUrl || !clientId || !apiKey) {
    throw new AirwallexError(`${BRAND.name} is not connected to Airwallex on this server, so the transfer could not be sent.`, { definitive: true });
  }
  return { baseUrl, clientId, apiKey };
}

async function rawFetch(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    // No response at all: the request may or may not have reached Airwallex.
    throw new AirwallexError("Airwallex did not answer in time, so it is not known whether the transfer was sent.", { definitive: false });
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedToken && cachedToken.expiresAt - Date.now() > 60_000) return cachedToken.token;
  const { baseUrl, clientId, apiKey } = requireConfig();
  const res = await rawFetch(`${baseUrl}/api/v1/authentication/login`, {
    method: "POST",
    headers: { "x-client-id": clientId, "x-api-key": apiKey },
  });
  const body = res.body as { token?: string; expires_at?: string } | null;
  if (res.status >= 300 || !body?.token) {
    // The reply is an authentication response — never included in the message.
    throw new AirwallexError(`${BRAND.name} could not sign in to Airwallex, so the transfer was not sent.`, {
      definitive: res.status < 500 && res.status !== 429,
      httpStatus: res.status,
    });
  }
  const expiresAt = body.expires_at ? Date.parse(body.expires_at) : Date.now() + 25 * 60 * 1000;
  cachedToken = { token: body.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 25 * 60 * 1000 };
  return cachedToken.token;
}

async function authorised(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const { baseUrl } = requireConfig();
  const call = async (token: string) =>
    rawFetch(`${baseUrl}${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  let res = await call(await getToken());
  if (res.status === 401) res = await call(await getToken(true));
  return res;
}

function toTransfer(raw: Record<string, unknown>): AirwallexTransfer {
  const fee = raw.fee_amount;
  return {
    id: String(raw.id),
    requestId: raw.request_id != null ? String(raw.request_id) : null,
    status: String(raw.status ?? "UNKNOWN"),
    feeAmount: fee !== null && fee !== undefined ? new Prisma.Decimal(String(fee)) : null,
    feeCurrency: raw.fee_currency != null ? String(raw.fee_currency) : null,
    amount: raw.transfer_amount != null ? new Prisma.Decimal(String(raw.transfer_amount)) : raw.amount_beneficiary_receives != null ? new Prisma.Decimal(String(raw.amount_beneficiary_receives)) : null,
    currency: raw.transfer_currency != null ? String(raw.transfer_currency) : null,
  };
}

/**
 * Creates an outgoing transfer. The recipient gets exactly `amount`; the fee is charged to
 * the company's own Airwallex balance (fee_paid_by PAYER) and any charge a correspondent bank would
 * take on the way is the company's too (swift_charge_option PAYER), so nothing is deducted from what
 * the investor is owed.
 */
export async function createTransfer(input: CreateTransferInput): Promise<AirwallexTransfer> {
  const res = await authorised("/api/v1/transfers/create", {
    method: "POST",
    body: JSON.stringify({
      request_id: input.requestId,
      source_currency: input.currency,
      transfer_currency: input.currency,
      transfer_amount: input.amount.toFixed(2),
      transfer_method: "SWIFT",
      reason: "other",
      reference: input.reference,
      fee_paid_by: "PAYER",
      swift_charge_option: "PAYER",
      beneficiary: buildBeneficiary(input.beneficiary),
    }),
  });

  if (res.status >= 200 && res.status < 300 && res.body && typeof res.body === "object" && "id" in res.body) {
    return toTransfer(res.body as Record<string, unknown>);
  }

  const body = (res.body ?? null) as { code?: string; message?: string; details?: { id?: string; errors?: { source?: string }[] } } | null;
  if (res.status === 400 && body?.code === "duplicate_request_id") {
    throw new AirwallexError("This transfer was already created.", {
      definitive: false,
      httpStatus: 400,
      code: "duplicate_request_id",
      existingTransferId: body.details?.id ?? null,
    });
  }
  const ambiguous = res.status >= 500 || res.status === 429 || res.status === 408;
  throw new AirwallexError(
    ambiguous ? "Airwallex had a problem handling the transfer, so it is not known whether it was sent." : describeRefusal(body),
    { definitive: !ambiguous, httpStatus: res.status, code: body?.code ?? null },
  );
}

/** The transfer created with this request_id, or null if none was. */
export async function findTransferByRequestId(requestId: string): Promise<AirwallexTransfer | null> {
  const res = await authorised(`/api/v1/transfers?request_id=${encodeURIComponent(requestId)}`, { method: "GET" });
  if (res.status !== 200) {
    throw new AirwallexError("Airwallex could not be asked whether the transfer exists.", { definitive: false, httpStatus: res.status });
  }
  const items = ((res.body as { items?: Record<string, unknown>[] } | null)?.items ?? []).filter((i) => i.request_id === requestId);
  return items.length > 0 ? toTransfer(items[0]) : null;
}

export async function getTransfer(transferId: string): Promise<AirwallexTransfer> {
  const res = await authorised(`/api/v1/transfers/${encodeURIComponent(transferId)}`, { method: "GET" });
  if (res.status !== 200 || !res.body || typeof res.body !== "object") {
    throw new AirwallexError("Airwallex could not be asked about the transfer.", { definitive: false, httpStatus: res.status });
  }
  return toTransfer(res.body as Record<string, unknown>);
}

function toDeposit(raw: Record<string, unknown>): AirwallexDeposit | null {
  if (raw.id == null || raw.amount == null) return null;
  // Airwallex writes times as "2026-09-26T10:46:46+0000" (no colon in the offset, confirmed live), which
  // not every JavaScript engine reads; give the offset its colon first.
  const createdAt = typeof raw.created_at === "string" ? new Date(raw.created_at.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) : null;
  return {
    id: String(raw.id),
    status: String(raw.status ?? "UNKNOWN"),
    amount: new Prisma.Decimal(String(raw.amount)),
    currency: String(raw.currency ?? ""),
    createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null,
  };
}

/** One deposit by its Airwallex id, or null when Airwallex has none (404). Read only. */
export async function getDeposit(depositId: string): Promise<AirwallexDeposit | null> {
  const res = await authorised(`/api/v1/deposits/${encodeURIComponent(depositId)}`, { method: "GET" });
  if (res.status === 404) return null;
  const deposit = res.status === 200 && res.body && typeof res.body === "object" ? toDeposit(res.body as Record<string, unknown>) : null;
  if (!deposit) throw new AirwallexError("Airwallex could not be asked about the deposit.", { definitive: false, httpStatus: res.status });
  return deposit;
}

const DEPOSIT_PAGE_SIZE = 100;
const DEPOSIT_MAX_PAGES = 500;

/**
 * Every deposit Airwallex created between `from` and `to` (both inclusive), all pages. Read only; used
 * by the daily comparison (payments/reverseReconciliation.ts). GET /api/v1/deposits pages by
 * `page_num` (from 0) with at most 100 per page and `has_more`; with no dates it silently returns only
 * the last 30 days, so both are always sent. Throws AirwallexError when any page could not be read - a
 * partial list would make deposits look missing.
 */
export async function listDeposits(from: Date, to: Date): Promise<AirwallexDeposit[]> {
  // Airwallex refuses a range longer than 31 days (confirmed live: 400 time_range_exceed), so a longer
  // one is read in slices of 30 days.
  const SLICE_MS = 30 * 24 * 60 * 60 * 1000;
  if (to.getTime() - from.getTime() > SLICE_MS) {
    const seen = new Map<string, AirwallexDeposit>();
    for (let start = from.getTime(); start < to.getTime(); start += SLICE_MS) {
      for (const d of await listDeposits(new Date(start), new Date(Math.min(start + SLICE_MS, to.getTime())))) seen.set(d.id, d);
    }
    return [...seen.values()];
  }
  const all: AirwallexDeposit[] = [];
  for (let page = 0; page < DEPOSIT_MAX_PAGES; page += 1) {
    const query = `from_created_at=${encodeURIComponent(from.toISOString())}&to_created_at=${encodeURIComponent(to.toISOString())}&page_num=${page}&page_size=${DEPOSIT_PAGE_SIZE}`;
    const res = await authorised(`/api/v1/deposits?${query}`, { method: "GET" });
    const body = res.body as { items?: Record<string, unknown>[]; has_more?: boolean } | null;
    if (res.status !== 200 || !Array.isArray(body?.items)) {
      throw new AirwallexError("Airwallex could not be asked for its list of deposits.", { definitive: false, httpStatus: res.status });
    }
    for (const raw of body.items) {
      const deposit = toDeposit(raw);
      if (deposit) all.push(deposit);
    }
    if (!body.has_more) return all;
  }
  throw new AirwallexError("Airwallex's list of deposits was longer than could be read.", { definitive: false });
}

// ==========================================================
// Beneficiary schema and validation (confirmed live against the sandbox). Used on the investor's
// bank-details form and when details are saved — no money moves.
//
//  - POST /api/v1/beneficiary_api_schemas/generate answers with the fields Airwallex needs for a
//    bank country, currency, entity type and transfer method. A country Airwallex has no schema for
//    is refused with HTTP 400 `SCHEMA_DEFINITION_NOT_FOUND`.
//  - POST /api/v1/beneficiaries/validate checks a whole beneficiary: required fields, each field's
//    format, the IBAN's check digits and country, a SWIFT/BIC's country. 200 means acceptable; 400
//    `validation_failed` names each bad field and a code (see describeFieldError).
// ==========================================================

// The only Airwallex fields the company models. Everything else in a schema (the fixed country,
// currency and method lists, optional date of birth and email) is not asked of the investor.
const MODELLED_SCHEMA_KEYS = new Set(["first_name", "last_name", "company_name", "swift_code", "iban", "account_number", "account_name", "postcode", "street_address", "city", "state"]);

/** The fields Airwallex needs for USD over SWIFT to a bank in `country`, or null when Airwallex has
 * no schema for that country (it cannot send there). Throws AirwallexError when it could not be asked. */
export async function generateBeneficiarySchema(country: string, entityType: "PERSONAL" | "COMPANY"): Promise<SchemaField[] | null> {
  const res = await authorised("/api/v1/beneficiary_api_schemas/generate", {
    method: "POST",
    body: JSON.stringify({ bank_country_code: country, account_currency: "USD", entity_type: entityType, transfer_method: "SWIFT" }),
  });
  const body = res.body as { code?: string; fields?: { key?: string; required?: boolean; rule?: { pattern?: string } }[] } | null;
  if (res.status === 400 && body?.code === "SCHEMA_DEFINITION_NOT_FOUND") return null;
  if (res.status !== 200 || !Array.isArray(body?.fields)) {
    throw new AirwallexError("Airwallex could not be asked which bank details a country needs.", { definitive: false, httpStatus: res.status });
  }
  return body.fields
    .filter((f): f is { key: string; required?: boolean; rule?: { pattern?: string } } => typeof f.key === "string" && MODELLED_SCHEMA_KEYS.has(f.key))
    .map((f) => ({ key: f.key, required: f.required === true, pattern: f.rule?.pattern ?? null }));
}

export type BeneficiaryValidation = { ok: true } | { ok: false; errors: BeneficiaryFieldError[] };

/** Asks Airwallex whether it would accept this beneficiary for USD over SWIFT. A refusal is a
 * returned value (nothing is wrong with the call itself); anything else — no answer, an outage, a
 * sign-in problem — throws AirwallexError, which a caller treats as "could not be checked". */
export async function validateBeneficiary(beneficiary: TransferBeneficiary): Promise<BeneficiaryValidation> {
  const res = await authorised("/api/v1/beneficiaries/validate", {
    method: "POST",
    body: JSON.stringify({ beneficiary: buildBeneficiary(beneficiary), transfer_methods: ["SWIFT"] }),
  });
  if (res.status >= 200 && res.status < 300) return { ok: true };
  const body = res.body as { code?: string; details?: { errors?: { source?: string; code?: string }[] } } | null;
  if (res.status === 400 && body?.code === "validation_failed") {
    const errors = (body.details?.errors ?? []).filter((e): e is { source: string; code?: string } => typeof e.source === "string").map((e) => ({ source: e.source, code: e.code ?? null }));
    return { ok: false, errors };
  }
  throw new AirwallexError("Airwallex could not be asked to check the bank details.", { definitive: false, httpStatus: res.status });
}
