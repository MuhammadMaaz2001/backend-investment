-- DESTROYS the staging database and makes it again, empty, for a restore (deploy/COPY-DEV-TO-STAGING.md). Only when it already
-- exists (an earlier migrate or seed); a first setup uses 01-roles-and-database.sql instead. The roles are kept. Run as the RDS master
-- user, connected to the `postgres` database, with the api and worker stopped:
--
--   psql "host=<rds-endpoint> dbname=postgres user=<master-user> sslmode=verify-full sslrootcert=/rds-ca.pem" -f recreate-empty-database.sql
--
-- Everything after DROP is 01-roles-and-database.sql from CREATE DATABASE on: keep the two in step.

\set ON_ERROR_STOP on

DROP DATABASE IF EXISTS bricketx_portal_staging WITH (FORCE);

CREATE DATABASE bricketx_portal_staging OWNER bricketx_owner ENCODING 'UTF8' TEMPLATE template0;

\connect bricketx_portal_staging

REVOKE ALL ON DATABASE bricketx_portal_staging FROM PUBLIC;
GRANT CONNECT ON DATABASE bricketx_portal_staging TO bricketx_app;
ALTER SCHEMA public OWNER TO bricketx_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO bricketx_app;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bricketx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO bricketx_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bricketx_owner IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO bricketx_app;

ALTER ROLE bricketx_owner IN DATABASE bricketx_portal_staging SET timezone = 'UTC';
ALTER ROLE bricketx_app IN DATABASE bricketx_portal_staging SET timezone = 'UTC';
