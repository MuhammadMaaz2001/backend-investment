import { normalizeEmail } from "./email";

/**
 * Reserved domains that can never receive email (RFC 2606 / RFC 6761): the top-level domains .test, .local, .localhost, .invalid and
 * .example, and example.com, example.net and example.org with their subdomains. Development's and the test suite's accounts live there.
 * An email to one is never handed to the provider, in any environment (lib/mailer.ts); where real email is sent, a notification for one
 * is `skipped` (lib/emailDelivery.ts). Case, surrounding spaces and a trailing dot never matter.
 */
const RESERVED_TLDS = new Set(["test", "local", "localhost", "invalid", "example"]);
const RESERVED_DOMAINS = ["example.com", "example.net", "example.org"];

export function isReservedEmailDomain(address: string): boolean {
  const to = normalizeEmail(address);
  const domain = to.slice(to.lastIndexOf("@") + 1).replace(/\.+$/, "");
  if (!domain) return false;
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  return RESERVED_TLDS.has(tld) || RESERVED_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`));
}
