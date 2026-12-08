/**
 * Hard guards against the test suite ever running against dev infrastructure. Every one of
 * these throws (aborting the run immediately) rather than warning — the test suite TRUNCATEs
 * every Postgres table and FLUSHDBs the selected Redis database between every single test, so
 * a wrong DATABASE_URL/REDIS_URL is not a "log a warning and continue" situation.
 *
 * Called from both tests/global-setup.ts (once, before the test database is created/migrated)
 * and tests/setup.ts (once per test file) — defense in depth, not redundancy: global-setup
 * guards the DB-creation/migration step, setup.ts guards every individual test file in case it
 * is ever run in a way that bypasses global-setup (e.g. a future direct `vitest run <file>`
 * config change).
 */

const EXPECTED_TEST_DB_NAME = "bricketx_portal_test";
const FORBIDDEN_DB_NAMES = new Set(["bricketx_portal_dev"]);

export function assertTestDatabaseUrl(url: string | undefined): void {
  if (!url) {
    throw new Error(
      "[test-guard] DATABASE_URL is not set. Refusing to run the test suite — copy " +
        ".env.test.example to .env.test first.",
    );
  }

  let dbName: string;
  try {
    dbName = new URL(url).pathname.replace(/^\//, "");
  } catch {
    throw new Error(`[test-guard] DATABASE_URL is not a valid connection string: "${url}"`);
  }

  if (FORBIDDEN_DB_NAMES.has(dbName) || dbName !== EXPECTED_TEST_DB_NAME) {
    throw new Error(
      `[test-guard] Refusing to run tests against database "${dbName}". The test suite ` +
        `TRUNCATEs every table between tests, so it must only ever run against ` +
        `"${EXPECTED_TEST_DB_NAME}". Check .env.test — DATABASE_URL must never point at ` +
        `bricketx_portal_dev (or anything else).`,
    );
  }
}

export function assertTestRedisUrl(url: string | undefined): void {
  if (!url) {
    throw new Error(
      "[test-guard] REDIS_URL is not set. Refusing to run the test suite — copy " +
        ".env.test.example to .env.test first.",
    );
  }

  let dbIndexRaw: string;
  try {
    dbIndexRaw = new URL(url).pathname.replace(/^\//, "");
  } catch {
    throw new Error(`[test-guard] REDIS_URL is not a valid connection string: "${url}"`);
  }

  const dbIndex = Number(dbIndexRaw);
  if (!dbIndexRaw || Number.isNaN(dbIndex) || dbIndex === 0) {
    throw new Error(
      `[test-guard] REDIS_URL ("${url}") must select a non-zero logical database index (e.g. ` +
        `"redis://localhost:6379/15") so the test suite's FLUSHDB between tests can never hit ` +
        `dev's Redis database (index 0). Check .env.test.`,
    );
  }
}

const FORBIDDEN_BUCKET_NAMES = new Set(["bricketx-kyc-docs-dev"]);

export function assertTestBucketName(name: string | undefined): void {
  if (!name) {
    throw new Error(
      "[test-guard] S3_BUCKET_NAME is not set. Refusing to run the test suite — copy " +
        ".env.test.example to .env.test first.",
    );
  }
  if (FORBIDDEN_BUCKET_NAMES.has(name)) {
    throw new Error(
      `[test-guard] Refusing to run tests against S3 bucket "${name}" — that's the dev ` +
        `bucket. Use a dedicated test bucket (e.g. "bricketx-test-bucket") in .env.test.`,
    );
  }
}
