import "dotenv/config";
import { assertAirwallexEnvironment } from "./airwallexEnvironment";
import { resolveFieldCryptoKeys } from "../security/keyConfig";
import { parseEmailAllowlist } from "../lib/emailAllowlist";
import {
  airwallexConnected,
  assertAirwallexConfigConsistent,
  assertDocsConfig,
  assertOriginsConfigured,
  assertRedisUrlConfig,
  assertSecretStrength,
  missingEnvMessage,
  missingRequiredEnv,
  parseBooleanFlag,
  parseOriginList,
  parseTrustProxy,
  resolveAppEnv,
  resolveNodeEnv,
} from "./startupChecks";

// The one answer to "is this production?" — NODE_ENV must be exactly development, test or production (a missing or
// misspelled value stops the app rather than quietly meaning "development"), and this is the only boolean derived from
// it. Everything that behaves differently in production (cookie Secure flag, dev routes, the payout sending default, the
// dev email outbox, secret strength, the CORS allowlist) reads `isProduction`, never NODE_ENV directly.
const NODE_ENV = resolveNodeEnv(process.env.NODE_ENV);
export const isProduction = NODE_ENV === "production";
// "staging" or "production" when NODE_ENV is production (default production), null otherwise (config/startupChecks.ts). Read only by the
// Airwallex host check, the API docs switch and the staging seed; everything else behaves as production on a staging server.
export const APP_ENV = resolveAppEnv(process.env.APP_ENV, NODE_ENV);

// Money only leaves through the Airwallex this process is allowed to use: the sandbox unless production, the live
// one only in production (config/airwallexEnvironment.ts). Refuses to start otherwise.
assertAirwallexEnvironment(NODE_ENV, (process.env.AIRWALLEX_BASE_URL || "").replace(/\/+$/, "") || undefined, APP_ENV);

// Airwallex credentials without the webhook secret are a half-configured Airwallex: refuse to start (none at all = fully manual).
assertAirwallexConfigConsistent(process.env);

// Every variable this process cannot start without, named together in one error before anything else is read.
const missing = missingRequiredEnv(process.env, isProduction);
if (missing.length > 0) throw new Error(missingEnvMessage(missing));

// Production reaches Redis over TLS; the only plain-text exception is a staging server's own Redis container (config/startupChecks.ts).
assertRedisUrlConfig(process.env.REDIS_URL, isProduction, APP_ENV);

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return value;
}

function requiredInProd(key: string, devDefault: string): string {
  if (isProduction) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return devDefault;
}

// The local email outbox (lib/devOutbox.ts) is on by default in development and off everywhere else; it is
// switched with DEV_EMAIL_OUTBOX=true|false. It holds one-time codes in plain files, so the server refuses to
// start in production with it enabled rather than ignoring the setting.
function devEmailOutbox(): boolean {
  const raw = (process.env.DEV_EMAIL_OUTBOX ?? "").trim().toLowerCase();
  const on = raw === "" ? NODE_ENV === "development" : ["true", "1", "yes", "on"].includes(raw);
  if (on && isProduction) {
    throw new Error("DEV_EMAIL_OUTBOX must not be enabled in production: the development email outbox keeps one-time codes in plain files.");
  }
  return on;
}

// Whether the mailer may send through the real provider. Everywhere but development it may (production, and the test suite, which
// replaces the mailer). In development it may not unless DEV_EMAIL_SEND_REAL=true is set on purpose: a dev machine holds throwaway
// addresses and seeded data, and a queue full of notifications must never reach a real mail provider from the real sending domain.
// Dev scripts never send either way (lib/mailPolicy.ts).
function emailSendReal(): boolean {
  if (NODE_ENV !== "development") return true;
  return ["true", "1", "yes", "on"].includes((process.env.DEV_EMAIL_SEND_REAL ?? "").trim().toLowerCase());
}

// Signs the bank-change confirmation codes (investors/bank/changes.ts). Its own secret, never the one that
// signs access tokens, so neither can be derived from the other. Required in production; development and
// tests fall back to a fixed value that is public in this repository and protects nothing.
function otpHmacSecret(): string {
  const value = process.env.OTP_HMAC_SECRET || "";
  if (isProduction) {
    if (!value) throw new Error("Missing required env var: OTP_HMAC_SECRET");
    if (value.length < 32) throw new Error("OTP_HMAC_SECRET must be at least 32 characters.");
    if (value === process.env.JWT_ACCESS_SECRET) throw new Error("OTP_HMAC_SECRET must not be the same as JWT_ACCESS_SECRET.");
    assertSecretStrength("OTP_HMAC_SECRET", value, true);
  }
  return value || "dev-only-otp-hmac-secret-not-for-any-real-environment";
}

// Signs the links in update emails that turn those emails off (notifications/unsubscribe.ts). Its own secret, so a link can never be
// forged from another one. Required in production; development and tests fall back to a fixed value that protects nothing.
function emailUnsubscribeSecret(): string {
  const value = process.env.EMAIL_UNSUBSCRIBE_SECRET || "";
  if (isProduction) {
    if (!value) throw new Error("Missing required env var: EMAIL_UNSUBSCRIBE_SECRET");
    if (value.length < 32) throw new Error("EMAIL_UNSUBSCRIBE_SECRET must be at least 32 characters.");
    if (value === process.env.JWT_ACCESS_SECRET || value === process.env.OTP_HMAC_SECRET) throw new Error("EMAIL_UNSUBSCRIBE_SECRET must not be the same as another secret.");
    assertSecretStrength("EMAIL_UNSUBSCRIBE_SECRET", value, true);
  }
  return value || "dev-only-email-unsubscribe-secret-not-for-any-real-environment";
}

// Field encryption at rest (security/crypto.ts): required in production, checked here so a missing or short key stops startup.
const fieldCrypto = resolveFieldCryptoKeys(process.env.FIELD_ENCRYPTION_KEYS, process.env.BLIND_INDEX_KEY, isProduction);

function jwtAccessSecret(): string {
  const value = required("JWT_ACCESS_SECRET");
  assertSecretStrength("JWT_ACCESS_SECRET", value, isProduction);
  return value;
}

// Notification emails link back to "sign in to see it" rather than carrying case data — separate URLs since
// investor-web and admin-web are separate frontend apps/ports. Outside production they default to the local dev
// ports; in production a missing one is a startup error, since a localhost link in a sent email is dead for its
// reader. Either may be a comma-separated list (several frontends): the FIRST entry is the one emails link to, and
// every entry is an allowed browser origin (CORS and the Origin check on refresh/logout).
const PORTAL_URL = process.env.PORTAL_URL || requiredInProd("PORTAL_URL", "http://localhost:3000");
const ADMIN_PORTAL_URL = process.env.ADMIN_PORTAL_URL || requiredInProd("ADMIN_PORTAL_URL", "http://localhost:3001");
// The agent portal (Slice 6), a third frontend: its own URL, the same rules.
const AGENT_PORTAL_URL = process.env.AGENT_PORTAL_URL || requiredInProd("AGENT_PORTAL_URL", "http://localhost:3002");
const CORS_ALLOWED_ORIGINS = parseOriginList(PORTAL_URL, ADMIN_PORTAL_URL, AGENT_PORTAL_URL);
assertOriginsConfigured(CORS_ALLOWED_ORIGINS, isProduction);
const firstOf = (list: string) => list.split(",")[0].trim();

// Who is told, by email, of each money action the super admin takes directly (approvals/stepUp.ts). A comma list. Required in
// production: an alert nobody receives protects nothing. Outside production it may be empty (no alert is sent).
function securityAlertEmails(): string[] {
  const list = (process.env.SECURITY_ALERT_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (isProduction && list.length === 0) throw new Error("Missing required env var: SECURITY_ALERT_EMAILS");
  const bad = list.filter((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  if (bad.length > 0) throw new Error("SECURITY_ALERT_EMAILS must be a comma-separated list of email addresses.");
  return list;
}

// The API docs outside development: staging only, behind HTTP basic auth (openapi/serve.ts). Development serves them without a password.
const DOCS_ENABLED = isProduction && parseBooleanFlag("DOCS_ENABLED", process.env.DOCS_ENABLED, false);
assertDocsConfig(parseBooleanFlag("DOCS_ENABLED", process.env.DOCS_ENABLED, false), APP_ENV, process.env.DOCS_USERNAME ?? "", process.env.DOCS_PASSWORD ?? "");

// Object storage. With S3_ENDPOINT set (local MinIO, the test bucket) requests go there path-style; without it they go to AWS S3 in
// AWS_REGION, virtual-hosted style. Credentials come from AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY when both are set (MinIO), else from the
// SDK's default chain (on EC2, the instance role): a server on AWS keeps no storage keys in its environment.
const S3_ENDPOINT = (process.env.S3_ENDPOINT || "").trim() || undefined;
const S3_STATIC_CREDENTIALS =
  process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY } : undefined;
if (S3_ENDPOINT && !S3_STATIC_CREDENTIALS) throw new Error("S3_ENDPOINT is set, so AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required too (an S3-compatible store such as MinIO has no instance role).");

export const env = {
  PORT: process.env.PORT ? Number(process.env.PORT) : 4000,
  DATABASE_URL: required("DATABASE_URL"),
  NODE_ENV,

  // rediss:// turns TLS on. Required in production, so a server never quietly talks to localhost, and TLS there but for a staging
  // server's own Redis container (assertRedisUrlConfig).
  REDIS_URL: process.env.REDIS_URL || "redis://localhost:6379",

  // Whether this process also runs the background jobs (BullMQ workers, schedules, the outbound sweeper). On by default, so `npm run dev`
  // is one process; a deployment runs the API with false and the jobs in the worker process (src/worker.ts).
  RUN_BACKGROUND_JOBS: parseBooleanFlag("RUN_BACKGROUND_JOBS", process.env.RUN_BACKGROUND_JOBS, true),

  DOCS_ENABLED,
  DOCS_USERNAME: DOCS_ENABLED ? (process.env.DOCS_USERNAME as string) : undefined,
  DOCS_PASSWORD: DOCS_ENABLED ? (process.env.DOCS_PASSWORD as string) : undefined,

  // Number of reverse proxies in front of the app (0 = none). Needed for the real client address behind a load
  // balancer: rate limits are keyed on it and audit entries record it.
  TRUST_PROXY: parseTrustProxy(process.env.TRUST_PROXY),
  // Largest JSON request body, and the longest a request may take before the server gives up on it.
  JSON_BODY_LIMIT: process.env.JSON_BODY_LIMIT || "100kb",
  REQUEST_TIMEOUT_MS: process.env.REQUEST_TIMEOUT_MS ? Number(process.env.REQUEST_TIMEOUT_MS) : 60_000,
  LOG_LEVEL: process.env.LOG_LEVEL || "info",

  JWT_ACCESS_SECRET: jwtAccessSecret(),
  OTP_HMAC_SECRET: otpHmacSecret(),
  EMAIL_UNSUBSCRIBE_SECRET: emailUnsubscribeSecret(),
  FIELD_ENCRYPTION_KEYS: fieldCrypto.encryptionKeys,
  BLIND_INDEX_KEY: fieldCrypto.blindIndexKey,
  /** True when the keys came from the environment rather than the public development fallback. */
  FIELD_CRYPTO_KEYS_CONFIGURED: fieldCrypto.configured,
  /** Development keeps a copy of every email in the outbox; and when it is not sending for real, the outbox is the only place an email goes, so it is on whatever DEV_EMAIL_OUTBOX says. */
  DEV_EMAIL_OUTBOX: devEmailOutbox() || (NODE_ENV === "development" && !emailSendReal()),
  /** False in development unless DEV_EMAIL_SEND_REAL=true: nothing is then sent to the real provider. Always true elsewhere. */
  EMAIL_SEND_REAL: emailSendReal(),
  /** Optional (lib/emailAllowlist.ts): when set, email goes only to these addresses and @domains; every other email is skipped. Null: everyone. */
  EMAIL_ALLOWED_RECIPIENTS: parseEmailAllowlist(process.env.EMAIL_ALLOWED_RECIPIENTS),
  JWT_ACCESS_TTL: process.env.JWT_ACCESS_TTL || "15m",
  REFRESH_TOKEN_TTL_DAYS: process.env.REFRESH_TOKEN_TTL_DAYS
    ? Number(process.env.REFRESH_TOKEN_TTL_DAYS)
    : 30,

  OTP_TTL_MINUTES: process.env.OTP_TTL_MINUTES ? Number(process.env.OTP_TTL_MINUTES) : 10,
  OTP_MAX_ATTEMPTS: process.env.OTP_MAX_ATTEMPTS ? Number(process.env.OTP_MAX_ATTEMPTS) : 5,
  OTP_RESEND_COOLDOWN_SECONDS: process.env.OTP_RESEND_COOLDOWN_SECONDS
    ? Number(process.env.OTP_RESEND_COOLDOWN_SECONDS)
    : 60,

  PASSWORD_RESET_TTL_MINUTES: process.env.PASSWORD_RESET_TTL_MINUTES
    ? Number(process.env.PASSWORD_RESET_TTL_MINUTES)
    : 30,

  MFA_PENDING_TTL_MINUTES: process.env.MFA_PENDING_TTL_MINUTES
    ? Number(process.env.MFA_PENDING_TTL_MINUTES)
    : 5,
  MFA_MAX_ATTEMPTS: process.env.MFA_MAX_ATTEMPTS ? Number(process.env.MFA_MAX_ATTEMPTS) : 5,

  COOKIE_DOMAIN: process.env.COOKIE_DOMAIN || undefined,

  SECURITY_ALERT_EMAILS: securityAlertEmails(),

  RESEND_API_KEY: required("RESEND_API_KEY"),
  EMAIL_FROM: required("EMAIL_FROM"),

  PORTAL_URL: firstOf(PORTAL_URL),
  ADMIN_PORTAL_URL: firstOf(ADMIN_PORTAL_URL),
  AGENT_PORTAL_URL: firstOf(AGENT_PORTAL_URL),
  CORS_ALLOWED_ORIGINS,
  // This API's own public address: a mail client's one-click unsubscribe (List-Unsubscribe) posts straight to it. Required in production.
  API_PUBLIC_URL: (process.env.API_PUBLIC_URL || requiredInProd("API_PUBLIC_URL", "http://localhost:4000")).replace(/\/+$/, ""),
  // The address investors are told to write to. No default, on purpose: a guessed address that
  // doesn't exist would send an investor's message to nobody, so a missing one stops the app.
  SUPPORT_EMAIL: required("SUPPORT_EMAIL"),

  AWS_REGION: required("AWS_REGION"),
  S3_ENDPOINT,
  S3_STATIC_CREDENTIALS,
  S3_BUCKET_NAME: required("S3_BUCKET_NAME"),

  // Slice 3, 6.7 "Airwallex inbound" — the shared secret Airwallex signs every webhook delivery
  // with (HMAC-SHA256 over `x-timestamp` + the raw body, confirmed live against the sandbox —
  // see CLAUDE.md's payments-webhook entry). Never logged.
  AIRWALLEX_WEBHOOK_SECRET: process.env.AIRWALLEX_WEBHOOK_SECRET || undefined,
  // False = a fully manual deployment: no webhook route, no outbound sender, no Airwallex job, no Airwallex call (config/startupChecks.ts).
  AIRWALLEX_CONNECTED: airwallexConnected(process.env),

  // Outbound payments (refunds now, payouts later) call the Airwallex API, which the inbound
  // webhook never needed to. Optional so a machine that only receives webhooks (and the test
  // suite, which never reaches Airwallex) still boots; a send attempted without them fails as a
  // visible, retryable failure, never silently (lib/airwallex.ts).
  AIRWALLEX_CLIENT_ID: process.env.AIRWALLEX_CLIENT_ID || undefined,
  AIRWALLEX_API_KEY: process.env.AIRWALLEX_API_KEY || undefined,
  AIRWALLEX_BASE_URL: (process.env.AIRWALLEX_BASE_URL || "").replace(/\/+$/, "") || undefined,
};
