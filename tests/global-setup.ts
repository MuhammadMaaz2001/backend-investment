import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import dotenv from "dotenv";
import { Client } from "pg";
import { assertTestBucketName, assertTestDatabaseUrl, assertTestRedisUrl } from "./helpers/guard";

const ROOT = path.resolve(__dirname, "..");

// Runs ONCE per `vitest run` / `vitest` invocation (not per test file, not on every watch-mode
// rerun) — creates the isolated test database if it doesn't exist, applies every migration to
// it, seeds the reference data (roles) that user_roles/role_permissions FK against, and makes
// sure the isolated test S3 bucket exists. This is what makes `npm test` a single command that
// leaves the suite ready to run against a fresh checkout with nothing set up by hand beyond
// having Postgres/Redis/MinIO running locally (the same ones dev already uses) and a
// `.env.test` copied from `.env.test.example`.
export default async function globalSetup(): Promise<void> {
  dotenv.config({ path: path.join(ROOT, ".env.test"), override: true });

  assertTestDatabaseUrl(process.env.DATABASE_URL);
  assertTestRedisUrl(process.env.REDIS_URL);
  assertTestBucketName(process.env.S3_BUCKET_NAME);

  const testUrl = new URL(process.env.DATABASE_URL!);
  const dbName = testUrl.pathname.replace(/^\//, "");

  const adminUrl = new URL(testUrl.toString());
  adminUrl.pathname = "/postgres"; // maintenance DB every Postgres install has, used only to CREATE DATABASE

  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (rowCount === 0) {
      console.log(`[test-db] Creating test database "${dbName}"...`);
      // Database names can't be parameterized — safe here since dbName came from our own
      // guarded, hardcoded-allowlist DATABASE_URL, never from external input.
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }

  if (await migrationsUpToDate(testUrl.toString())) {
    console.log("[test-db] Every migration is already applied, unchanged — skipping prisma migrate deploy.");
  } else {
    console.log("[test-db] Applying migrations to the test database (prisma migrate deploy)...");
    execSync("npx prisma migrate deploy", { cwd: ROOT, env: process.env, stdio: "inherit" });
  }

  // --transpile-only: type-checking the seed and all it imports cost ~6 s a run here; `npm run build` checks src/ and
  // `npm run db:seed` still checks the seed itself.
  console.log("[test-db] Seeding reference data (roles, SPVs)...");
  execSync("npx ts-node --transpile-only prisma/seed.ts", { cwd: ROOT, env: process.env, stdio: "inherit" });

  await turnOffAutovacuum(testUrl.toString());
  await resetTimeZone(testUrl.toString());

  try {
    const { s3 } = await import("../src/lib/s3");
    const { CreateBucketCommand, HeadBucketCommand } = await import("@aws-sdk/client-s3");
    const bucket = process.env.S3_BUCKET_NAME!;
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      console.log(`[test-db] Created test S3 bucket "${bucket}".`);
    }
  } catch (err) {
    // Best-effort: none of the starter tests do a real S3 PUT/GET round trip — presigned URL
    // generation is pure local SigV4 signing with no network call — so a MinIO outage doesn't
    // need to fail the whole suite. Only a future test that actually uploads/downloads bytes
    // would be affected.
    console.warn(
      "[test-db] Could not reach MinIO to ensure the test bucket exists. Presign-only tests " +
        "will still pass; a test doing a real upload/download round-trip would fail. Is the " +
        "local MinIO container running?",
      err instanceof Error ? err.message : err,
    );
  }
}

// `prisma migrate deploy` takes ~30 s even when there is nothing to apply. It is skipped only when the database's
// _prisma_migrations holds exactly the migration folders on disk, each finished, never rolled back, and with the
// checksum Prisma records (the SHA-256 of its migration.sql) — so an edited, added or half-applied migration, or a
// fresh database without the table, still goes through migrate deploy, which then applies it or reports the problem.
async function migrationsUpToDate(connectionString: string): Promise<boolean> {
  const dir = path.join(ROOT, "prisma", "migrations");
  const onDisk = new Map<string, string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name, "migration.sql");
    if (entry.isDirectory() && fs.existsSync(file)) {
      onDisk.set(entry.name, createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
    }
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ migration_name: string; checksum: string; applied: boolean }>(
      `SELECT migration_name, checksum, (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied FROM _prisma_migrations`,
    );
    return (
      rows.length === onDisk.size &&
      rows.every((row) => row.applied && onDisk.get(row.migration_name) === row.checksum)
    );
  } catch {
    return false; // no _prisma_migrations yet: a new database
  } finally {
    await client.end();
  }
}

// tests/lib/sql-utc-now.test.ts moves this database's time zone far from UTC for a while and puts it back; a run stopped in between would
// leave it moved, so every run starts from the server's own setting. This database only.
async function resetTimeZone(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`ALTER DATABASE "${new URL(connectionString).pathname.slice(1)}" RESET timezone`);
  } finally {
    await client.end();
  }
}

// tests/helpers/db.ts empties the database between tests by DELETE-ing from the tables that hold rows
// (a full TRUNCATE only once enough dead rows have piled up). With autovacuum off nothing ever frees the deleted rows'
// slots for reuse, so a table reads back in insertion order exactly as a truncated one does and a
// test can never depend on what an earlier test left behind. This database only — its own tables.
async function turnOffAutovacuum(connectionString: string): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND NOT COALESCE(c.reloptions, '{}'::text[]) @> ARRAY['autovacuum_enabled=false']`,
    );
    for (const { relname } of rows) {
      await client.query(`ALTER TABLE "public"."${relname}" SET (autovacuum_enabled = false, toast.autovacuum_enabled = false)`);
    }
  } finally {
    await client.end();
  }
}
