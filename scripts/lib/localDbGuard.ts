/**
 * Hard guard against ever running a dev-account management script against anything but the
 * local dev database — same defense-in-depth philosophy as tests/helpers/guard.ts (which does
 * the equivalent check for the test database), just pointed at the dev database instead of the
 * test one. Throws (aborting the script) rather than warning.
 *
 * "Local" is enforced two ways, both required: the host must be localhost/127.0.0.1 (never a
 * remote/tunneled connection string), and the database name must be exactly the known local dev
 * database name — a script that creates/deletes accounts has no business running against a
 * differently-named database even if it happens to also be on localhost.
 */

const EXPECTED_DEV_DB_NAME = "bricketx_portal_dev";
const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1"]);

export function assertLocalDatabaseUrl(url: string | undefined): void {
  if (!url) {
    throw new Error("[local-db-guard] DATABASE_URL is not set. Refusing to run.");
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Never echo the value (or any part of it): a connection string carries the database password.
    throw new Error("[local-db-guard] DATABASE_URL is not a valid connection string. Refusing to run.");
  }

  const host = parsed.hostname;
  const dbName = parsed.pathname.replace(/^\//, "");

  if (!ALLOWED_HOSTS.has(host)) {
    throw new Error(
      `[local-db-guard] Refusing to run against host "${host}". This script only ever runs ` +
        `against a local database (localhost/127.0.0.1) — never a remote or tunneled ` +
        `connection string.`,
    );
  }

  if (dbName !== EXPECTED_DEV_DB_NAME) {
    throw new Error(
      `[local-db-guard] Refusing to run against database "${dbName}". This script only ever ` +
        `runs against "${EXPECTED_DEV_DB_NAME}". Check DATABASE_URL.`,
    );
  }
}
