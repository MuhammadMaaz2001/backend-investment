/**
 * Dev-only: delivers the settlement notice (`payout.transfer.paid|failed|cancelled`) for an outbound transfer to THIS backend's webhook route, signed
 * with AIRWALLEX_WEBHOOK_SECRET. The Airwallex sandbox only calls a local backend through the tunnel registered in its dashboard; with the tunnel down a
 * withdrawal, payout or refund that was sent stays "sent" for ever. This does what the tunnel would do: the running backend verifies the signature and
 * settles the record through its real handler (a withdrawal or payout is marked paid, the ledger entry is posted, the investment closed out if that was
 * the last of it, the maturity statement queued).
 *
 * Usage (the dev server must be running):
 *   npm run dev:replay-transfer-webhook -- --id <Airwallex transfer id> --status paid|failed|cancelled [--failure-reason "<text>"] [--url http://localhost:4000]
 *
 * The transfer id is the payment's `airwallex_ref` (shown as airwallexTransferId). Refuses unless NODE_ENV is exactly "development", DATABASE_URL is the
 * local dev database and AIRWALLEX_BASE_URL is an Airwallex sandbox host. Writes nothing itself; the secret is never printed.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertReplayAllowed, buildTransferDelivery, REPLAY_STATUS_TO_EVENT } from "./lib/replayTransferWebhook";

function parseArgs(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith("--")) throw new Error(`Unexpected argument "${key}"`);
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    flags[key.slice(2)] = value;
  }
  return flags;
}

async function main() {
  assertReplayAllowed(process.env);
  const flags = parseArgs(process.argv.slice(2));
  const id = flags.id?.trim();
  if (!id) throw new Error("--id is required (the Airwallex transfer id).");
  const name = REPLAY_STATUS_TO_EVENT[(flags.status ?? "").toLowerCase()];
  if (!name) throw new Error("--status must be paid, failed or cancelled.");
  const secret = process.env.AIRWALLEX_WEBHOOK_SECRET;
  if (!secret) throw new Error("AIRWALLEX_WEBHOOK_SECRET must be set in the environment (.env), the same value the running backend uses.");
  const url = (flags.url ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/+$/, "");

  const { prisma } = await import("../src/lib/prisma");
  try {
    const find = () => prisma.paymentTransaction.findFirst({ where: { direction: "outbound", airwallexRef: id } });
    const payment = await find();
    if (!payment) throw new Error(`No outbound payment here has the Airwallex transfer id ${id}.`);
    if (!payment.requestId) throw new Error("That payment has no request id, so a notice for it cannot be built.");
    console.log(`Payment ${payment.id} (${payment.settlesType ?? "unlinked"}) is ${payment.status}. Delivering ${name} to ${url}/aw-webhook.`);

    const { body, headers } = buildTransferDelivery({ airwallexRef: id, requestId: payment.requestId, amount: payment.amount.toFixed(2), currency: payment.currency }, name, secret, { failureReason: flags["failure-reason"] });
    const res = await fetch(`${url}/aw-webhook`, { method: "POST", headers, body });
    console.log(`The backend answered HTTP ${res.status}.`);
    if (res.status >= 300) throw new Error("The backend did not accept the notice (is the dev server running, and is AIRWALLEX_WEBHOOK_SECRET the one it uses?).");

    const after = await find();
    console.log(`The payment is now ${after?.status}.`);
  } finally {
    await prisma.$disconnect();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
