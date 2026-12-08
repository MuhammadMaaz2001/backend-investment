/**
 * Pure startup checks for config/env.ts. Nothing here reads process.env, so each rule is proven by passing values
 * in (tests/security/startup-checks.test.ts) rather than by booting the app with a broken environment.
 */

export const ALLOWED_NODE_ENVS = ["development", "test", "production"] as const;
export type NodeEnv = (typeof ALLOWED_NODE_ENVS)[number];

/**
 * NODE_ENV must be one of the three words exactly. An unset or misspelled value ("Production", "prod", "staging")
 * used to fall back to development behaviour — dev routes, the on-disk email outbox, a cookie without Secure — so
 * the app now refuses to start instead of guessing.
 */
export function resolveNodeEnv(raw: string | undefined): NodeEnv {
  if ((ALLOWED_NODE_ENVS as readonly string[]).includes(raw ?? "")) return raw as NodeEnv;
  const got = raw === undefined || raw === "" ? "nothing" : JSON.stringify(raw);
  throw new Error(
    `NODE_ENV must be exactly "development", "test" or "production" (it is ${got}). Set it explicitly: a missing or misspelled value would silently switch on development behaviour.`,
  );
}

/** Every placeholder shipped in .env.example starts like this; none of them is ever a real secret. */
const PLACEHOLDER_PREFIX = "replace-with";
export const MIN_SECRET_LENGTH = 32;

/** In production a signing secret must be at least 32 characters and not the example placeholder. */
export function assertSecretStrength(name: string, value: string, isProduction: boolean): void {
  if (!isProduction) return;
  if (value.trim().toLowerCase().startsWith(PLACEHOLDER_PREFIX)) {
    throw new Error(`${name} is still the example value from .env.example. Generate a real one: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`);
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters in production.`);
  }
}

/**
 * The browser origins allowed to call this API with credentials: each entry of every list, as a bare origin
 * (scheme + host + port, no path, no trailing slash). A list may hold several comma-separated URLs. An invalid URL is
 * a startup error, never silently skipped — a typo must not quietly drop a frontend or, worse, widen the list.
 */
export function parseOriginList(...lists: Array<string | undefined>): string[] {
  const origins: string[] = [];
  for (const list of lists) {
    for (const entry of (list ?? "").split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      let origin: string;
      try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http(s)");
        origin = url.origin;
      } catch {
        throw new Error(`"${trimmed}" is not a valid http(s) URL; it cannot be used as an allowed browser origin (PORTAL_URL / ADMIN_PORTAL_URL).`);
      }
      if (!origins.includes(origin)) origins.push(origin);
    }
  }
  return origins;
}

/** In production the allowlist must name at least one origin; "allow nothing" there means a misconfiguration. */
export function assertOriginsConfigured(origins: string[], isProduction: boolean): void {
  if (isProduction && origins.length === 0) {
    throw new Error("PORTAL_URL and ADMIN_PORTAL_URL name no allowed browser origin. Set them to the frontends' URLs (a comma-separated list is allowed).");
  }
}

/** TRUST_PROXY is the number of reverse proxies in front of the app (0 = none, the default). */
export function parseTrustProxy(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`TRUST_PROXY must be a whole number of proxy hops (0 for none), not "${raw}". "true" is refused: it would trust any client-supplied address.`);
  }
  const hops = Number(raw.trim());
  if (hops > 10) throw new Error("TRUST_PROXY above 10 hops is almost certainly a mistake.");
  return hops;
}

/**
 * Which deployment a production process is (APP_ENV): "production" (the default) or "staging". Read only when NODE_ENV is production; a
 * staging server runs the production code paths (Secure cookies, no dev routes, strict secrets) and differs only where this is read: it
 * may use, and must use, the Airwallex sandbox; it may serve the API docs behind a password; the staging demo seed may run against it.
 * Every difference fails safe: a production server mislabelled staging could never send real money.
 */
export const ALLOWED_APP_ENVS = ["staging", "production"] as const;
export type AppEnv = (typeof ALLOWED_APP_ENVS)[number];

export function resolveAppEnv(raw: string | undefined, nodeEnv: NodeEnv): AppEnv | null {
  const value = (raw ?? "").trim();
  if (nodeEnv !== "production") {
    if (value) throw new Error(`APP_ENV is only read when NODE_ENV is production (it is "${value}" with NODE_ENV=${nodeEnv}). Remove it.`);
    return null;
  }
  if (value === "") return "production";
  if ((ALLOWED_APP_ENVS as readonly string[]).includes(value)) return value as AppEnv;
  throw new Error(`APP_ENV must be exactly "staging" or "production" (it is ${JSON.stringify(value)}).`);
}

/** A true/false switch: unset or empty is `fallback`; anything but true/false (any case) stops the app rather than guessing. */
export function parseBooleanFlag(name: string, raw: string | undefined, fallback: boolean): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false (it is ${JSON.stringify(raw)}).`);
}

/**
 * Every variable the process cannot start without, given what else is set — checked in one go before anything else is read, so a
 * deployment missing several learns all of their names from one failed start. Values are never part of the message.
 */
export function missingRequiredEnv(source: Record<string, string | undefined>, isProduction: boolean): string[] {
  // AIRWALLEX_WEBHOOK_SECRET is not here: a deployment with no Airwallex at all runs fully manual (see airwallexConnected).
  const names = ["DATABASE_URL", "JWT_ACCESS_SECRET", "RESEND_API_KEY", "EMAIL_FROM", "SUPPORT_EMAIL", "AWS_REGION", "S3_BUCKET_NAME"];
  if (isProduction) {
    names.push(
      "REDIS_URL",
      "PORTAL_URL",
      "ADMIN_PORTAL_URL",
      "AGENT_PORTAL_URL",
      "API_PUBLIC_URL",
      "OTP_HMAC_SECRET",
      "EMAIL_UNSUBSCRIBE_SECRET",
      "SECURITY_ALERT_EMAILS",
      "FIELD_ENCRYPTION_KEYS",
      "BLIND_INDEX_KEY",
    );
  }
  if (isProduction && (source.DOCS_ENABLED ?? "").trim().toLowerCase() === "true") names.push("DOCS_USERNAME", "DOCS_PASSWORD");
  return names.filter((name) => !(source[name] ?? "").trim());
}

/**
 * Whether this deployment is connected to Airwallex. The webhook secret is what says so: with it the webhook route is mounted and the
 * Airwallex rail is available (sending also needs the API credentials, which stay optional exactly as before: a send without them fails
 * visibly). Without it the deployment is manual-only: no webhook route, no sender, no Airwallex job, no Airwallex call.
 */
export function airwallexConnected(source: Record<string, string | undefined>): boolean {
  return (source.AIRWALLEX_WEBHOOK_SECRET ?? "").trim() !== "";
}

/** API credentials without the webhook secret is a half-configured Airwallex (money could leave with no way to hear back): the app refuses to start. */
export function assertAirwallexConfigConsistent(source: Record<string, string | undefined>): void {
  if (airwallexConnected(source)) return;
  const stray = ["AIRWALLEX_CLIENT_ID", "AIRWALLEX_API_KEY", "AIRWALLEX_BASE_URL"].filter((name) => (source[name] ?? "").trim() !== "");
  if (stray.length > 0) {
    throw new Error(
      `${stray.join(", ")} ${stray.length === 1 ? "is" : "are"} set but AIRWALLEX_WEBHOOK_SECRET is not. Set the webhook secret to connect Airwallex, or remove every AIRWALLEX_ variable to run fully manual.`,
    );
  }
}

/** The compose service name of a staging server's own Redis container (deploy/docker-compose.staging.yml). */
export const STAGING_REDIS_HOST = "redis";

/**
 * Where a production process finds Redis (REDIS_URL). Production talks to it over TLS (rediss://). The one plain redis:// exception is
 * a staging server's own Redis container: APP_ENV=staging, the host exactly `redis` (a compose network only the api, the worker and
 * the one-off commands join) and a real password. Any other plain host is refused, localhost included. The URL is never in a message.
 */
export function assertRedisUrlConfig(raw: string | undefined, isProduction: boolean, appEnv: AppEnv | null): void {
  if (!isProduction) return;
  let url: URL;
  try {
    url = new URL((raw ?? "").trim());
  } catch {
    throw new Error("REDIS_URL is not a valid rediss:// URL.");
  }
  if (url.protocol === "rediss:") return;
  if (url.protocol !== "redis:") throw new Error("REDIS_URL must start with rediss:// in production.");
  if (appEnv !== "staging" || url.hostname !== STAGING_REDIS_HOST) {
    throw new Error(`REDIS_URL must use rediss:// (TLS) in production. Plain redis:// is allowed only on a staging server (APP_ENV=staging) for its own Redis container, host "${STAGING_REDIS_HOST}".`);
  }
  let password: string;
  try {
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error("REDIS_URL's password is not validly encoded.");
  }
  if (!password) throw new Error("REDIS_URL must carry a password for a staging server's own Redis container (REDIS_PASSWORD).");
  assertSecretStrength("The password in REDIS_URL", password, true);
}

export function missingEnvMessage(names: string[]): string {
  return names.length === 1 ? `Missing required env var: ${names[0]}` : `Missing required env vars: ${names.join(", ")}`;
}

/**
 * The API docs outside development (DOCS_ENABLED): staging only, behind HTTP basic auth whose password is a real secret. A production
 * deployment never serves them: they name every admin route.
 */
export function assertDocsConfig(enabled: boolean, appEnv: AppEnv | null, username: string, password: string): void {
  if (!enabled) return;
  if (appEnv === "production") throw new Error("DOCS_ENABLED=true is refused in production (APP_ENV=production): the API docs are served on staging only.");
  if (appEnv === null) throw new Error("DOCS_ENABLED is only read when NODE_ENV is production with APP_ENV=staging; development always serves the docs. Remove it.");
  if (username.includes(":")) throw new Error("DOCS_USERNAME must not contain a colon (HTTP basic auth cannot carry one).");
  if (password.length < 16) throw new Error("DOCS_PASSWORD must be at least 16 characters.");
  if (password.trim().toLowerCase().startsWith(PLACEHOLDER_PREFIX)) throw new Error("DOCS_PASSWORD is still the example value. Choose a real one.");
}
