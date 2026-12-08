-- The app role's privileges on what the migrations created. Idempotent: run after the FIRST migration and again after every
-- migration (deploy/README.md), as bricketx_owner (MIGRATION_DATABASE_URL) or the master user, connected to bricketx_portal_staging:
--
--   psql "$MIGRATION_DATABASE_URL" -f deploy/db/02-app-privileges.sql
--
-- Default privileges (01-roles-and-database.sql) already cover new tables; this file makes the existing ones explicit and then takes
-- back what the app must never do.

\set ON_ERROR_STOP on

GRANT USAGE ON SCHEMA public TO bricketx_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bricketx_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO bricketx_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO bricketx_app;

-- Append-only, as the database triggers already enforce: the audit log and the ledger are only ever inserted into and read.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs, ledger_transactions, ledger_postings FROM bricketx_app;

-- Migration history belongs to the owner alone.
REVOKE ALL ON _prisma_migrations FROM bricketx_app;

-- Nothing the app role may not have: no schema changes, no TRUNCATE, REFERENCES or TRIGGER anywhere.
REVOKE CREATE ON SCHEMA public FROM bricketx_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM bricketx_app;
