import { z } from "zod";

/** The shape of an investor's RFID, kept free of any database import so request schemas can use it. */
export const INVESTOR_RFID_PREFIX = "BX-RFID-";
export const INVESTOR_RFID_PATTERN = /^BX-RFID-\d{6}$/;

/**
 * What an admin typed into an RFID filter, as the stored form — accepts the six digits alone or
 * with the prefix, in any case. Null when it can't be one.
 */
export function normalizeRfidFilter(input: string): string | null {
  const trimmed = input.trim().toUpperCase();
  const digits = trimmed.startsWith(INVESTOR_RFID_PREFIX) ? trimmed.slice(INVESTOR_RFID_PREFIX.length) : trimmed;
  return /^\d{6}$/.test(digits) ? `${INVESTOR_RFID_PREFIX}${digits}` : null;
}

/** An `rfid` query filter: exact match, with or without the `BX-RFID-` prefix. */
export const rfidFilterSchema = z
  .string()
  .trim()
  .max(20)
  .refine((v) => normalizeRfidFilter(v) !== null, "Enter the RFID as BX-RFID-123456, or just the six digits.")
  .meta({ description: "An investor's RFID, exact match, with or without the BX-RFID- prefix (e.g. BX-RFID-004217 or 004217)." });
