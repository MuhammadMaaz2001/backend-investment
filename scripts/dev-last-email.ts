/**
 * Dev-only: prints the most recent email the app sent to an address (subject and text), read from the
 * local outbox (`.dev-outbox/`, git-ignored). Useful for the 6-digit codes the app emails.
 *
 * Usage:  npm run dev:last-email -- <address>
 *
 * Nothing here touches the database or the network. It refuses to run in production.
 */
import { assertOutboxAllowed, outboxDir, readLatestEmailTo } from "../src/lib/devOutbox";

function main(): number {
  assertOutboxAllowed();
  const address = process.argv[2];
  if (!address || address.startsWith("-")) {
    console.error("Usage: npm run dev:last-email -- <address>");
    return 2;
  }
  const mail = readLatestEmailTo(address);
  if (!mail) {
    console.error(`No email to ${address} in the outbox (${outboxDir()}). The outbox fills only while the server runs in development.`);
    return 1;
  }
  console.log(`To:      ${mail.to}`);
  console.log(`Sent:    ${mail.sentAt}`);
  console.log(`Subject: ${mail.subject}\n`);
  console.log(mail.text);
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
