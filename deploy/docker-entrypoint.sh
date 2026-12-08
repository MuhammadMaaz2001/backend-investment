#!/bin/sh
# The image's entrypoint (Dockerfile): the first argument names the process; anything else runs as given (e.g. `sh`).
set -eu

cmd="${1:-api}"
[ "$#" -gt 0 ] && shift

case "$cmd" in
  api)
    exec node dist/src/index.js "$@"
    ;;
  worker)
    exec node dist/src/worker.js "$@"
    ;;
  migrate)
    # Migrations run as the database OWNER role; the API and the worker connect as the app role (DATABASE_URL), which cannot change the
    # schema (deploy/db/roles.sql). Only this command reads MIGRATION_DATABASE_URL.
    if [ -z "${MIGRATION_DATABASE_URL:-}" ]; then
      echo "Missing required env var: MIGRATION_DATABASE_URL" >&2
      exit 1
    fi
    DATABASE_URL="$MIGRATION_DATABASE_URL" exec ./node_modules/.bin/prisma migrate deploy
    ;;
  migrate-status)
    # Read-only: which migrations the database has against this image's (e.g. after restoring a copy, deploy/COPY-DEV-TO-STAGING.md).
    if [ -z "${MIGRATION_DATABASE_URL:-}" ]; then
      echo "Missing required env var: MIGRATION_DATABASE_URL" >&2
      exit 1
    fi
    DATABASE_URL="$MIGRATION_DATABASE_URL" exec ./node_modules/.bin/prisma migrate status
    ;;
  seed-reference)
    exec node dist/prisma/seed.js "$@"
    ;;
  seed-staging)
    exec node dist/scripts/seed-staging.js "$@"
    ;;
  bootstrap-super-admin)
    exec node dist/scripts/bootstrap-super-admin.js "$@"
    ;;
  break-glass-reset-super-admin-mfa)
    # The super admin lost both their authenticator and their recovery codes (deploy/README.md, "Break-glass"). Alerts first, then resets.
    exec node dist/scripts/break-glass-reset-super-admin-mfa.js "$@"
    ;;
  verify-decrypt)
    # Read-only: whether FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY open this database's data (deploy/COPY-DEV-TO-STAGING.md). Counts only.
    exec node dist/scripts/staging-verify-decrypt.js "$@"
    ;;
  *)
    exec "$cmd" "$@"
    ;;
esac
