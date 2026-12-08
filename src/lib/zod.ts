import { z } from "zod";

/**
 * Wraps a string-based zod schema (z.string(), z.enum(), z.string().uuid(), a regex string,
 * etc.) so an empty string "" is treated identically to an omitted/undefined field, before
 * the schema's own validation (min/max/regex/format/enum) runs.
 *
 * z.optional() alone only treats `undefined` as "not provided" — a browser form that
 * serializes an untouched optional field as "" (not omitting the key, e.g. a plain <input>
 * or a controlled form state initialized to "") still hits the underlying validation and
 * fails spuriously. Use this for every OPTIONAL string-ish field across the request
 * schemas. Required fields should stay strict — z.string() alone, no wrapper — so an empty
 * string still correctly fails validation there.
 */
export function optionalString<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((value) => (value === "" ? undefined : value), schema.optional());
}

/**
 * A request field that is deliberately not accepted: any value sent is refused with `message` (the field
 * can't be chosen, or is entered another way). Declared as a deprecated string, not `z.never()`, so the
 * generated OpenAPI document and client types show a real, precise field the client can see is refused,
 * rather than an untyped `any`. Whatever type the client sends, the answer is the same plain message.
 */
export function refusedField(message: string) {
  return z
    .custom<string | undefined>((value) => value === undefined, { error: message })
    .meta({ override: { type: "string", deprecated: true, description: `Refused — send nothing here. ${message}` } })
    .optional();
}

/**
 * An email address as the system stores it: trimmed and lower-cased before it is validated (lib/email.ts). Use this for
 * every request field that names an account, so "Alice@X.com " and "alice@x.com" are one account everywhere.
 */
export const emailAddress = z.string().trim().toLowerCase().email();
