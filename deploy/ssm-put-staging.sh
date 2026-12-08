#!/usr/bin/env bash
# Creates every SSM parameter the Investment Portal staging server reads (deploy/README.md, "Create the SSM parameters"). Run once, in AWS
# CloudShell in ap-south-1, as an IAM user allowed to write SSM parameters. Self-contained: it needs nothing else from the repository.
#
#   bash ssm-put-staging.sh               create what is missing; an existing parameter is left as it is (listed as skipped)
#   bash ssm-put-staging.sh --overwrite   replace existing parameters too
#
# Fill in every FILL-ME-IN below first. Secrets are generated here (openssl) or typed at hidden prompts. A value is never echoed,
# written to disk, logged or put on a command line: each reaches boto3's ssm put_parameter (python3, preinstalled in CloudShell) through a
# pipe, on the standard input of a python3 process.
# No value may contain a single quote or a line break (fetch-ssm-env.sh, which writes them to the server's env files, refuses both).
#
#   /bricketx/staging/app/<NAME>      the API, the worker, the one-off app commands (fetch-ssm-env.sh -> /etc/bricketx/staging.env)
#   /bricketx/staging/migrate/<NAME>  only `migrate` (-> /etc/bricketx/staging-migrate.env)
#   /bricketx/staging/db/<NAME>       the two database role passwords, read once by the database roles step; no service reads them
# Not created: /bricketx/staging/seed (staging starts from a development copy), COOKIE_DOMAIN (unset: the refresh cookie stays on the API
# host; SSM cannot hold an empty value), EMAIL_ALLOWED_RECIPIENTS unless given (staging emails everyone, as production; reserved test
# domains never), S3_ENDPOINT and AWS keys (the instance role is used), image tags.
set -euo pipefail

# ------------------------------------------------------------- review these --------------------------------------------------------------
REGION="ap-south-1"
STAGING_HOST="FILL-ME-IN"   # the Elastic IP with dashes: api., investor., admin. and agent. under it
RDS_ENDPOINT="FILL-ME-IN"
DB_NAME="bricketx_portal_staging"
S3_BUCKET="FILL-ME-IN"
STORAGE_ORIGINS_VALUE="FILL-ME-IN"             # https://<bucket>.s3.<region>.amazonaws.com

# ------------------------------------------------------------- fill these in -------------------------------------------------------------
EMAIL_FROM_VALUE="FILL-ME-IN"                 # e.g. Investment Portal Staging <no-reply@your-domain.example>
SUPPORT_EMAIL_VALUE="FILL-ME-IN"              # one address
SECURITY_ALERT_EMAILS_VALUE="FILL-ME-IN"      # comma list; someone other than the super admin
ACME_EMAIL_VALUE="FILL-ME-IN"                 # the Let's Encrypt account address
DOCS_USERNAME_VALUE="FILL-ME-IN"              # the /docs basic-auth user name; no colon
# Optional. Left as FILL-ME-IN or empty: not created, and staging emails everyone (as production). Given: a comma list of addresses
# and/or @domains, then the ONLY recipients, and it must cover every SECURITY_ALERT_EMAILS address.
EMAIL_ALLOWED_RECIPIENTS_VALUE="FILL-ME-IN"
# ------------------------------------------------------------------------------------------------------------------------------------------

ROOT="/bricketx/staging"
APP="$ROOT/app"
MIG="$ROOT/migrate"
DB="$ROOT/db"
export AWS_PAGER=""

declare -a NAMES=()
declare -A PTYPE=() HOW=() LABEL=() VALUE=() EXISTS=() WRITE=() RESULT=()
REASON=""
INPUT=""
OVERWRITE=false
FAILED=false

cleanup() {
  stty echo 2>/dev/null || true
  unset VALUE INPUT REASON EXISTS WRITE RESULT answer
}
trap cleanup EXIT
trap 'echo >&2; echo "Stopped." >&2; exit 130' INT TERM

fail() {
  echo "$*" >&2
  exit 1
}

for arg in "$@"; do
  case "$arg" in
    --overwrite) OVERWRITE=true ;;
    *) fail "Unknown argument: only --overwrite is accepted." ;;
  esac
done

# Checks a typed key without it leaving this process tree: the value arrives on stdin, the reason (never the value) leaves on stderr.
# Mirrors the API's own rules (src/security/keyConfig.ts). Mode "keys": FIELD_ENCRYPTION_KEYS on line 1. Mode "blind": BLIND_INDEX_KEY on
# line 2, checked against the encryption keys on line 1 when there are any.
PY_KEYS='
import base64, json, re, sys
KEY_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
BASE64 = re.compile(r"[A-Za-z0-9+/_-]+={0,2}")

def decode(text):
    text = text.strip()
    if not BASE64.fullmatch(text):
        raise ValueError
    text = text.replace("-", "+").replace("_", "/").rstrip("=")
    return base64.b64decode(text + "=" * (-len(text) % 4))

def encryption_keys(text):
    text = text.strip()
    if not text:
        sys.exit("it is empty.")
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
        except ValueError:
            sys.exit("it looks like JSON but does not parse.")
        if not isinstance(parsed, dict):
            sys.exit("as JSON it must be an object of key id to base64 key.")
        entries = list(parsed.items())
    else:
        entries = []
        for part in text.split(","):
            at = part.find(":")
            if at < 1:
                sys.exit("each entry must look like id:base64.")
            entries.append((part[:at].strip(), part[at + 1:]))
    if not entries:
        sys.exit("it holds no keys.")
    seen, keys = set(), []
    for key_id, value in entries:
        if not isinstance(key_id, str) or not KEY_ID.fullmatch(key_id):
            sys.exit("key ids may only use letters, digits, _ and - (1-32 characters).")
        if key_id in seen:
            sys.exit("a key id is listed twice.")
        seen.add(key_id)
        try:
            raw = decode(value) if isinstance(value, str) else None
        except ValueError:
            raw = None
        if raw is None:
            sys.exit("a key is not base64.")
        if len(raw) != 32:
            sys.exit("every key must decode to exactly 32 bytes.")
        keys.append(raw)
    return keys

def blind_index_key(text):
    try:
        raw = decode(text)
    except ValueError:
        sys.exit("it is not base64.")
    if len(raw) < 32:
        sys.exit("it must decode to at least 32 bytes.")
    return raw

try:
    fek, _, bik = sys.stdin.buffer.read().decode("utf-8").partition("\n")
    if sys.argv[1] == "keys":
        encryption_keys(fek)
    else:
        blind = blind_index_key(bik)
        if fek.strip() and blind in encryption_keys(fek):
            sys.exit("it must not be the same as an encryption key.")
except SystemExit:
    raise
except Exception:
    sys.exit("it could not be checked.")
'

# One put_parameter call. stdin: name, type, "true"|"false" (overwrite) on three lines, then the value (everything after the third line
# break; a value never holds one). Prints OK, or ONLY a short error code (an AWS error code, else the exception's class name): never the
# value, never AWS's error text, never a traceback. Standard tier and the default aws/ssm key (no KeyId).
PY_PUT='
import re, sys
try:
    import boto3
    from botocore.exceptions import ClientError
    try:
        name, kind, overwrite, value = sys.stdin.buffer.read().decode("utf-8").split("\n", 3)
        boto3.client("ssm", region_name=sys.argv[1]).put_parameter(
            Name=name, Type=kind, Value=value, Overwrite=overwrite == "true", Tier="Standard")
        print("OK")
    except ClientError as error:
        print(re.sub(r"[^A-Za-z0-9]", "", str(error.response.get("Error", {}).get("Code", ""))) or "ClientError")
        sys.exit(1)
except SystemExit:
    raise
except BaseException as error:
    print(re.sub(r"[^A-Za-z0-9]", "", type(error).__name__) or "unknown")
    sys.exit(1)
'

# ------------------------------------------------------------------- checks before anything -----------------------------------------------
for tool in aws python3 openssl; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed. Run this in AWS CloudShell."
done
python3 -c 'import boto3' >/dev/null 2>&1 || fail "python3 cannot import boto3, which this script writes the parameters with. Run it in AWS CloudShell, or install boto3 for python3."
current_region="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
[ -n "$current_region" ] || current_region="$(aws configure get region 2>/dev/null || true)"
[ "$current_region" = "$REGION" ] || fail "This must run in $REGION (now: ${current_region:-not set}). Switch the console to Asia Pacific (Mumbai) and open CloudShell there."
aws sts get-caller-identity --region "$REGION" --query Account --output text >/dev/null 2>&1 || fail "No usable AWS credentials in this shell."

for var in STAGING_HOST RDS_ENDPOINT S3_BUCKET STORAGE_ORIGINS_VALUE EMAIL_FROM_VALUE SUPPORT_EMAIL_VALUE SECURITY_ALERT_EMAILS_VALUE ACME_EMAIL_VALUE DOCS_USERNAME_VALUE; do
  case "${!var}" in
    "" | *FILL-ME-IN*) fail "Fill in ${var%_VALUE} at the top of this script first." ;;
  esac
done

trim() {
  local text="$1"
  text="${text#"${text%%[![:space:]]*}"}"
  printf '%s' "${text%"${text##*[![:space:]]}"}"
}
ADDRESS_RE='^[^@[:space:],]+@[^@[:space:],]+\.[^@[:space:],]+$'
DOMAIN_RE='^@[^@[:space:],]+\.[^@[:space:],]+$'
NAMED_ADDRESS_RE='^[^<>]*<([^<>]+)>$'

SUPPORT_EMAIL_VALUE="$(trim "$SUPPORT_EMAIL_VALUE")"
ACME_EMAIL_VALUE="$(trim "$ACME_EMAIL_VALUE")"
EMAIL_FROM_VALUE="$(trim "$EMAIL_FROM_VALUE")"
DOCS_USERNAME_VALUE="$(trim "$DOCS_USERNAME_VALUE")"
[[ "$SUPPORT_EMAIL_VALUE" =~ $ADDRESS_RE ]] || fail "SUPPORT_EMAIL is not an email address."
[[ "$ACME_EMAIL_VALUE" =~ $ADDRESS_RE ]] || fail "ACME_EMAIL is not an email address."
if ! [[ "$EMAIL_FROM_VALUE" =~ $ADDRESS_RE ]]; then
  [[ "$EMAIL_FROM_VALUE" =~ $NAMED_ADDRESS_RE ]] && [[ "${BASH_REMATCH[1]}" =~ $ADDRESS_RE ]] \
    || fail "EMAIL_FROM must be an address or Name <address>."
fi
case "$DOCS_USERNAME_VALUE" in
  *:* | *[[:space:]]*) fail "DOCS_USERNAME must not contain a colon or a space." ;;
esac

# The optional allowlist (same rule as the API's lib/emailAllowlist.ts): whole addresses and @domains, lower-cased; a domain matches
# exactly. Left as the placeholder or empty: no allowlist, no parameter.
EMAIL_ALLOWED_RECIPIENTS_VALUE="$(trim "$EMAIL_ALLOWED_RECIPIENTS_VALUE")"
case "$EMAIL_ALLOWED_RECIPIENTS_VALUE" in
  "" | FILL-ME-IN) USE_ALLOWLIST=false; EMAIL_ALLOWED_RECIPIENTS_VALUE="" ;;
  *FILL-ME-IN*) fail "EMAIL_ALLOWED_RECIPIENTS still contains FILL-ME-IN: give real entries, or leave it exactly FILL-ME-IN (or empty) for none." ;;
  *) USE_ALLOWLIST=true ;;
esac
declare -A ALLOWED_ADDRESSES=() ALLOWED_DOMAINS=()
if [ "$USE_ALLOWLIST" = true ]; then
  IFS=',' read -r -a entries <<<"$EMAIL_ALLOWED_RECIPIENTS_VALUE"
  cleaned=()
  i=0
  for entry in "${entries[@]}"; do
    i=$((i + 1))
    entry="$(trim "$entry")"
    entry="${entry,,}"
    if [[ "$entry" =~ $DOMAIN_RE ]]; then
      ALLOWED_DOMAINS[$entry]=1
    elif [[ "$entry" =~ $ADDRESS_RE ]]; then
      ALLOWED_ADDRESSES[$entry]=1
    else
      fail "EMAIL_ALLOWED_RECIPIENTS entry $i is neither an email address nor an @domain."
    fi
    cleaned+=("$entry")
  done
  EMAIL_ALLOWED_RECIPIENTS_VALUE="$(IFS=','; printf '%s' "${cleaned[*]}")"
fi

IFS=',' read -r -a entries <<<"$SECURITY_ALERT_EMAILS_VALUE"
cleaned=()
i=0
for entry in "${entries[@]}"; do
  i=$((i + 1))
  entry="$(trim "$entry")"
  entry="${entry,,}"
  [[ "$entry" =~ $ADDRESS_RE ]] || fail "SECURITY_ALERT_EMAILS entry $i is not an email address."
  if [ "$USE_ALLOWLIST" = true ] && [ -z "${ALLOWED_ADDRESSES[$entry]-}" ] && [ -z "${ALLOWED_DOMAINS[@${entry##*@}]-}" ]; then
    fail "SECURITY_ALERT_EMAILS entry $i is not in EMAIL_ALLOWED_RECIPIENTS (as an address or its @domain): its alerts would be skipped."
  fi
  cleaned+=("$entry")
done
SECURITY_ALERT_EMAILS_VALUE="$(IFS=','; printf '%s' "${cleaned[*]}")"
unset entries cleaned entry i

# ------------------------------------------------------------------- the parameters ------------------------------------------------------
add() { NAMES+=("$1"); PTYPE[$1]="$2"; HOW[$1]="$3"; }   # name, String|SecureString, fixed|generated|prompted|built
fixed() { add "$1" String fixed; VALUE[$1]="$2"; }
generated() { add "$1" SecureString generated; }
prompted() { add "$1" SecureString prompted; LABEL[$1]="$2"; }

# Runtime mode and limits (the values of .env.staging.example).
fixed "$APP/NODE_ENV" production
fixed "$APP/APP_ENV" staging
fixed "$APP/PORT" 4000
fixed "$APP/TRUST_PROXY" 1
fixed "$APP/RUN_BACKGROUND_JOBS" false
fixed "$APP/LOG_LEVEL" info
fixed "$APP/JSON_BODY_LIMIT" 100kb
fixed "$APP/REQUEST_TIMEOUT_MS" 60000
# Public addresses.
fixed "$APP/API_PUBLIC_URL" "https://api.$STAGING_HOST"
fixed "$APP/PORTAL_URL" "https://investor.$STAGING_HOST"
fixed "$APP/ADMIN_PORTAL_URL" "https://admin.$STAGING_HOST"
fixed "$APP/AGENT_PORTAL_URL" "https://agent.$STAGING_HOST"
# Token and code lifetimes.
fixed "$APP/JWT_ACCESS_TTL" 15m
fixed "$APP/REFRESH_TOKEN_TTL_DAYS" 30
fixed "$APP/OTP_TTL_MINUTES" 10
fixed "$APP/OTP_MAX_ATTEMPTS" 5
fixed "$APP/OTP_RESEND_COOLDOWN_SECONDS" 60
fixed "$APP/PASSWORD_RESET_TTL_MINUTES" 30
fixed "$APP/MFA_PENDING_TTL_MINUTES" 5
fixed "$APP/MFA_MAX_ATTEMPTS" 5
# Email.
fixed "$APP/EMAIL_FROM" "$EMAIL_FROM_VALUE"
fixed "$APP/SUPPORT_EMAIL" "$SUPPORT_EMAIL_VALUE"
fixed "$APP/SECURITY_ALERT_EMAILS" "$SECURITY_ALERT_EMAILS_VALUE"
fixed "$APP/DEV_EMAIL_OUTBOX" false
if [ "$USE_ALLOWLIST" = true ]; then
  fixed "$APP/EMAIL_ALLOWED_RECIPIENTS" "$EMAIL_ALLOWED_RECIPIENTS_VALUE"
fi
# Files, Airwallex sandbox, API docs, and what only docker compose reads (Caddy, the portal builds).
fixed "$APP/AWS_REGION" "$REGION"
fixed "$APP/S3_BUCKET_NAME" "$S3_BUCKET"
fixed "$APP/AIRWALLEX_BASE_URL" https://api-demo.airwallex.com
fixed "$APP/DOCS_ENABLED" true
fixed "$APP/DOCS_USERNAME" "$DOCS_USERNAME_VALUE"
fixed "$APP/ACME_EMAIL" "$ACME_EMAIL_VALUE"
fixed "$APP/STORAGE_ORIGINS" "$STORAGE_ORIGINS_VALUE"

# Secrets.
generated "$APP/JWT_ACCESS_SECRET"
generated "$APP/OTP_HMAC_SECRET"
generated "$APP/EMAIL_UNSUBSCRIBE_SECRET"
generated "$APP/REDIS_PASSWORD"
generated "$APP/DOCS_PASSWORD"
prompted "$APP/FIELD_ENCRYPTION_KEYS" "FIELD_ENCRYPTION_KEYS (development's whole value, from its .env)"
prompted "$APP/BLIND_INDEX_KEY" "BLIND_INDEX_KEY (development's value, from its .env)"
prompted "$APP/RESEND_API_KEY" "RESEND_API_KEY (starts with re_)"
prompted "$APP/AIRWALLEX_CLIENT_ID" "AIRWALLEX_CLIENT_ID (sandbox)"
prompted "$APP/AIRWALLEX_API_KEY" "AIRWALLEX_API_KEY (sandbox)"
prompted "$APP/AIRWALLEX_WEBHOOK_SECRET" "AIRWALLEX_WEBHOOK_SECRET (sandbox)"
add "$APP/DATABASE_URL" SecureString built
add "$MIG/MIGRATION_DATABASE_URL" SecureString built
generated "$DB/APP_PASSWORD"
generated "$DB/OWNER_PASSWORD"

# ------------------------------------------------------------------- what exists already -------------------------------------------------
# Names only (describe-parameters never returns a value).
listed_names() {
  aws ssm describe-parameters --region "$REGION" --parameter-filters "Key=Path,Option=Recursive,Values=$1" \
    --query 'Parameters[].Name' --output text | tr '\t' '\n' | sed '/^None$/d;/^$/d' | sort
}
existing="$(listed_names "$ROOT")" || fail "Could not list the existing parameters (this user needs ssm:DescribeParameters)."
for name in $existing; do EXISTS[$name]=1; done
unset existing

to_write=0
skipping=0
for name in "${NAMES[@]}"; do
  if [ -n "${EXISTS[$name]-}" ] && [ "$OVERWRITE" != true ]; then
    RESULT[$name]=skipped
    skipping=$((skipping + 1))
  else
    WRITE[$name]=1
    to_write=$((to_write + 1))
  fi
done

# A role password and the URL built from it are written together or not at all, or the URL would carry a password the role lacks.
pair_check() {
  local password="$1" url="$2" a=0 b=0
  if [ -n "${WRITE[$password]-}" ]; then a=1; fi
  if [ -n "${WRITE[$url]-}" ]; then b=1; fi
  [ "$a" = "$b" ] || fail "$password and $url must be created together, and only one of them exists. Delete the existing one in the console, or run again with --overwrite to replace both."
}
pair_check "$DB/APP_PASSWORD" "$APP/DATABASE_URL"
pair_check "$DB/OWNER_PASSWORD" "$MIG/MIGRATION_DATABASE_URL"

if [ "$OVERWRITE" = true ] && { [ -n "${EXISTS[$DB/APP_PASSWORD]-}" ] || [ -n "${EXISTS[$DB/OWNER_PASSWORD]-}" ]; }; then
  echo "--overwrite generates NEW database role passwords. If deploy/db/01-roles-and-database.sql has already created the roles, they keep" >&2
  echo "the old passwords and the API cannot connect until each role is changed (ALTER ROLE ... PASSWORD) to the new one." >&2
  read -r -p "Type yes to replace them: " answer
  [ "$answer" = yes ] || fail "Nothing was written."
fi

echo "Region $REGION. Parameters to write: $to_write; already there and left alone: $skipping."
if [ "$USE_ALLOWLIST" != true ]; then
  echo "No EMAIL_ALLOWED_RECIPIENTS: staging will email every address except reserved test domains (.test, .local, example.com...)."
fi

# ------------------------------------------------------------------- values ---------------------------------------------------------------
check_secret() {  # $1 = parameter name, $2 = value. Sets REASON (never the value) and returns 1 when refused.
  local name="$1" value="$2"
  REASON=""
  if [ -z "$value" ]; then REASON="it is empty."; return 1; fi
  case "$value" in *"'"*) REASON="it contains a single quote."; return 1 ;; esac
  case "$value" in *$'\r'* | *$'\n'*) REASON="it contains a line break."; return 1 ;; esac
  case "${name##*/}" in
    FIELD_ENCRYPTION_KEYS)
      if REASON="$(printf '%s\n' "$value" | python3 -c "$PY_KEYS" keys 2>&1 >/dev/null)"; then return 0; fi
      return 1 ;;
    BLIND_INDEX_KEY)
      if REASON="$(printf '%s\n%s' "${VALUE[$APP/FIELD_ENCRYPTION_KEYS]-}" "$value" | python3 -c "$PY_KEYS" blind 2>&1 >/dev/null)"; then return 0; fi
      return 1 ;;
    RESEND_API_KEY)
      case "$value" in re_*) ;; *) REASON="a Resend API key starts with re_."; return 1 ;; esac ;;
  esac
  case "$value" in *[[:space:]]*) REASON="it contains a space."; return 1 ;; esac
  return 0
}

prompts=0
for name in "${NAMES[@]}"; do
  if [ "${HOW[$name]}" = prompted ] && [ -n "${WRITE[$name]-}" ]; then prompts=$((prompts + 1)); fi
done
if [ "$prompts" -gt 0 ]; then
  echo "$prompts values to paste. Nothing you type is shown; press Enter after each."
fi
for name in "${NAMES[@]}"; do
  [ "${HOW[$name]}" = prompted ] && [ -n "${WRITE[$name]-}" ] || continue
  while :; do
    IFS= read -rs -p "${LABEL[$name]}: " INPUT || fail "No input."
    echo >&2
    INPUT="$(trim "$INPUT")"
    if check_secret "$name" "$INPUT"; then
      VALUE[$name]="$INPUT"
      break
    fi
    echo "  Not accepted: $REASON Paste it again (Ctrl-C stops)." >&2
  done
  INPUT=""
done

for name in "${NAMES[@]}"; do
  if [ "${HOW[$name]}" = generated ] && [ -n "${WRITE[$name]-}" ]; then
    VALUE[$name]="$(openssl rand -hex 48)"
  fi
done
if [ -n "${WRITE[$APP/DATABASE_URL]-}" ]; then
  VALUE[$APP/DATABASE_URL]="postgresql://bricketx_app:${VALUE[$DB/APP_PASSWORD]}@$RDS_ENDPOINT:5432/$DB_NAME?sslmode=verify-full"
fi
if [ -n "${WRITE[$MIG/MIGRATION_DATABASE_URL]-}" ]; then
  VALUE[$MIG/MIGRATION_DATABASE_URL]="postgresql://bricketx_owner:${VALUE[$DB/OWNER_PASSWORD]}@$RDS_ENDPOINT:5432/$DB_NAME?sslmode=require"
fi

# Every value about to be written, whatever its source, is one fetch-ssm-env.sh can hold.
for name in "${NAMES[@]}"; do
  [ -n "${WRITE[$name]-}" ] || continue
  value="${VALUE[$name]-}"
  case "$value" in
    "") fail "$name has no value." ;;
    *"'"* | *$'\r'* | *$'\n'*) fail "$name contains a single quote or a line break." ;;
  esac
done
unset value

# ------------------------------------------------------------------- write ----------------------------------------------------------------
put_parameter() {
  local name="$1" out code
  # printf is a shell builtin, so the value is on a pipe only, never in a command line. stderr is dropped: only the code is shown.
  if out="$(printf '%s\n%s\n%s\n%s' "$name" "${PTYPE[$name]}" "$OVERWRITE" "${VALUE[$name]}" | python3 -c "$PY_PUT" "$REGION" 2>/dev/null)" \
    && [ "$out" = OK ]; then
    if [ -n "${EXISTS[$name]-}" ]; then RESULT[$name]=overwritten; else RESULT[$name]=created; fi
  else
    # Only the error code is shown: AWS error text is never printed, in case it repeats part of a request.
    code="${out%%$'\n'*}"
    case "$code" in *[!A-Za-z0-9]*) code="" ;; esac
    if [ "$code" = ParameterAlreadyExists ]; then
      RESULT[$name]=skipped
    else
      RESULT[$name]="FAILED (${code:-unknown error})"
      FAILED=true
    fi
  fi
}

# The role passwords first: a URL is written only if its password was.
for pair in "$DB/APP_PASSWORD $APP/DATABASE_URL" "$DB/OWNER_PASSWORD $MIG/MIGRATION_DATABASE_URL"; do
  password="${pair%% *}"
  url="${pair##* }"
  [ -n "${WRITE[$password]-}" ] || continue
  put_parameter "$password"
  case "${RESULT[$password]}" in
    created | overwritten) put_parameter "$url" ;;
    *) RESULT[$url]="not written (its password was not)"; FAILED=true ;;
  esac
done
for name in "${NAMES[@]}"; do
  [ -n "${WRITE[$name]-}" ] && [ -z "${RESULT[$name]-}" ] || continue
  put_parameter "$name"
done
unset VALUE

# ------------------------------------------------------------------- report ---------------------------------------------------------------
echo
printf '%-50s %-13s %s\n' PARAMETER TYPE RESULT
for name in "${NAMES[@]}"; do
  printf '%-50s %-13s %s\n' "$name" "${PTYPE[$name]}" "${RESULT[$name]-not written}"
done

# What fetch-ssm-env.sh will write: every parameter under each path. Anything there this script does not know (or a missing one) is named.
echo
for path in "$APP" "$MIG" "$DB"; do
  expected="$(for name in "${NAMES[@]}"; do case "$name" in "$path"/*) echo "$name" ;; esac; done | sort)"
  found="$(listed_names "$path")" || fail "Could not list $path to check it."
  n_expected="$(printf '%s\n' "$expected" | sed '/^$/d' | wc -l | tr -d ' ')"
  n_found="$(printf '%s\n' "$found" | sed '/^$/d' | wc -l | tr -d ' ')"
  missing="$(comm -23 <(printf '%s\n' "$expected") <(printf '%s\n' "$found") | sed '/^$/d')"
  extra="$(comm -13 <(printf '%s\n' "$expected") <(printf '%s\n' "$found") | sed '/^$/d')"
  if [ -z "$missing" ] && [ -z "$extra" ]; then
    echo "$path: $n_found parameters, as expected ($n_expected). fetch-ssm-env.sh will write $n_found variables."
  else
    FAILED=true
    echo "$path: $n_found parameters, expected $n_expected."
    if [ -n "$missing" ]; then printf '  missing: %s\n' $missing; fi
    if [ -n "$extra" ]; then printf '  not from this script (fetch-ssm-env.sh would write it too): %s\n' $extra; fi
  fi
done

cat <<EOF

Next, on the host (Session Manager, as ubuntu, in /opt/bricketx/bricketx-portal-backend; deploy/README.md):

1. The env files for the API, the worker and migrate:

sudo sh -c 'for p in app migrate; do f=/etc/bricketx/staging.env; [ \$p = app ] || f=/etc/bricketx/staging-\$p.env; AWS_REGION=$REGION deploy/fetch-ssm-env.sh $ROOT/\$p \$f; done'

2. The database roles: the two role passwords into a temporary root-only file, psql as the RDS master user (it asks for that
   password), then the file is deleted whatever happened:

sudo sh -c 'AWS_REGION=$REGION deploy/fetch-ssm-env.sh $DB /etc/bricketx/staging-db.env && set -a && . /etc/bricketx/staging-db.env && set +a && docker run --rm -it -e OWNER_PASSWORD -e APP_PASSWORD -v "\$(pwd)/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=$RDS_ENDPOINT dbname=postgres user=<master-user> sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/01-roles-and-database.sql; rc=\$?; rm -f /etc/bricketx/staging-db.env; exit \$rc'

Then delete this script from CloudShell: rm ~/ssm-put-staging.sh
EOF

if [ "$FAILED" = true ]; then
  echo
  echo "Something above was not written or does not match. Fix it, then run again (existing parameters are left alone)." >&2
  exit 1
fi
