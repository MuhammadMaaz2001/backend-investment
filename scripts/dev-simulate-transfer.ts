/**
 * Dev-only: settles an outbound transfer in the Airwallex SANDBOX, which never settles one by itself.
 * A refund (and later a payout) sent in the sandbox otherwise stays "accepted, awaiting settlement"
 * for ever.
 *
 * Usage:
 *   npm run dev:simulate-transfer -- --id <Airwallex transfer id> --status paid|failed [--failure-type <TYPE>]
 *
 * What it does: signs in to Airwallex with AIRWALLEX_CLIENT_ID / AIRWALLEX_API_KEY, reads the
 * transfer's current status and calls the sandbox-only
 * POST /api/v1/simulation/transfers/{id}/transition once per valid step (SCHEDULED > PROCESSING >
 * SENT > PAID; `failed` is a single step, and works on a PAID transfer too - that is how a bank return
 * is simulated). It changes NOTHING in this backend's database: Airwallex then sends its
 * payout.transfer.* webhook to the registered URL (the ngrok tunnel), and the real webhook handler
 * moves the refund to paid or failed exactly as in production. The script then watches the local
 * payment record for up to 30 seconds and says plainly whether the webhook arrived. If it did not,
 * the tunnel is down or the sandbox does not send payout.transfer.* to it - the transfer will then
 * show in the daily comparison (GET /admin/payments/reverse-reconciliation) as "the bank says
 * delivered, we say waiting".
 *
 * Guarded (scripts/lib/simulateTransfer.ts): refuses unless NODE_ENV is not production, DATABASE_URL
 * is the local dev database and AIRWALLEX_BASE_URL is an Airwallex sandbox host. Credentials and the
 * access token are never printed.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertTransferSimulationAllowed, simulateTransfer, type AirwallexCall, type SimulatedOutcome } from "./lib/simulateTransfer";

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
  const baseUrl = assertTransferSimulationAllowed(process.env);
  const flags = parseArgs(process.argv.slice(2));
  const id = flags.id?.trim();
  if (!id) throw new Error("--id is required (the Airwallex transfer id, shown on the refund as airwallexTransferId).");
  const target = (flags.status ?? "").toLowerCase();
  if (target !== "paid" && target !== "failed") throw new Error("--status must be paid or failed.");
  const clientId = process.env.AIRWALLEX_CLIENT_ID;
  const apiKey = process.env.AIRWALLEX_API_KEY;
  if (!clientId || !apiKey) throw new Error("AIRWALLEX_CLIENT_ID and AIRWALLEX_API_KEY must be set in the environment (.env).");

  const raw = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // leave as text
    }
    return { status: res.status, body: parsed };
  };
  const login = await raw("POST", "/api/v1/authentication/login", { "x-client-id": clientId, "x-api-key": apiKey });
  const token = (login.body as { token?: string } | null)?.token;
  // The sign-in reply is deliberately not printed: it is an authentication response.
  if (login.status >= 300 || !token) throw new Error(`Airwallex sign-in failed (HTTP ${login.status}). Check AIRWALLEX_CLIENT_ID and AIRWALLEX_API_KEY.`);
  const call: AirwallexCall = (method, path, body) => raw(method, path, { Authorization: `Bearer ${token}` }, body);

  const { prisma } = await import("../src/lib/prisma");
  const find = () => prisma.paymentTransaction.findFirst({ where: { direction: "outbound", airwallexRef: id }, select: { status: true } });
  const before = await find();

  console.log(`Simulating "${target}" for transfer ${id} in the Airwallex sandbox.`);
  const result = await simulateTransfer(call, { id, target: target as SimulatedOutcome, failureType: flags["failure-type"] });
  console.log(`It was ${result.startedAt}.`);
  for (const step of result.steps) console.log(`  > ${step.to}: HTTP ${step.httpStatus}`);
  if (result.refused) {
    console.error(`Airwallex refused the step to ${result.refused.to}: ${result.refused.message}`);
    process.exit(1);
  }
  if (result.steps.length === 0) console.log("Nothing to do: it is already there.");

  if (!before) {
    console.log("This transfer is not one of this backend's outbound payments, so there is no local record to watch.");
    process.exit(0);
  }
  const expected = target === "paid" ? "completed" : "failed";
  console.log(`Waiting up to 30 seconds for the webhook to reach this backend (our record is "${before.status}", expected "${expected}")...`);
  let now = before.status;
  for (let i = 0; i < 15 && now !== expected; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    now = (await find())?.status ?? now;
  }
  if (now === expected) {
    console.log(`Done: the webhook arrived and our record is now "${now}".`);
  } else {
    console.log(
      `NO WEBHOOK ARRIVED: our record is still "${now}". Either the tunnel to this backend is not running, or the Airwallex sandbox does not send payout.transfer.* events to it. ` +
        `Airwallex now holds the transfer as ${target} while we show otherwise; the daily comparison (GET /admin/payments/reverse-reconciliation) will flag it.`,
    );
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
