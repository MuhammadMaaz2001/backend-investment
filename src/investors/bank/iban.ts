// An IBAN and an account number are plain inputs: the company holds them to no format, length, check-digit
// or country rule of its own (Airwallex still judges them, and its answer is only recorded). The one
// thing done to them is storing them the same way however they were typed, so "the same details typed
// differently" is recognised as unchanged.

/** Trimmed, upper-cased and without any spaces: how an IBAN or account number is stored. */
export function compactBankReference(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}
