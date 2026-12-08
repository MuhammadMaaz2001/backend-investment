-- ONE-TIME SETUP, before the first migration. Run as the RDS master user, connected to the `postgres` database, with psql 15 or newer
-- and the two role passwords in its ENVIRONMENT (never on a command line; deploy/README.md "The database roles" reads them from SSM):
--
--   OWNER_PASSWORD=... APP_PASSWORD=... psql "host=<rds-endpoint> port=5432 dbname=postgres user=<master-user> sslmode=verify-full \
--        sslrootcert=/etc/bricketx/rds-ca.pem" -f deploy/db/01-roles-and-database.sql
--
-- Then run 02-app-privileges.sql after the first migration (deploy/README.md).
--
-- Three roles, three jobs:
--   <master>         RDS administration only. Never in any application setting.
--   bricketx_owner   owns the database, the schema and every table: MIGRATION_DATABASE_URL, used only by the image's `migrate` command.
--   bricketx_app     what the API and the worker connect as (DATABASE_URL): read and write rows, never change the schema, and never
--                    UPDATE, DELETE or TRUNCATE the append-only audit log and ledger (02-app-privileges.sql).

\set ON_ERROR_STOP on

-- The passwords, from the environment by name (psql's \getenv). A missing one stops here, before anything is created.
\getenv owner_password OWNER_PASSWORD
\getenv app_password APP_PASSWORD
\if :{?owner_password}
\else
  \set owner_password ''
\endif
\if :{?app_password}
\else
  \set app_password ''
\endif
SELECT length(:'owner_password') >= 32 AND length(:'app_password') >= 32 AS passwords_ok \gset
\if :passwords_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'OWNER_PASSWORD and APP_PASSWORD must each be set in the environment, 32 characters or more.'; END $$;
\endif

CREATE ROLE bricketx_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE bricketx_app LOGIN PASSWORD :'app_password';

-- On RDS the master user is not a true superuser: it must be a member of a role to create a database owned by it.
GRANT bricketx_owner TO CURRENT_USER;

CREATE DATABASE bricketx_portal_staging OWNER bricketx_owner ENCODING 'UTF8' TEMPLATE template0;

\connect bricketx_portal_staging

-- Nobody but these two roles connects; nobody but the owner creates objects.
REVOKE ALL ON DATABASE bricketx_portal_staging FROM PUBLIC;
GRANT CONNECT ON DATABASE bricketx_portal_staging TO bricketx_app;
ALTER SCHEMA public OWNER TO bricketx_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO bricketx_app;

-- The one extension the migrations need (20261008100100_returns_engine), created here as the master user; the migration's
-- CREATE EXTENSION IF NOT EXISTS then does nothing.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Every table, sequence and function the owner creates from now on (each migration) is usable by the app role. The append-only
-- tables then lose their write rights again in 02-app-privileges.sql, which is re-run after every migration.
ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bricketx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO bricketx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO bricketx_app;

-- Every session of both roles is UTC (the app also sets it per connection; the RDS parameter group should say timezone = UTC too).
ALTER ROLE bricketx_owner IN DATABASE bricketx_portal_staging SET timezone = 'UTC';
ALTER ROLE bricketx_app IN DATABASE bricketx_portal_staging SET timezone = 'UTC';
