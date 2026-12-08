/**
 * Dev-only: simulates an incoming bank deposit in the Airwallex SANDBOX, so the whole funding
 * chain can be walked by hand — funding instructions, a deposit carrying that reference, the
 * webhook reaching this backend, the reconciliation match, the activation approval.
 *
 * Usage:
 *   npm run dev:simulate-deposit -- --reference <BX-...> --amount <n> [--currency USD] [--status settled|pending|rejected] [--payer-name <name>]
 *
 * Example (a full $50,000 deposit for the investment whose reference is BX-0000123):
 *   npm run dev:simulate-deposit -- --reference BX-0000123 --amount 50000
 *   npm run dev:simulate-deposit -- --reference BX-0000123 --amount 49000 --status pending
 *
 * What it does: signs in to Airwallex with AIRWALLEX_CLIENT_ID / AIRWALLEX_API_KEY from the
 * environment, finds your active Global Account for the currency, and calls the sandbox-only
 * POST /api/v1/simulation/deposit/create. Airwallex then delivers its usual webhooks to whatever
 * URL is registered for them (the ngrok tunnel to this backend), exactly as for a real deposit.
 * The deposit's currency is the Global Account's own — that is why `--currency` picks the account.
 *
 * It prints what it sent and what Airwallex returned (the deposit id is the key to look the
 * deposit up afterwards). Credentials and the access token are never printed.
 *
 * Guarded like the other dev scripts (scripts/lib/localDbGuard.ts): it refuses to run unless
 * DATABASE_URL is the local dev database, and additionally unless AIRWALLEX_BASE_URL is an
 * Airwallex sandbox host — a simulated deposit must never be pointed at a live account.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

const SANDBOX_HOSTS = new Set(["api.sandbox.airwallex.com", "api-demo.airwallex.com"]);
const STATUSES = ["settled", "pending", "rejected"] as const;
type DepositStatus = (typeof STATUSES)[number];

function parseArgs(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument "${token}"`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    flags[key] = value;
    i += 1;
  }
  return flags;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set in the environment (.env).`);
  return value;
}

function assertSandboxBaseUrl(raw: string): string {
  let host: string;
  try {
    host = new URL(raw).hostname;
  } catch {
    throw new Error("AIRWALLEX_BASE_URL is not a valid URL.");
  }
  if (!SANDBOX_HOSTS.has(host)) {
    throw new Error(`Refusing to run against "${host}". Simulated deposits only ever go to the Airwallex sandbox (${[...SANDBOX_HOSTS].join(", ")}).`);
  }
  return raw.replace(/\/+$/, "");
}

async function callAirwallex(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // leave as text
  }
  return { status: res.status, body };
}

interface GlobalAccount {
  id: string;
  status: string;
  country_code?: string;
  required_features?: { currency?: string }[];
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));

  const reference = flags.reference?.trim();
  if (!reference) throw new Error("--reference is required (an investment's BX-... payment reference).");

  if (!flags.amount || !/^\d+(\.\d{1,2})?$/.test(flags.amount) || Number(flags.amount) <= 0) {
    throw new Error("--amount is required and must be a positive number with at most 2 decimal places, e.g. 50000 or 49975.50.");
  }
  const amount = Number(flags.amount);

  const currency = (flags.currency ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("--currency must be a 3-letter code such as USD.");

  const status = (flags.status ?? "settled").toLowerCase() as DepositStatus;
  if (!STATUSES.includes(status)) throw new Error(`--status must be one of: ${STATUSES.join(", ")}.`);

  const baseUrl = assertSandboxBaseUrl(requiredEnv("AIRWALLEX_BASE_URL"));
  const clientId = requiredEnv("AIRWALLEX_CLIENT_ID");
  const apiKey = requiredEnv("AIRWALLEX_API_KEY");

  const login = await callAirwallex(`${baseUrl}/api/v1/authentication/login`, {
    method: "POST",
    headers: { "x-client-id": clientId, "x-api-key": apiKey },
  });
  const token = (login.body as { token?: string } | null)?.token;
  if (login.status >= 300 || !token) {
    // The response body is deliberately not printed: it is an authentication reply.
    throw new Error(`Airwallex sign-in failed (HTTP ${login.status}). Check AIRWALLEX_CLIENT_ID and AIRWALLEX_API_KEY.`);
  }
  const auth = { Authorization: `Bearer ${token}` };

  const accounts = await callAirwallex(`${baseUrl}/api/v1/global_accounts`, { headers: auth });
  const items = ((accounts.body as { items?: GlobalAccount[] } | null)?.items ?? []) as GlobalAccount[];
  if (accounts.status >= 300) throw new Error(`Could not list Global Accounts (HTTP ${accounts.status}).`);
  const account = items.find((a) => a.status === "ACTIVE" && (a.required_features ?? []).some((f) => f.currency === currency));
  if (!account) {
    const available = items.map((a) => `${a.country_code ?? "?"} (${a.status})`).join(", ") || "none";
    throw new Error(`No active Global Account receives ${currency}. Accounts found: ${available}.`);
  }

  const request = {
    amount,
    global_account_id: account.id,
    payer_bankname: "Dev Simulation Bank",
    payer_country: "GB",
    payer_name: flags["payer-name"] ?? "Dev Simulator",
    reference,
    status: status.toUpperCase(),
  };

  console.log(`Simulating a ${status} ${currency} deposit in the Airwallex sandbox.`);
  console.log("Sent to POST /api/v1/simulation/deposit/create:");
  console.log(JSON.stringify(request, null, 2));

  const created = await callAirwallex(`${baseUrl}/api/v1/simulation/deposit/create`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });

  console.log(`Airwallex answered HTTP ${created.status}:`);
  console.log(JSON.stringify(created.body, null, 2));
  if (created.status >= 300) throw new Error("Airwallex refused the simulated deposit.");

  const depositId = (created.body as { id?: string } | null)?.id;
  console.log("");
  console.log(`Deposit id: ${depositId ?? "(not returned)"}`);

  if (status !== "settled") {
    console.log(`A ${status} deposit does not settle, so expect no funds-received webhook for it.`);
    return;
  }

  // The sandbox creates the deposit as PENDING and settles it a few seconds later; the webhooks
  // follow the settlement. Poll briefly so the printed outcome is the real one.
  let finalStatus = (created.body as { status?: string } | null)?.status;
  for (let attempt = 0; depositId && finalStatus !== "SETTLED" && attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const latest = await callAirwallex(`${baseUrl}/api/v1/deposits/${depositId}`, { headers: auth });
    finalStatus = (latest.body as { status?: string } | null)?.status ?? finalStatus;
  }
  console.log(`Deposit status now: ${finalStatus ?? "unknown"}.`);
  console.log(
    finalStatus === "SETTLED"
      ? "Airwallex now sends its webhooks to the registered URL (the tunnel to this backend). Watch the dev server log, then GET /admin/reconciliations."
      : "It has not settled yet; the webhooks follow once it does.",
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
