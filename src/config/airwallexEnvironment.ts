/**
 * Which Airwallex the process may talk to. Money leaves the company through this API, so the app itself refuses to
 * start with the wrong one (config/env.ts calls this at load): a process that is not production may only be
 * pointed at an Airwallex SANDBOX host, and production may never be. Nothing here reads process.env, so both
 * directions are proven by passing values in.
 *
 * An unset base URL is allowed in every environment: such a machine can receive webhooks and cannot send
 * anything (lib/airwallex.ts refuses a send without it, visibly).
 *
 * A staging server (NODE_ENV production, APP_ENV staging) runs the production code but is held to the sandbox, like development.
 */
export const AIRWALLEX_SANDBOX_HOSTS: ReadonlySet<string> = new Set(["api.sandbox.airwallex.com", "api-demo.airwallex.com"]);

export function isAirwallexSandboxHost(baseUrl: string): boolean {
  try {
    return AIRWALLEX_SANDBOX_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Throws when `nodeEnv` (with `appEnv`, for a staging server) and `baseUrl` disagree about sandbox versus live. */
export function assertAirwallexEnvironment(nodeEnv: string, baseUrl: string | undefined, appEnv: string | null = null): void {
  if (!baseUrl) return;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    throw new Error("AIRWALLEX_BASE_URL is not a valid URL.");
  }
  const sandbox = AIRWALLEX_SANDBOX_HOSTS.has(host);
  const production = nodeEnv.toLowerCase() === "production" && appEnv !== "staging";
  if (production && sandbox) {
    throw new Error(`AIRWALLEX_BASE_URL points at the Airwallex sandbox (${host}); production must use the live Airwallex.`);
  }
  if (!production && !sandbox) {
    throw new Error(
      `AIRWALLEX_BASE_URL points at ${host}, which is not an Airwallex sandbox host (${[...AIRWALLEX_SANDBOX_HOSTS].join(", ")}). A process that is not production (or is a staging server) only ever talks to the sandbox, so it can never send real money.`,
    );
  }
}
