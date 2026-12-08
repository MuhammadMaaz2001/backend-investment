import { assertLocalDatabaseUrl } from "./localDbGuard";

/**
 * The test-account seed may only run against the local dev database and never in production. A hard
 * refusal, not a warning — same philosophy as localDbGuard and the test suite's own guard. Takes the
 * environment as an argument so it can be proven without touching process.env.
 */
export function assertDevSeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "").toLowerCase() === "production") {
    throw new Error("[dev-seed] Refusing to run with NODE_ENV=production. The test-account seed is for local development only.");
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

export interface SeedSecrets {
  /** One shared password for every seeded account. Never printed. */
  password: string;
  /** One shared base32 TOTP secret for every seeded admin. Never printed. */
  totpSecret: string;
}

/** Reads the secrets from the environment — never from source — and refuses weak or malformed ones. */
export function readSeedSecrets(env: { DEV_SEED_PASSWORD?: string; DEV_SEED_TOTP_SECRET?: string }): SeedSecrets {
  const password = env.DEV_SEED_PASSWORD ?? "";
  const totpSecret = (env.DEV_SEED_TOTP_SECRET ?? "").replace(/\s+/g, "").toUpperCase();
  if (password.length < 12) {
    throw new Error(
      "[dev-seed] Set DEV_SEED_PASSWORD (at least 12 characters) in your environment. It is the password every seeded account gets, and it is never printed.",
    );
  }
  if (!/^[A-Z2-7]{16,}$/.test(totpSecret)) {
    throw new Error(
      "[dev-seed] Set DEV_SEED_TOTP_SECRET to a base32 secret of at least 16 characters (letters A-Z and digits 2-7). It is the authenticator secret every seeded admin is enrolled with, and it is never printed.",
    );
  }
  return { password, totpSecret };
}
