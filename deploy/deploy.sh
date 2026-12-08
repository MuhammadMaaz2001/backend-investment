#!/usr/bin/env bash
# Deploys ONE service to staging from its repository's main branch (deploy/README.md, "Auto-deploy"). Run as ubuntu on the host:
#
#   sudo -u ubuntu -H bash /opt/bricketx/bricketx-portal-backend/deploy/deploy.sh <api|investor-web|admin-web|agent-web>
#
# The SSM document BricketX-Staging-Deploy (deploy/ssm/) runs exactly this when a deploy workflow sends it (none is included here).
#
#   1. One deploy at a time (a lock; a second one waits up to an hour), logged to /var/log/bricketx/deploy-<time>-<service>.log.
#   2. The service's checkout must be on main with no local changes; it is fast-forwarded to GitHub's main with the read-only token from
#      SSM (/bricketx/staging/github/READ_TOKEN), handed to git by variable name only: never printed, stored or on a command line.
#   3. The four image tags are each repository's current commit; the env files are fetched again from SSM.
#   4. api: build the image (skipped when this commit's image already exists), apply migrations (a failure stops here: the running
#      api and worker are untouched), re-apply deploy/db/02-app-privileges.sql if any migration ran, then recreate api and worker and
#      wait for them. A portal: build its image the same way, recreate only it and wait.
#   5. Prune the build cache and untagged images. The last line is "RESULT ok ..." or "RESULT failed ...", and any failure exits non-zero.
#
# Infrastructure changes (the compose file's other services, the Caddyfile, Redis settings) stay manual: `dc up -d` (deploy/README.md).
# The BRICKETX_* variables below exist for the stand-in tests only; the SSM document never sets them (sudo resets the environment).
set -euo pipefail

REGION="ap-south-1"
ROOT="${BRICKETX_ROOT:-/opt/bricketx}"
BACKEND="$ROOT/bricketx-portal-backend"
ENV_DIR="${BRICKETX_ENV_DIR:-/etc/bricketx}"
LOG_DIR="${BRICKETX_LOG_DIR:-/var/log/bricketx}"
LOCK_FILE="${BRICKETX_LOCK_FILE:-/run/lock/bricketx-deploy.lock}"
GITHUB_BASE="${BRICKETX_GITHUB_BASE:-https://github.com/MuhammadMaaz2001}"
TOKEN_PATH="/bricketx/staging/github"
LOCK_WAIT_SECONDS=3600
WAIT_TIMEOUT_SECONDS=300
LOG_KEEP_DAYS=30

STEP="starting"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
step() {
  STEP="$*"
  log "== $*"
}
fail() {
  log "ERROR: $*"
  exit 1
}

repo_for() {
  case "$1" in
    api) echo bricketx-portal-backend ;;
    investor-web | admin-web | agent-web) echo "bricketx-portal-$1" ;;
  esac
}

# docker compose with the staging files and every image tag (exported by set_tags), as deploy/README.md's `dc` shorthand.
dc() {
  sudo --preserve-env=API_TAG,INVESTOR_WEB_TAG,ADMIN_WEB_TAG,AGENT_WEB_TAG \
    docker compose -f "$BACKEND/deploy/docker-compose.staging.yml" --env-file "$ENV_DIR/staging.env" "$@"
}

# The checkout must be on main with no changes to tracked files: a detached commit (deploy/COPY-DEV-TO-STAGING.md step 7) or a local
# edit is never fast-forwarded over. Untracked files are left alone.
check_checkout() {
  local dir="$1" branch
  [ -d "$dir/.git" ] || fail "$dir is not a git checkout."
  branch="$(git -C "$dir" symbolic-ref --quiet --short HEAD || true)"
  [ "$branch" = main ] || fail "$dir is not on main (it is on ${branch:-a detached commit}). Run: git -C $dir checkout main"
  [ -z "$(git -C "$dir" status --porcelain --untracked-files=no)" ] || fail "$dir has local changes; deploying would mix them in. Inspect with: git -C $dir status"
}

# Fetches main with the read-only token and fast-forwards. The token is read into this shell only (get-parameters-by-path: the
# instance role's existing permission) and reaches git through an inline credential helper that names the variable, never its value;
# nothing is saved to .git/config or the reflog.
update_checkout() {
  local dir="$1" repo="$2" err
  GH_TOKEN="$(aws ssm get-parameters-by-path --region "$REGION" --path "$TOKEN_PATH" --with-decryption \
    --query "Parameters[?Name=='$TOKEN_PATH/READ_TOKEN'].Value | [0]" --output text)" \
    || fail "Could not read $TOKEN_PATH/READ_TOKEN from SSM (does the instance role still read /bricketx/staging/*?)."
  if [ -z "$GH_TOKEN" ] || [ "$GH_TOKEN" = None ]; then
    unset GH_TOKEN
    fail "$TOKEN_PATH/READ_TOKEN does not exist in SSM (deploy/README.md, \"Auto-deploy\")."
  fi
  export GH_TOKEN
  # shellcheck disable=SC2016 # $GH_TOKEN is expanded by git's helper shell, not here: only its name is on the command line
  if ! err="$(GIT_TERMINAL_PROMPT=0 git -C "$dir" -c credential.helper= \
    -c 'credential.helper=!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' \
    fetch --quiet "$GITHUB_BASE/$repo.git" main 2>&1)"; then
    unset GH_TOKEN
    printf '%s\n' "$err"
    case "$err" in
      *"Authentication failed"* | *"403"* | *"401"* | *"could not read Username"*)
        fail "GitHub refused the read token (expired?). Create a new one and update $TOKEN_PATH/READ_TOKEN (deploy/README.md)." ;;
    esac
    fail "Could not fetch $repo from GitHub."
  fi
  unset GH_TOKEN
  git -C "$dir" merge --ff-only --quiet FETCH_HEAD || fail "$repo's main cannot be fast-forwarded (history rewritten on GitHub?). Nothing was changed."
}

set_tags() {
  local name dir
  for name in api investor-web admin-web agent-web; do
    dir="$ROOT/$(repo_for "$name")"
    [ -d "$dir/.git" ] || fail "$dir is missing: every repository is cloned beside this one (deploy/README.md)."
  done
  API_TAG="$(git -C "$BACKEND" rev-parse --short HEAD)"
  INVESTOR_WEB_TAG="$(git -C "$ROOT/bricketx-portal-investor-web" rev-parse --short HEAD)"
  ADMIN_WEB_TAG="$(git -C "$ROOT/bricketx-portal-admin-web" rev-parse --short HEAD)"
  AGENT_WEB_TAG="$(git -C "$ROOT/bricketx-portal-agent-web" rev-parse --short HEAD)"
  export API_TAG INVESTOR_WEB_TAG ADMIN_WEB_TAG AGENT_WEB_TAG
  log "Tags: api=$API_TAG investor-web=$INVESTOR_WEB_TAG admin-web=$ADMIN_WEB_TAG agent-web=$AGENT_WEB_TAG"
}

# fetch-ssm-env.sh through sh, so it runs whatever its file mode in git. Values never printed (it names the variables only).
refresh_env_files() {
  sudo env AWS_REGION="$REGION" sh "$BACKEND/deploy/fetch-ssm-env.sh" /bricketx/staging/app "$ENV_DIR/staging.env"
  sudo env AWS_REGION="$REGION" sh "$BACKEND/deploy/fetch-ssm-env.sh" /bricketx/staging/migrate "$ENV_DIR/staging-migrate.env"
}

# Builds the service's image unless this commit's image is already there (a re-run after a failed migration or health check). To force
# a rebuild at the same commit (a changed portal build argument), remove the image first: sudo docker image rm <image>:<tag>.
build_image() {
  local service="$1" image="$2" tag="$3"
  if sudo docker image inspect "$image:$tag" >/dev/null 2>&1; then
    log "$image:$tag is already built: not rebuilding."
  else
    dc --progress plain build "$service"
  fi
}

# deploy/db/02-app-privileges.sql as the database owner: the password comes from SSM (/bricketx/staging/db, as README's as_owner) into a
# root-only file deleted at once, and reaches psql as PGPASSWORD by name; the RDS host from the migrate env file. Nothing printed.
apply_app_privileges() {
  # shellcheck disable=SC2016 # expanded by the root shell below, not here
  sudo env AWS_REGION="$REGION" sh -c '
    F="$2/staging-db.env"
    sh "$1/deploy/fetch-ssm-env.sh" /bricketx/staging/db "$F" && . "$F"; rm -f "$F"
    [ -n "${OWNER_PASSWORD:-}" ] || { echo "The owner password could not be read from SSM." >&2; exit 1; }
    . "$2/staging-migrate.env"
    host="$(printf "%s" "${MIGRATION_DATABASE_URL:-}" | sed -E "s#^[^@]*@([^:/?]+).*#\1#")"
    [ -n "$host" ] && [ "$host" != "${MIGRATION_DATABASE_URL:-}" ] || { echo "No database host in staging-migrate.env." >&2; exit 1; }
    PGPASSWORD="$OWNER_PASSWORD"; export PGPASSWORD
    exec docker run --rm -e PGPASSWORD -v "$1/deploy/db:/sql:ro" -v "$2/rds-ca.pem:/rds-ca.pem:ro" postgres:18-alpine \
      psql "host=$host dbname=bricketx_portal_staging user=bricketx_owner sslmode=verify-full sslrootcert=/rds-ca.pem" \
      -v ON_ERROR_STOP=1 -f /sql/02-app-privileges.sql
  ' sh "$BACKEND" "$ENV_DIR"
}

deploy() {
  local service="$1" repo dir previous migrations=none out
  repo="$(repo_for "$service")"
  dir="$ROOT/$repo"
  trap 'rc=$?; if [ "$rc" -ne 0 ]; then log "RESULT failed service='"$service"' step=\"$STEP\" (exit $rc)"; fi' EXIT

  step "Deploy $service on $(hostname) (log: $LOG_FILE)"
  check_checkout "$dir"
  previous="$(git -C "$dir" rev-parse --short HEAD)"

  step "Fetch $repo main"
  update_checkout "$dir" "$repo"
  log "$repo: $previous -> $(git -C "$dir" rev-parse --short HEAD)"

  step "Image tags and env files"
  set_tags
  refresh_env_files

  if [ "$service" = api ]; then
    step "Build bricketx-api:$API_TAG"
    build_image api bricketx-api "$API_TAG"

    step "Migrations"
    if ! out="$(dc run --rm -T migrate 2>&1)"; then
      printf '%s\n' "$out"
      fail "Migrations failed: the running api and worker were not touched."
    fi
    printf '%s\n' "$out"
    case "$out" in
      *"No pending migrations to apply"*) log "No migration was pending." ;;
      *) migrations=applied ;;
    esac

    if [ "$migrations" = applied ]; then
      step "App role privileges (02-app-privileges.sql)"
      apply_app_privileges
    fi

    step "Recreate api and worker"
    dc up -d --no-deps --wait --wait-timeout "$WAIT_TIMEOUT_SECONDS" api worker \
      || fail "api or worker did not come up healthy. Previous image: API_TAG=$previous (deploy/README.md, \"Roll back\")."
  else
    local image="bricketx-$service" tag
    case "$service" in
      investor-web) tag="$INVESTOR_WEB_TAG" ;;
      admin-web) tag="$ADMIN_WEB_TAG" ;;
      agent-web) tag="$AGENT_WEB_TAG" ;;
    esac
    step "Build $image:$tag"
    build_image "$service" "$image" "$tag"

    step "Recreate $service"
    dc up -d --no-deps --wait --wait-timeout "$WAIT_TIMEOUT_SECONDS" "$service" \
      || fail "$service did not come up healthy. Previous image tag: $previous."
  fi

  step "Prune build cache and untagged images"
  sudo docker builder prune -f >/dev/null || log "Build cache prune failed (not fatal)."
  sudo docker image prune -f >/dev/null || log "Image prune failed (not fatal)."

  trap - EXIT
  case "$service" in
    api) log "RESULT ok service=api tag=$API_TAG migrations=$migrations" ;;
    investor-web) log "RESULT ok service=$service tag=$INVESTOR_WEB_TAG" ;;
    admin-web) log "RESULT ok service=$service tag=$ADMIN_WEB_TAG" ;;
    agent-web) log "RESULT ok service=$service tag=$AGENT_WEB_TAG" ;;
  esac
}

main() {
  if [ "$#" -ne 1 ] || [ -z "$(repo_for "${1:-}")" ]; then
    echo "Usage: deploy.sh api|investor-web|admin-web|agent-web" >&2
    return 2
  fi
  local service="$1"
  if [ "$(id -u)" -eq 0 ]; then
    echo "Run as ubuntu, not root (the checkouts are ubuntu's): sudo -u ubuntu -H bash $BACKEND/deploy/deploy.sh $service" >&2
    return 2
  fi

  if [ ! -d "$LOG_DIR" ]; then sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 750 "$LOG_DIR"; fi
  find "$LOG_DIR" -name 'deploy-*.log' -type f -mtime +"$LOG_KEEP_DAYS" -delete 2>/dev/null || true
  LOG_FILE="$LOG_DIR/deploy-$(date -u +%Y%m%dT%H%M%SZ)-$service.log"

  # One deploy at a time. Opened read-only, so a lock file left by another user still works.
  [ -e "$LOCK_FILE" ] || : >"$LOCK_FILE"
  exec 9<"$LOCK_FILE"
  if ! flock -n 9; then
    echo "Another deploy is running; waiting up to $((LOCK_WAIT_SECONDS / 60)) minutes." | tee -a "$LOG_FILE"
    flock -w "$LOCK_WAIT_SECONDS" 9 || { echo "RESULT failed service=$service step=\"waiting for another deploy\"" | tee -a "$LOG_FILE"; return 1; }
  fi

  # The deploy runs in a subshell piped to the log, so its last line reaches both before this script exits. Not inside an `if`: that
  # would switch off `set -e` for everything the deploy runs, and a failed build would carry on.
  local rc
  set +e
  (
    set -e
    deploy "$service"
  ) 2>&1 | tee -a "$LOG_FILE"
  rc="${PIPESTATUS[0]}"
  set -e
  return "$rc"
}

# The whole script is parsed before it runs (main is called last), so a deploy that updates this file cannot change a run in flight.
main "$@"
exit $?
