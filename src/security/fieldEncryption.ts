import { Prisma } from "../generated/prisma/client";
import { decryptJson, decryptString, encryptJson, encryptString, isCiphertext } from "./crypto";

/**
 * Which columns are encrypted at rest, and the Prisma extension that makes it invisible to the rest of the code.
 *
 * Each field below is one column: the app-facing field (`taxId`) maps to the `*_enc` column, which holds only ciphertext (a CHECK
 * refuses anything else). The extension:
 *   - on write, encrypts the field (nested relation writes included);
 *   - on read, returns the decrypted value;
 *   - refuses a `where` on an encrypted field (ciphertext differs every time; use a blind index, security/crypto.ts).
 * Raw SQL ($queryRaw) is outside this and sees ciphertext.
 */
type Kind = "string" | "json";
interface FieldSpec {
  kind: Kind;
  /** The column cannot be NULL. */
  required?: boolean;
}

export const ENCRYPTED_FIELDS: Record<string, Record<string, FieldSpec>> = {
  User: { twoFactorSecret: { kind: "string" }, twoFactorPendingSecret: { kind: "string" } },
  InvestorProfile: { identityDocumentNumber: { kind: "string" }, taxId: { kind: "string" } },
  KycProfile: { taxId: { kind: "string" } },
  CompanyKyc: { taxId: { kind: "string" }, bankDetails: { kind: "json" } },
  InvestingAccount: { bankDetails: { kind: "json", required: true } },
  InvestingAccountPendingChange: { proposed: { kind: "json", required: true } },
  AgentBankAccount: { bankDetails: { kind: "json", required: true } },
  AgentBankPendingChange: { proposed: { kind: "json", required: true } },
  PaymentTransaction: { destination: { kind: "json" } },
  Refund: { destination: { kind: "json", required: true } },
  Investment: { agreementPartySnapshot: { kind: "json" } },
};

export const contextFor = (model: string, field: string) => `${model}.${field}`;

function isNullish(value: unknown): boolean {
  return value === null || value === Prisma.DbNull || value === Prisma.JsonNull;
}

/** What the app sees for one field of a row read from the database. */
export function readField(model: string, field: string, spec: FieldSpec, enc: unknown): unknown {
  if (enc === null || enc === undefined) return null;
  const context = contextFor(model, field);
  if (!isCiphertext(enc)) throw new Error(`${context} is not stored as ciphertext.`);
  return spec.kind === "string" ? decryptString(enc, context) : decryptJson(enc, context);
}

type RuntimeDataModel = { models: Record<string, { dbName?: string | null; fields: { name: string; kind: string; type: string; dbName?: string | null }[] }> };
let runtimeModel: RuntimeDataModel | null = null;

function dataModelFields(model: string): { name: string; kind: string; type: string }[] {
  if (!runtimeModel) throw new Error("Field encryption could not read the Prisma data model.");
  return runtimeModel.models[model]?.fields ?? [];
}

function writeField(model: string, field: string, spec: FieldSpec, value: unknown, out: Record<string, unknown>): void {
  let v = value;
  if (spec.kind === "string" && v && typeof v === "object" && !Array.isArray(v) && "set" in (v as object)) v = (v as { set: unknown }).set;
  if (v === undefined) {
    delete out[field];
    return;
  }
  if (isNullish(v)) {
    if (spec.required) throw new Error(`${model}.${field} cannot be null.`);
    out[field] = spec.kind === "string" ? null : Prisma.DbNull;
  } else {
    out[field] = spec.kind === "string" ? encryptString(String(v), contextFor(model, field)) : encryptJson(v, contextFor(model, field));
  }
}

/** Encrypts the fields of one `data` object and walks nested relation writes. Returns a new object. */
export function encryptData(model: string, data: unknown): unknown {
  if (Array.isArray(data)) return data.map((d) => encryptData(model, d));
  if (!data || typeof data !== "object") return data;
  const out: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  const specs = ENCRYPTED_FIELDS[model] ?? {};
  for (const [field, spec] of Object.entries(specs)) {
    if (field in out) writeField(model, field, spec, out[field], out);
  }
  for (const f of dataModelFields(model)) {
    if (f.kind !== "object" || !(f.name in out)) continue;
    const rel = out[f.name] as Record<string, unknown> | null;
    if (!rel || typeof rel !== "object") continue;
    const next: Record<string, unknown> = { ...rel };
    for (const op of ["create", "connectOrCreate", "update", "updateMany", "upsert", "createMany"] as const) {
      if (!(op in next)) continue;
      next[op] = nestedOperation(f.type, op, next[op]);
    }
    out[f.name] = next;
  }
  return out;
}

function nestedOperation(target: string, op: string, value: unknown): unknown {
  const each = (v: unknown, fn: (x: Record<string, unknown>) => Record<string, unknown>) => (Array.isArray(v) ? v.map((x) => fn(x as Record<string, unknown>)) : fn(v as Record<string, unknown>));
  switch (op) {
    case "create":
      return each(value, (x) => encryptData(target, x) as Record<string, unknown>);
    case "createMany":
      return { ...(value as object), data: encryptData(target, (value as { data: unknown }).data) };
    case "connectOrCreate":
      return each(value, (x) => ({ ...x, create: encryptData(target, x.create) }));
    case "update":
    case "updateMany":
      // Either the data itself, or { where, data } (to-many), or { data } (to-one).
      return each(value, (x) => ("data" in x ? { ...x, data: encryptData(target, x.data) } : (encryptData(target, x) as Record<string, unknown>)));
    case "upsert":
      return each(value, (x) => ({ ...x, create: encryptData(target, x.create), update: encryptData(target, x.update) }));
    default:
      return value;
  }
}

/** A pure "is it empty / not empty" test reads no value, so it is fine on an encrypted column. */
function isNullTest(value: unknown): boolean {
  if (isNullish(value)) return true;
  if (!value || typeof value !== "object") return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === "equals" || keys[0] === "not") && isNullish((value as Record<string, unknown>)[keys[0]]);
}

/** Throws if a filter names an encrypted field (top level, AND/OR/NOT, or through a relation), except a plain null / not-null test. */
export function assertNoEncryptedFilter(model: string, where: unknown, depth = 0): void {
  if (!where || typeof where !== "object" || depth > 6) return;
  const w = where as Record<string, unknown>;
  const specs = ENCRYPTED_FIELDS[model] ?? {};
  for (const key of Object.keys(w)) {
    if (key === "AND" || key === "OR" || key === "NOT") {
      for (const part of Array.isArray(w[key]) ? (w[key] as unknown[]) : [w[key]]) assertNoEncryptedFilter(model, part, depth + 1);
      continue;
    }
    if (!(key in specs)) continue;
    if (isNullTest(w[key])) continue;
    throw new Error(`${model}.${key} is encrypted at rest and cannot be filtered on; use a blind index.`);
  }
  for (const f of dataModelFields(model)) {
    if (f.kind === "object" && w[f.name] && typeof w[f.name] === "object") {
      const rel = w[f.name] as Record<string, unknown>;
      for (const nested of [rel, rel.is, rel.isNot, rel.some, rel.every, rel.none]) assertNoEncryptedFilter(f.type, nested, depth + 1);
    }
  }
}

const WRITE_DATA_OPS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn"]);
const ROW_OPS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "create", "createManyAndReturn", "update", "updateManyAndReturn", "upsert", "delete"]);

/** Turns the stored columns of a row (and of every related row in it) into what the app sees: plaintext. Mutates and returns. */
function readRows(model: string, result: unknown): unknown {
  if (Array.isArray(result)) {
    for (const row of result) readRows(model, row);
    return result;
  }
  if (!result || typeof result !== "object") return result;
  const row = result as Record<string, unknown>;
  const specs = ENCRYPTED_FIELDS[model] ?? {};
  for (const [field, spec] of Object.entries(specs)) {
    if (field in row) row[field] = readField(model, field, spec, row[field]);
  }
  for (const f of dataModelFields(model)) {
    if (f.kind === "object" && f.name in row) readRows(f.type, row[f.name]);
  }
  return row;
}

/** Each encrypted field with the table and `*_enc` column raw SQL sees its ciphertext in (read-only checks: scripts/lib/verifyDecrypt.ts). Needs lib/prisma loaded. */
export function encryptedColumns(): { model: string; field: string; spec: FieldSpec; table: string; column: string }[] {
  if (!runtimeModel) throw new Error("Field encryption could not read the Prisma data model.");
  return Object.entries(ENCRYPTED_FIELDS).flatMap(([model, fields]) =>
    Object.entries(fields).map(([field, spec]) => {
      const m = runtimeModel!.models[model];
      const f = m?.fields.find((x) => x.name === field);
      if (!m || !f) throw new Error(`${model}.${field} is not in the Prisma data model.`);
      return { model, field, spec, table: m.dbName ?? model, column: f.dbName ?? field };
    }),
  );
}

/** The extension object for `prisma.$extends(...)`. */
export function fieldEncryptionExtension(runtimeDataModel: unknown) {
  runtimeModel = runtimeDataModel as RuntimeDataModel;
  if (!runtimeModel?.models) throw new Error("Field encryption could not read the Prisma data model.");

  return Prisma.defineExtension({
    name: "field-encryption",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }: { model: string; operation: string; args: Record<string, unknown>; query: (a: unknown) => Promise<unknown> }) {
          let a = (args ?? {}) as Record<string, unknown>;
          if (a.where) assertNoEncryptedFilter(model, a.where);
          if (WRITE_DATA_OPS.has(operation) && a.data !== undefined) a = { ...a, data: encryptData(model, a.data) };
          if (operation === "upsert") a = { ...a, create: encryptData(model, a.create), update: encryptData(model, a.update) };
          if (!ROW_OPS.has(operation)) return query(a);
          return readRows(model, await query(a));
        },
      },
    },
  });
}
