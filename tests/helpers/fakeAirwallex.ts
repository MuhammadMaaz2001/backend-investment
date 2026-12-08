import { randomUUID } from "node:crypto";
import { Prisma } from "../../src/generated/prisma/client";
import { AirwallexError } from "../../src/lib/airwallexError";
import type { AirwallexDeposit, AirwallexTransfer, BeneficiaryValidation, CreateTransferInput } from "../../src/lib/airwallex";
import { buildBeneficiary, type TransferBeneficiary } from "../../src/lib/airwallexBeneficiary";
import { FALLBACK_BENEFICIARY_SCHEMAS } from "../fixtures/airwallexFallbackSchemas";
import type { EntityKind, SchemaField } from "../../src/investors/bank/types";
import { SANDBOX_SCHEMAS } from "../fixtures/airwallexSchemas";
import { ibanChecksumValid } from "./iban";

/**
 * An in-memory stand-in for the Airwallex transfers API, swapped in for src/lib/airwallex.ts by
 * tests/setup.ts — the suite never reaches Airwallex. It behaves the way the real sandbox was
 * observed to behave (see lib/airwallex.ts): a second create with the same request_id is refused
 * with `duplicate_request_id` naming the first transfer; the fee comes back on the transfer; a
 * transfer can be found by its request_id.
 *
 * Failure switches let a test make the next create(s) fail in each way that matters:
 *   definitive          Airwallex refuses the request; nothing is created.
 *   ambiguous           an error with no answer; nothing is created.
 *   ambiguous_created   the transfer IS created but the answer is lost (the case that could double-send).
 */

interface StoredTransfer extends AirwallexTransfer {
  input: CreateTransferInput;
}

type FailureKind = "definitive" | "ambiguous" | "ambiguous_created";

type ValidateFailure = "unreachable" | "refuse";

const state = {
  schemaCalls: [] as { country: string; entityType: EntityKind }[],
  schemaOverrides: new Map<string, SchemaField[] | null>(),
  schemaFailures: 0,
  validateCalls: [] as TransferBeneficiary[],
  validateFailures: [] as ValidateFailure[],
  transfers: new Map<string, StoredTransfer>(),
  byRequestId: new Map<string, string>(),
  createCalls: [] as CreateTransferInput[],
  feeAmount: "13.27",
  latencyMs: 0,
  failures: [] as FailureKind[],
  hideFromLookup: false,
  deposits: [] as AirwallexDeposit[],
  depositListFailures: 0,
  depositListCalls: [] as { from: Date; to: Date }[],
  transferLookupFailures: 0,
  requestIdLookupFailures: 0,
};

export function resetFakeAirwallex(): void {
  state.transfers.clear();
  state.byRequestId.clear();
  state.createCalls.length = 0;
  state.feeAmount = "13.27";
  state.latencyMs = 0;
  state.failures = [];
  state.hideFromLookup = false;
  state.deposits = [];
  state.depositListFailures = 0;
  state.depositListCalls.length = 0;
  state.transferLookupFailures = 0;
  state.requestIdLookupFailures = 0;
  state.schemaCalls.length = 0;
  state.schemaOverrides.clear();
  state.schemaFailures = 0;
  state.validateCalls.length = 0;
  state.validateFailures = [];
}

export const fakeAirwallex = {
  /** Every create call the app made, in order — including ones that were refused. */
  get createCalls() {
    return state.createCalls;
  },
  /** Transfers that actually exist on the fake Airwallex. */
  get transfers() {
    return [...state.transfers.values()];
  },
  setFee(amount: string) {
    state.feeAmount = amount;
  },
  setLatency(ms: number) {
    state.latencyMs = ms;
  },
  failNext(kind: FailureKind, count = 1) {
    for (let i = 0; i < count; i += 1) state.failures.push(kind);
  },
  /** Makes lookups by request_id find nothing, so a retry has to create and hit the duplicate refusal. */
  hideFromLookup(hide = true) {
    state.hideFromLookup = hide;
  },
  // ---- beneficiary schema + validation (see lib/airwallex.ts)
  get schemaCalls() {
    return state.schemaCalls;
  },
  get validateCalls() {
    return state.validateCalls;
  },
  /** Serves this schema for the country (null = "no schema definition", i.e. Airwallex cannot send there). */
  setSchema(country: string, entityType: EntityKind, fields: SchemaField[] | null) {
    state.schemaOverrides.set(`${country}:${entityType}`, fields);
  },
  /** The next schema call(s) fail as if Airwallex could not be reached. */
  failNextSchema(count = 1) {
    state.schemaFailures += count;
  },
  /** The next validate call(s): "unreachable" = no answer; "refuse" = Airwallex refuses the account. */
  failNextValidate(kind: ValidateFailure, count = 1) {
    for (let i = 0; i < count; i += 1) state.validateFailures.push(kind);
  },
  setStatus(transferId: string, status: string) {
    const t = state.transfers.get(transferId);
    if (t) t.status = status;
  },
  /** Changes the amount Airwallex reports for a transfer (a disagreement with ours). */
  setTransferAmount(transferId: string, amount: string) {
    const t = state.transfers.get(transferId);
    if (t) t.amount = new Prisma.Decimal(amount);
  },
  /** Airwallex "has no record" of this transfer any more (by id or by request_id). */
  forgetTransfer(transferId: string) {
    const t = state.transfers.get(transferId);
    if (t?.requestId) state.byRequestId.delete(t.requestId);
    state.transfers.delete(transferId);
  },
  // ---- the deposits list (GET /api/v1/deposits)
  /** A deposit Airwallex lists. `createdAt` defaults to a few hours ago. */
  addDeposit(d: { id: string; amount: string; currency?: string; status?: string; createdAt?: Date }) {
    state.deposits.push({
      id: d.id,
      status: d.status ?? "SETTLED",
      amount: new Prisma.Decimal(d.amount),
      currency: d.currency ?? "USD",
      createdAt: d.createdAt ?? new Date(Date.now() - 6 * 60 * 60 * 1000),
    });
  },
  setDepositStatus(id: string, status: string) {
    const d = state.deposits.find((x) => x.id === id);
    if (d) d.status = status;
  },
  removeDeposit(id: string) {
    state.deposits = state.deposits.filter((x) => x.id !== id);
  },
  /** Changes when Airwallex says the deposit was created (the list is filtered on it). */
  moveDeposit(id: string, createdAt: Date) {
    const d = state.deposits.find((x) => x.id === id);
    if (d) d.createdAt = createdAt;
  },
  /** The next lookup(s) by request id fail as if Airwallex could not be reached (used when a payment is moved off Airwallex). */
  failNextRequestIdLookup(count = 1) {
    state.requestIdLookupFailures += count;
  },
  /** The next transfer lookup(s) by id fail as if Airwallex could not be reached. */
  failNextTransferLookup(count = 1) {
    state.transferLookupFailures += count;
  },
  get depositListCalls() {
    return state.depositListCalls;
  },
  failNextDepositList(count = 1) {
    state.depositListFailures += count;
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function store(input: CreateTransferInput): StoredTransfer {
  const transfer: StoredTransfer = {
    id: randomUUID(),
    requestId: input.requestId,
    status: "SCHEDULED",
    feeAmount: new Prisma.Decimal(state.feeAmount),
    feeCurrency: "USD",
    amount: input.amount,
    currency: input.currency,
    input,
  };
  state.transfers.set(transfer.id, transfer);
  state.byRequestId.set(input.requestId, transfer.id);
  return transfer;
}

function publicView(t: StoredTransfer): AirwallexTransfer {
  return { id: t.id, requestId: t.requestId, status: t.status, feeAmount: t.feeAmount, feeCurrency: t.feeCurrency, amount: t.amount, currency: t.currency };
}

export async function createTransfer(input: CreateTransferInput): Promise<AirwallexTransfer> {
  state.createCalls.push(input);
  if (state.latencyMs > 0) await sleep(state.latencyMs);

  const existingId = state.byRequestId.get(input.requestId);
  if (existingId) {
    throw new AirwallexError("This transfer was already created.", { definitive: false, httpStatus: 400, code: "duplicate_request_id", existingTransferId: existingId });
  }

  const failure = state.failures.shift();
  if (failure === "definitive") {
    throw new AirwallexError("Airwallex would not accept the destination details. Missing or invalid: IBAN.", { definitive: true, httpStatus: 400, code: "validation_failed" });
  }
  if (failure === "ambiguous") {
    throw new AirwallexError("Airwallex did not answer in time, so it is not known whether the transfer was sent.", { definitive: false });
  }
  const created = store(input);
  if (failure === "ambiguous_created") {
    throw new AirwallexError("Airwallex did not answer in time, so it is not known whether the transfer was sent.", { definitive: false });
  }
  return publicView(created);
}

export async function findTransferByRequestId(requestId: string): Promise<AirwallexTransfer | null> {
  if (state.requestIdLookupFailures > 0) {
    state.requestIdLookupFailures -= 1;
    throw new AirwallexError("Airwallex could not be asked about the transfer.", { definitive: false, httpStatus: 503 });
  }
  if (state.hideFromLookup) return null;
  const id = state.byRequestId.get(requestId);
  return id ? publicView(state.transfers.get(id)!) : null;
}

export async function listDeposits(from: Date, to: Date): Promise<AirwallexDeposit[]> {
  state.depositListCalls.push({ from, to });
  if (state.depositListFailures > 0) {
    state.depositListFailures -= 1;
    throw new AirwallexError("Airwallex could not be asked for its list of deposits.", { definitive: false, httpStatus: 503 });
  }
  return state.deposits.filter((d) => !d.createdAt || (d.createdAt >= from && d.createdAt <= to)).map((d) => ({ ...d }));
}

export async function getDeposit(depositId: string): Promise<AirwallexDeposit | null> {
  const found = state.deposits.find((d) => d.id === depositId);
  return found ? { ...found } : null;
}

export async function getTransfer(transferId: string): Promise<AirwallexTransfer> {
  if (state.transferLookupFailures > 0) {
    state.transferLookupFailures -= 1;
    throw new AirwallexError("Airwallex could not be asked about the transfer.", { definitive: false, httpStatus: 503 });
  }
  const t = state.transfers.get(transferId);
  if (!t) throw new AirwallexError("Airwallex could not be asked about the transfer.", { definitive: false, httpStatus: 404 });
  return publicView(t);
}

// ==========================================================
// Beneficiary schema and validation — modelled on what the sandbox was observed to do (lib/airwallex.ts).
// ==========================================================

// A country with no scripted schema: the shape most of the world has for USD over SWIFT.
const GENERIC_COUNTRY_SCHEMA: SchemaField[] = [
  { key: "first_name", required: true, pattern: "^[\\s\\S]{1,50}$" },
  { key: "last_name", required: true, pattern: "^[\\s\\S]{1,50}$" },
  { key: "swift_code", required: true, pattern: null },
  { key: "account_number", required: true, pattern: "^[0-9A-Za-z]{6,20}$" },
  { key: "postcode", required: true, pattern: "^[A-Za-z0-9 -]{3,10}$" },
  { key: "street_address", required: true, pattern: "(^(?!\\d+$))^[\\s\\S]{5,200}$" },
  { key: "city", required: true, pattern: "^[\\s\\S]{1,50}$" },
];
const UNSUPPORTED_COUNTRIES = new Set(["KP", "IR"]);

function schemaFor(country: string, entityType: EntityKind): SchemaField[] | null {
  const key = `${country}:${entityType}`;
  if (state.schemaOverrides.has(key)) return state.schemaOverrides.get(key) ?? null;
  if (UNSUPPORTED_COUNTRIES.has(country)) return null;
  const scripted = SANDBOX_SCHEMAS[country]?.[entityType] ?? FALLBACK_BENEFICIARY_SCHEMAS[country]?.[entityType];
  if (scripted) return scripted;
  return GENERIC_COUNTRY_SCHEMA.filter((f) => entityType === "PERSONAL" || (f.key !== "first_name" && f.key !== "last_name")).map((f) => ({ ...f }));
}

export async function generateBeneficiarySchema(country: string, entityType: EntityKind): Promise<SchemaField[] | null> {
  state.schemaCalls.push({ country, entityType });
  if (state.schemaFailures > 0) {
    state.schemaFailures -= 1;
    throw new AirwallexError("Airwallex could not be asked which bank details a country needs.", { definitive: false, httpStatus: 503 });
  }
  return schemaFor(country, entityType);
}

type BuiltBeneficiary = ReturnType<typeof buildBeneficiary> & { first_name?: string; last_name?: string; company_name?: string };

function valueAt(b: BuiltBeneficiary, key: string): string | undefined {
  const bank = b.bank_details as Record<string, string>;
  const address = b.address as Record<string, string>;
  const flat: Record<string, string | undefined> = {
    first_name: b.first_name,
    last_name: b.last_name,
    company_name: b.company_name,
    iban: bank.iban,
    account_number: bank.account_number,
    swift_code: bank.swift_code,
    street_address: address.street_address,
    city: address.city,
    state: address.state,
    postcode: address.postcode,
  };
  return flat[key];
}

const SOURCE: Record<string, string> = {
  first_name: "beneficiary.first_name",
  last_name: "beneficiary.last_name",
  company_name: "beneficiary.company_name",
  iban: "beneficiary.bank_details.iban",
  account_number: "beneficiary.bank_details.account_number",
  swift_code: "beneficiary.bank_details.swift_code",
  street_address: "beneficiary.address.street_address",
  city: "beneficiary.address.city",
  state: "beneficiary.address.state",
  postcode: "beneficiary.address.postcode",
};

function anchored(pattern: string): RegExp {
  return new RegExp(pattern.startsWith("^") ? pattern : `^(?:${pattern})$`);
}

export async function validateBeneficiary(beneficiary: TransferBeneficiary): Promise<BeneficiaryValidation> {
  state.validateCalls.push(beneficiary);
  const failure = state.validateFailures.shift();
  if (failure === "unreachable") {
    throw new AirwallexError("Airwallex could not be asked to check the bank details.", { definitive: false, httpStatus: 503 });
  }
  if (failure === "refuse") return { ok: false, errors: [{ source: "beneficiary.bank_details.account_number", code: "001" }] };

  const built = buildBeneficiary(beneficiary) as BuiltBeneficiary;
  const schema = schemaFor(beneficiary.bankCountry, built.entity_type === "COMPANY" ? "COMPANY" : "PERSONAL");
  if (!schema) return { ok: false, errors: [{ source: "beneficiary.bank_details.bank_country_code", code: "001" }] };

  const errors: { source: string; code: string | null }[] = [];
  for (const field of schema) {
    const value = valueAt(built, field.key);
    const source = SOURCE[field.key];
    if (!source) continue;
    if (!value) {
      if (field.required) errors.push({ source, code: "001" });
    } else if (field.pattern && !anchored(field.pattern).test(value)) {
      // The checks Airwallex was seen to make, by the code it answered with.
      if (field.key === "iban") {
        const prefixOk = value.slice(0, 2) === beneficiary.bankCountry;
        errors.push({ source, code: !prefixOk ? "036" : !ibanChecksumValid(value) ? "083" : "002" });
      } else if (field.key === "swift_code") {
        errors.push({ source, code: "032" });
      } else {
        errors.push({ source, code: "002" });
      }
    } else if (field.key === "iban" && !ibanChecksumValid(value)) {
      errors.push({ source, code: "083" });
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}
