import { normalizeEmail } from "./email";

/**
 * EMAIL_ALLOWED_RECIPIENTS (config/env.ts): an optional comma list of whole addresses (`qa@example.com`) and/or domains
 * (`@example.com`), for a server that must email only some people: the mailer then sends only to a listed address or an
 * address at a listed domain, and every other email is skipped, never failed (lib/mailer.ts; a notification row is marked `skipped`,
 * lib/emailDelivery.ts). Unset: every recipient (staging runs so). Reserved test domains are never emailed either way.
 * A domain matches that domain exactly, not its subdomains. Case and surrounding spaces never matter.
 */
export interface EmailAllowlist {
  addresses: ReadonlySet<string>;
  domains: ReadonlySet<string>;
}

const ADDRESS = /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/;
const DOMAIN = /^@[^@\s,]+\.[^@\s,]+$/;

/** Null when unset or empty (no restriction). A set value with an entry that is neither an address nor `@domain` stops the app; the message names its position, never the value. */
export function parseEmailAllowlist(raw: string | undefined): EmailAllowlist | null {
  if (!(raw ?? "").trim()) return null;
  const entries = (raw as string).split(",").map((e) => normalizeEmail(e));
  const addresses = new Set<string>();
  const domains = new Set<string>();
  entries.forEach((entry, i) => {
    if (entry === "") return;
    if (DOMAIN.test(entry)) domains.add(entry.slice(1));
    else if (ADDRESS.test(entry)) addresses.add(entry);
    else throw new Error(`EMAIL_ALLOWED_RECIPIENTS entry ${i + 1} is neither an email address nor an @domain.`);
  });
  if (addresses.size === 0 && domains.size === 0) throw new Error("EMAIL_ALLOWED_RECIPIENTS is set but lists no address or @domain; unset it to send to everyone.");
  return { addresses, domains };
}

/** Whether an email to `address` may be sent. Always true with no allowlist. */
export function isRecipientAllowed(address: string, allowlist: EmailAllowlist | null): boolean {
  if (!allowlist) return true;
  const to = normalizeEmail(address);
  if (allowlist.addresses.has(to)) return true;
  const at = to.lastIndexOf("@");
  return at > 0 && allowlist.domains.has(to.slice(at + 1));
}
