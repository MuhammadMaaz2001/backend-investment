/**
 * The one spelling of an email address the system stores and looks up: trimmed and lower-cased. An address is a login,
 * and "Alice@x.com" and "alice@x.com" are the same mailbox, so they must be the same account (and the database refuses
 * two that differ only in case: unique index on lower(email)). Applied by the request schemas and again by the services
 * that look an account up, so a caller that skips validation still cannot create or reach a second spelling.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
