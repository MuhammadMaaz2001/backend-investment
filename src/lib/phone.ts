/** A phone number as registration accepts it: an optional +, then 8 to 15 digits, the first not 0 (auth/schema.ts). */
export const PHONE_NUMBER_PATTERN = /^\+?[1-9]\d{7,14}$/;

/** A phone number as a person types it, without the spaces, brackets, dashes and dots they write it with. */
export function stripPhoneFormatting(value: string): string {
  return value.replace(/[\s().-]/g, "");
}

/** The number in its stored form when it is a valid one, else null. */
export function normalizePhoneNumber(value: string): string | null {
  const stripped = stripPhoneFormatting(value.trim());
  return PHONE_NUMBER_PATTERN.test(stripped) ? stripped : null;
}
