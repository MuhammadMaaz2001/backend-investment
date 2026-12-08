import { env } from "../config/env";
import { isRecipientAllowed } from "./emailAllowlist";
import { realEmailAllowed } from "./mailPolicy";
import { isReservedEmailDomain } from "./reservedEmailDomains";

/** The reasons recorded on a notification skipped for its address (after "Not sent: "), by dispatch and the digest. */
export const RECIPIENT_NOT_ALLOWED = "this server only emails the addresses it is set up to allow";
export const RECIPIENT_RESERVED_DOMAIN = "the address is at a reserved test domain that can never receive email";

export interface RecipientSkip {
  /** For the row's lastError, after "Not sent: ". */
  reason: string;
  /** For the log line, which never carries the address. */
  log: string;
}

// The test suite's accounts all live at a reserved domain (tests/factories), and the suite counts as sending real email, so there the
// notification-side skip starts off and the tests that cover it turn it on. Everywhere else it is always on. The mailer's own refusal
// (lib/mailer.ts) has no switch.
let skipReservedDomains = env.NODE_ENV !== "test";

/** For tests only: throws unless NODE_ENV is exactly "test" (read at the call, so no other process can turn the skip off). */
export function setReservedDomainSkipForTests(on: boolean): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The reserved-domain skip can only be changed while testing.");
  skipReservedDomains = on;
}

/**
 * Why a notification email to `address` must not go out, or null to send it. EMAIL_ALLOWED_RECIPIENTS first (lib/emailAllowlist.ts);
 * then a reserved domain, but only where the email would reach the provider: in development (real email off) it still goes to the
 * local outbox, where its one-time codes are read. The mailer refuses both too; this is what records the row as `skipped`.
 */
export function notificationSkipFor(address: string): RecipientSkip | null {
  if (!isRecipientAllowed(address, env.EMAIL_ALLOWED_RECIPIENTS)) {
    return { reason: RECIPIENT_NOT_ALLOWED, log: "the recipient is not on EMAIL_ALLOWED_RECIPIENTS" };
  }
  if (skipReservedDomains && realEmailAllowed(env.EMAIL_SEND_REAL) && isReservedEmailDomain(address)) {
    return { reason: RECIPIENT_RESERVED_DOMAIN, log: "the recipient is at a reserved test domain" };
  }
  return null;
}
