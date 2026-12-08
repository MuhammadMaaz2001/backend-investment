/**
 * Dev-only: delivers the notices for an INCOMING bank deposit (`deposit.settled`, and with --event both also `balance.ga.top_up`) to THIS backend's
 * webhook route, signed with AIRWALLEX_WEBHOOK_SECRET. It does what the ngrok tunnel does for `npm run dev:simulate-deposit`, without the tunnel and
 * without calling Airwallex at all: the running backend verifies the signature and handles the deposit through its real code (matching on the
 * payment reference, the funds-received posting, the activation approval, or a pool becoming ready).
 *
 * Usage (the dev server must be running):
 *   npm run dev:replay-deposit-webhook -- --reference <BX-...> --amount <n> [--currency USD] [--payer-name "<name>"] [--payer-bank "<bank>"] [--fee <n>]
 *                                         [--event settled|top_up|both] [--deposit-id <id>] [--url http://localhost:4000]
 *
 * Example (the third pooled investor's USD 15,000):
 *   npm run dev:replay-deposit-webhook -- --reference BX-100041 --amount 15000 --payer-name "Pooled Investor Three"
 *
 * Each run makes a NEW deposit id unless you pass --deposit-id; passing the same one again replays the same deposit (it is applied once). Refuses
 * unless NODE_ENV is exactly "development", DATABASE_URL is the local dev database and AIRWALLEX_BASE_URL is an Airwallex sandbox host. Writes nothing
 * itself; the secret is never printed.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertReplayAllowed, buildDepositDelivery, DEPOSIT_NOTICE_CHOICES, newReplayDepositId, noticesFor, type DepositNoticeChoice } from "./lib/replayDepositWebhook";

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
  const reference = flags.reference?.trim();
  if (!reference) throw new Error("--reference is required (the payment reference, e.g. BX-100041).");
  const amount = flags.amount?.trim();
  if (!amount || !/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error("--amount is required and must be a positive amount such as 15000 or 15000.50.");
  const fee = flags.fee?.trim();
  if (fee !== undefined && !/^\d+(\.\d{1,2})?$/.test(fee)) throw new Error("--fee must be an amount such as 12.50.");
  const choice = (flags.event ?? "settled") as DepositNoticeChoice;
  if (!DEPOSIT_NOTICE_CHOICES.includes(choice)) throw new Error("--event must be settled, top_up or both.");
  const secret = process.env.AIRWALLEX_WEBHOOK_SECRET;
  if (!secret) throw new Error("AIRWALLEX_WEBHOOK_SECRET must be set in the environment (.env), the same value the running backend uses.");
  const url = (flags.url ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/+$/, "");

  const deposit = {
    depositId: flags["deposit-id"]?.trim() || newReplayDepositId(),
    reference,
    amount,
    currency: (flags.currency ?? "USD").toUpperCase(),
    payerName: flags["payer-name"]?.trim() || null,
    payerBankName: flags["payer-bank"]?.trim() || null,
    fee: fee ?? null,
  };
  console.log(`Delivering a deposit of ${deposit.currency} ${amount} for reference ${reference} (deposit id ${deposit.depositId}) to ${url}/aw-webhook.`);
  for (const notice of noticesFor(choice)) {
    const { body, headers } = buildDepositDelivery(deposit, notice, secret);
    const res = await fetch(`${url}/aw-webhook`, { method: "POST", headers, body });
    console.log(`  ${notice === "settled" ? "deposit.settled" : "balance.ga.top_up"}: the backend answered HTTP ${res.status}.`);
    if (res.status >= 300) throw new Error("The backend did not accept the notice (is the dev server running, and is AIRWALLEX_WEBHOOK_SECRET the one it uses?).");
  }

  const { prisma } = await import("../src/lib/prisma");
  try {
    const payment = await prisma.paymentTransaction.findFirst({ where: { direction: "inbound", airwallexRef: deposit.depositId }, select: { id: true, status: true, settlesType: true, settlesId: true } });
    console.log(payment ? `The deposit is recorded (${payment.status}${payment.settlesType ? `, applied to ${payment.settlesType} ${payment.settlesId}` : ", held for an administrator to place"}).` : "The deposit was not recorded: check the dev server's log.");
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
