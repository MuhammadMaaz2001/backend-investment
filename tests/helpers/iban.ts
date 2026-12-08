/**
 * ISO 13616 mod-97, as Airwallex applies it. The company holds an IBAN to no such rule of its own (investors/bank/iban.ts),
 * so this lives with the tests: the fake Airwallex uses it to refuse a bad IBAN the way the real one does, and a test
 * can ask whether a seeded IBAN is a real-looking one.
 */
export function ibanChecksumValid(compact: string): boolean {
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const digits = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}
