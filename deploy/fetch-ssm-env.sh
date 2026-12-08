#!/bin/sh
# Writes the parameters under one SSM Parameter Store path to an environment file Docker Compose reads, using the EC2 instance role
# (no keys). Each parameter's last path segment is the variable name: /bricketx/staging/app/DATABASE_URL -> DATABASE_URL.
# Values are written single-quoted, so Compose takes them literally; the file is created mode 600 and replaced atomically.
# Never prints a value.
#
# Usage: AWS_REGION=<region> deploy/fetch-ssm-env.sh <ssm-path> <output-file>
#   deploy/fetch-ssm-env.sh /bricketx/staging/app     /etc/bricketx/staging.env
#   deploy/fetch-ssm-env.sh /bricketx/staging/migrate /etc/bricketx/staging-migrate.env
#   deploy/fetch-ssm-env.sh /bricketx/staging/seed    /etc/bricketx/staging-seed.env
set -eu

path="${1:?usage: fetch-ssm-env.sh <ssm-path> <output-file>}"
out="${2:?usage: fetch-ssm-env.sh <ssm-path> <output-file>}"
# The region the parameters live in: required, never guessed (a wrong default reads another region's parameters, or none).
region="${AWS_REGION:?set AWS_REGION to the region of the SSM parameters, e.g. AWS_REGION=ap-south-1}"

umask 077
tmp="$(mktemp "$(dirname "$out")/.env.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

aws ssm get-parameters-by-path --region "$region" --path "$path" --recursive --with-decryption --output json \
  | python3 -c '
import json, re, sys
NL, CR, QUOTE = chr(10), chr(13), chr(39)
lines, names = [], []
for p in json.load(sys.stdin).get("Parameters", []):
    full, value = p["Name"], p["Value"]
    name = full.rsplit("/", 1)[-1]
    if not re.fullmatch("[A-Z][A-Z0-9_]*", name):
        sys.exit("Refusing parameter " + full + ": its last segment is not an environment variable name.")
    if QUOTE in value or NL in value or CR in value:
        sys.exit("Refusing parameter " + full + ": its value contains a single quote or a line break.")
    lines.append(name + "=" + QUOTE + value + QUOTE)
    names.append(name)
if not lines:
    sys.exit("No parameters found under that path.")
sys.stdout.write(NL.join(lines) + NL)
sys.stderr.write("Wrote " + str(len(names)) + " variables: " + ", ".join(sorted(names)) + NL)
' > "$tmp"

chmod 600 "$tmp"
mv "$tmp" "$out"
trap - EXIT
