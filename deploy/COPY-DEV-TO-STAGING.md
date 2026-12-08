# Copying the development data to staging (one time)

Staging starts as a **one-time copy of the local development database** (all test data) plus the **development MinIO files**, instead
of `seed-staging`. The copy goes one way, once: development → staging. Placeholders are in `<angle brackets>`.

- **Windows** commands run in PowerShell on your machine.
- **Host** commands run on the EC2 instance in a **Session Manager** shell in the browser (EC2 console → the instance → Connect →
  Session Manager), always as the `ubuntu` user, from the backend checkout, with `deploy/README.md`'s `dc` and `as_owner` shorthands
  defined:

```bash
sudo -iu ubuntu
```

```bash
cd /opt/bricketx/bricketx-portal-backend
```

  The host has no key pair and no open port 22. The dump reaches it through the staging S3 bucket (steps 6 and 7), never by copying
  files to it directly. Session Manager ends an idle session after 20 minutes by default: open a new one and run the two commands above.

Nothing here prints a secret. Where a password is needed, the tool prompts for it; never type one on a command line.

## What you need

- **Windows**: the PostgreSQL 18 client tools (`C:\Program Files\PostgreSQL\18\bin`), Node and npm, git (with **Git Bash**, used for step 12),
  the **AWS CLI v2**, and [`rclone`](https://rclone.org) (MinIO's `mc` is archived and no longer downloadable). Install it once, then
  check it in a **new** Git Bash window so it finds the new `PATH`:

```powershell
winget install --id Rclone.Rclone -e
```

```bash
rclone version
```
- **Host**: what `deploy/README.md` "Server setup" installs (Docker with the Compose plugin, git, python3, the AWS CLI v2). `psql` and
  `pg_restore` run from the `postgres:18-alpine` image, so no PostgreSQL client is needed there.
- **RDS** PostgreSQL **18 or newer**: a dump made by PostgreSQL 18 does not restore into an older server.
- **A temporary AWS access key** for the transfer (step 5), deleted at the end (step 14).

## Rules

- **Never point local development at staging.** No staging `DATABASE_URL`, `REDIS_PASSWORD`, bucket or key goes into your `.env`, ever; no
  tunnel or port forwarding to RDS or the host's Redis container from your machine (Session Manager port forwarding included). RDS is
  reachable only from the EC2 host, Redis only from the api and worker containers' network. The dev scripts refuse any database but the local `bricketx_portal_dev` (`scripts/lib/localDbGuard.ts`). Never
  restore staging back into development.
- **Keys: the one exception to fresh secrets.** Staging uses development's `FIELD_ENCRYPTION_KEYS` and `BLIND_INDEX_KEY`, the **whole**
  value of each (every key id in it), or names, tax ids, bank details and TOTP secrets cannot be decrypted. Everything else is new for
  staging: `JWT_ACCESS_SECRET`, `OTP_HMAC_SECRET`, `EMAIL_UNSUBSCRIBE_SECRET`, `DOCS_PASSWORD`, both database passwords,
  `REDIS_PASSWORD`, `RESEND_API_KEY`, `AIRWALLEX_CLIENT_ID` / `AIRWALLEX_API_KEY` / `AIRWALLEX_WEBHOOK_SECRET` (`openssl rand -hex 48` for
  each generated one). Production gets fresh keys of its own and never this data.
- **Staging emails everyone, like production** (no `EMAIL_ALLOWED_RECIPIENTS`), and the copied database holds development's addresses.
  Reserved test domains (`.test`, `.local`, `.localhost`, `.invalid`, `.example`, `example.com`/`.net`/`.org`) are never emailed: a
  notification for one is marked skipped. **Every other address in the copy WILL receive staging emails**, so development's data must
  hold only team or test mailboxes outside those domains. Development's data was checked: 54 addresses at reserved domains, the rest
  team test mailboxes. Check again before a later copy if new accounts were added.
- The dump holds test personal data and password hashes. It lives in the bucket only between steps 6 and 11, and every version of it is
  deleted there (the bucket keeps old versions); the copies on the host and on Windows go in step 11 too.

## What the new secrets change (expected, not a fault)

- Every session ends (new JWT secret, and the reset in step 9 bumps every account's session version). Passwords still work (no secret
  in their hash).
- Admin authenticator apps still work (the TOTP secrets are encrypted with the copied keys). **MFA recovery codes do not** (keyed with
  `OTP_HMAC_SECRET`): an admin who loses their authenticator needs the super admin to reset their MFA.
- Unsubscribe links in old development emails, and any bank-change code waiting in development, do not work on staging.
- Development's accounts come across as they are, the super admin included: **do not run `bootstrap-super-admin` or `seed-staging`**.

## Windows: before the dump

1. Development is at the commit staging will run, with every migration applied. Note the commit; the staging image is built from it
   (or from a later commit with the **same** `prisma/migrations`):

```powershell
git rev-parse --short HEAD
```

```powershell
npx prisma migrate status
```

   It must say the database schema is up to date.

2. The development keys open the development data (read-only; counts only). Every line `FAIL 0`, ending in `OK`:

```powershell
npm run staging:verify-decrypt
```

3. Nothing is queued to send. An outbound refund waiting to send (approved, not sent) would be sent by staging's worker, so
   `03-after-dev-copy.sql` refuses to run while one exists: send, fail or cancel it in development first.

4. Put the two keys into SSM **through the AWS console** (Systems Manager → Parameter Store, region `ap-south-1`), so the values never
   pass through a shell: open `.env` in an editor, copy the whole value after `FIELD_ENCRYPTION_KEYS=` into a SecureString
   `/bricketx/staging/app/FIELD_ENCRYPTION_KEYS`, and the value after `BLIND_INDEX_KEY=` into `/bricketx/staging/app/BLIND_INDEX_KEY`
   (no surrounding quotes). Step 10 checks they arrived. (Or let `deploy/ssm-put-staging.sh` ask for the two keys: `deploy/README.md`,
   "Create the SSM parameters"; it leaves alone any parameter already there.)

5. **The temporary transfer key.** In the IAM console, create a user (e.g. `bricketx-staging-transfer`) with no console access and
   exactly this inline policy, then an access key for it. It reaches this one bucket and nothing else:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "StagingBucket",
         "Effect": "Allow",
         "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
         "Resource": "arn:aws:s3:::<staging-bucket>"
       },
       {
         "Sid": "StagingBucketObjects",
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
         "Resource": "arn:aws:s3:::<staging-bucket>/*"
       }
     ]
   }
   ```

   This assumes the bucket's default encryption is SSE-S3 (`deploy/README.md`). With a KMS key instead, the key also needs
   `kms:GenerateDataKey` and `kms:Decrypt` on it. Store the key in its own profile; this prompts for the key id and secret (answer region
   `ap-south-1`), so neither is typed on a command line:

```powershell
aws configure --profile bricketx-transfer
```

## Windows: the database dump

6. Note the client version (the RDS server must be this major or newer). Then the dump: custom format, without owners or privileges
   (host, port and user are those of your `.env` `DATABASE_URL`; it prompts for the password):

```powershell
& "C:\Program Files\PostgreSQL\18\bin\pg_dump.exe" --version
```

```powershell
& "C:\Program Files\PostgreSQL\18\bin\pg_dump.exe" --format=custom --no-owner --no-privileges --host=localhost --port=5432 --username=<dev-db-user> --dbname=bricketx_portal_dev --password --file="$env:USERPROFILE\bricketx-dev.dump"
```

   A quick look (the number of tables with data; no data is shown):

```powershell
& "C:\Program Files\PostgreSQL\18\bin\pg_restore.exe" --list "$env:USERPROFILE\bricketx-dev.dump" | Select-String "TABLE DATA" | Measure-Object | Select-Object Count
```

   Upload it to the staging bucket, under `_transfer/` (nothing in the app reads or lists that prefix):

```powershell
aws s3 cp "$env:USERPROFILE\bricketx-dev.dump" s3://<staging-bucket>/_transfer/bricketx-dev.dump --profile bricketx-transfer
```

## Host: the restore

7. Stop the api and the worker (nothing may run against the database during the restore), and build the image from the commit of step 1:

```bash
dc stop api worker
```

   The commit comes over HTTPS with the read-only GitHub token, typed at a silent prompt and unset straight after (`deploy/README.md`,
   "Repositories, certificates, settings"; fetch the branch that holds the commit, normally `main`):

```bash
read -rs -p "GitHub token (read-only): " GH_TOKEN && echo
```

```bash
git fetch "https://x-access-token:${GH_TOKEN}@github.com/MuhammadMaaz2001/bricketx-portal-backend.git" main; unset GH_TOKEN
```

```bash
git checkout <commit-from-step-1> && export API_TAG=$(git rev-parse --short HEAD) && dc build api && sudo docker builder prune -f && sudo docker image prune -f
```

   (The build needs about 2 GB and swaps; `deploy/README.md` "Building elsewhere" if it is too much for the host.)

   (That leaves the checkout on a detached commit: `git checkout main` before the next release's fetch and merge.)

   The dump, from the bucket, with the instance role (no key), into a folder only `ubuntu` can read:

```bash
install -d -m 700 /tmp/bx && aws s3 cp s3://<staging-bucket>/_transfer/bricketx-dev.dump /tmp/bx/bricketx-dev.dump --region ap-south-1
```

   **An empty database.** If `bricketx_portal_staging` was never created, run `db/01-roles-and-database.sql` as in `deploy/README.md`.
   If it exists (an earlier migrate or seed), recreate it empty, as the master user (prompts for the master password; **destroys it**):

```bash
sudo docker run --rm -it -v "$PWD/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=<rds-endpoint> dbname=postgres user=<master-user> sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/recreate-empty-database.sql
```

   The restore list, without the extension entries (the extension already exists, created by the master user; the owner role may not
   create or comment on it):

```bash
sudo docker run --rm -v /tmp/bx:/dump postgres:18-alpine sh -c 'pg_restore --list /dump/bricketx-dev.dump | grep -v -e " EXTENSION - " -e "COMMENT - EXTENSION" > /dump/restore.list'
```

   The restore, **as the owner role** (its password read from SSM by `deploy/README.md`'s `as_owner` shorthand), in one transaction
   that stops at the first error:

```bash
as_owner docker run --rm -it -e PGPASSWORD -v /tmp/bx:/dump:ro -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine pg_restore --no-owner --no-privileges --single-transaction --exit-on-error --use-list=/dump/restore.list --dbname="host=<rds-endpoint> dbname=bricketx_portal_staging user=bricketx_owner sslmode=verify-full sslrootcert=/rds-ca.pem" /dump/bricketx-dev.dump
```

   Every object is now the owner's. The app role's grants, and the REVOKE on `audit_logs`, `ledger_transactions`, `ledger_postings` and
   `_prisma_migrations`:

```bash
as_owner docker run --rm -it -e PGPASSWORD -v "$PWD/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=<rds-endpoint> dbname=bricketx_portal_staging user=bricketx_owner sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/02-app-privileges.sql
```

8. **Migrations: staging must be up to date.**

```bash
dc run --rm migrate migrate-status
```

   - "Database schema is up to date": go on.
   - Migrations not yet applied (the image is newer than the dump): `dc run --rm migrate`, then the `02-app-privileges.sql` command
     again, then this check again.
   - A migration in the database that the image does not have: the image is from the wrong commit. Build the commit of step 1.

9. **Reset what development left behind** (`db/03-after-dev-copy.sql`; read it first). One transaction; it refuses any database but
   `bricketx_portal_staging`, and refuses while an outbound refund is queued (step 3). It ends every session, revokes unused admin
   invitation and package preview links, marks every unsent email and pending digest as not sent (`skipped` / `failed`, "copied from the
   development database"), and puts payout, withdrawal and commission sending back to the production default (**off**). It prints what is
   left (all 0 but queued outbound payouts, which wait while sending is off). As the owner (`as_owner`):

```bash
as_owner docker run --rm -it -e PGPASSWORD -v "$PWD/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=<rds-endpoint> dbname=bricketx_portal_staging user=bricketx_owner sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/03-after-dev-copy.sql
```

10. **The keys open the copy.** Check step 4's parameters are there (names only), fetch the env files again, then the read-only
    decryption check. Every line `FAIL 0`, ending in `OK`; anything else, stop and check the two keys in SSM:

```bash
aws ssm get-parameters-by-path --region ap-south-1 --path /bricketx/staging/app --query "Parameters[].Name" --output text
```

```bash
sudo sh -c 'for p in app migrate; do f=/etc/bricketx/staging.env; [ $p = app ] || f=/etc/bricketx/staging-$p.env; AWS_REGION=ap-south-1 deploy/fetch-ssm-env.sh /bricketx/staging/$p $f; done'
```

```bash
dc run --rm api verify-decrypt
```

    Redis: if this staging ran before the copy, its Redis still holds that run's sessions and queued jobs. With the api and worker
    stopped, empty it. The password is read inside the container, from its own environment, never typed or printed (it prints `OK`):

```bash
dc exec redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli FLUSHALL'
```

    (The `redis` container must be running: `dc up -d redis` starts it alone.)

11. **Remove the dump everywhere.** The bucket has versioning on, so a plain delete would only add a delete marker and keep the dump.
    On Windows, delete **every version and delete marker** under `_transfer/` (each line printed is a key and a version id, no data):

```powershell
$v = aws s3api list-object-versions --bucket <staging-bucket> --prefix _transfer/ --profile bricketx-transfer --output json | ConvertFrom-Json
```

```powershell
foreach ($o in @($v.Versions) + @($v.DeleteMarkers) | Where-Object { $_ }) { aws s3api delete-object --bucket <staging-bucket> --key $o.Key --version-id $o.VersionId --profile bricketx-transfer | Out-Null; "deleted $($o.Key) $($o.VersionId)" }
```

    Then confirm nothing is left under the prefix. It must print `"versions": null` and `"deleteMarkers": null`; anything else, run the
    two commands above again:

```powershell
aws s3api list-object-versions --bucket <staging-bucket> --prefix _transfer/ --profile bricketx-transfer --query "{versions: Versions[].VersionId, deleteMarkers: DeleteMarkers[].VersionId}"
```

    Then the host's copy (Session Manager) and the local one (Windows):

```bash
rm -rf /tmp/bx
```

```powershell
Remove-Item "$env:USERPROFILE\bricketx-dev.dump"
```

## Windows: the files (MinIO → S3)

12. Copy **only** the development bucket (`S3_BUCKET_NAME` in `.env`; never the test bucket) to the staging bucket, keeping every object
    key, its bytes and its `Content-Type`, with `rclone` and the transfer key of step 5. This step runs in **Git Bash, from the backend
    folder**, with development's MinIO running. The app reads each stored `Content-Type` back (an upload is checked against it, a download
    is served with it) and some records hold a SHA-256 of a stored file, so the key, the bytes and the type must all survive.

    No `rclone.conf` is written: both sides are defined by `RCLONE_CONFIG_<NAME>_*` environment variables that live only in this
    Git Bash window. MinIO's keys are read from `.env` into those variables and never printed. Any `AWS_ACCESS_KEY_ID` /
    `AWS_SECRET_ACCESS_KEY` in the shell is unset first, because they outrank a profile: the staging side must use only the
    `bricketx-transfer` profile. Put the staging bucket's name in `STG_BUCKET` first. Then check that the three lines it prints are the
    development bucket, MinIO's local address and the staging bucket:

```bash
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
envval() { grep -m1 "^$1=" .env | cut -d= -f2- | tr -d '\r"' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }
DEV_BUCKET=$(envval S3_BUCKET_NAME)
STG_BUCKET="<staging-bucket>"
export RCLONE_CONFIG_DEV_TYPE=s3 RCLONE_CONFIG_DEV_PROVIDER=Minio RCLONE_CONFIG_DEV_FORCE_PATH_STYLE=true
export RCLONE_CONFIG_DEV_ENDPOINT=$(envval S3_ENDPOINT) RCLONE_CONFIG_DEV_REGION=$(envval AWS_REGION)
export RCLONE_CONFIG_DEV_ACCESS_KEY_ID=$(envval AWS_ACCESS_KEY_ID) RCLONE_CONFIG_DEV_SECRET_ACCESS_KEY=$(envval AWS_SECRET_ACCESS_KEY)
export RCLONE_CONFIG_STG_TYPE=s3 RCLONE_CONFIG_STG_PROVIDER=AWS RCLONE_CONFIG_STG_ENV_AUTH=true RCLONE_CONFIG_STG_REGION=ap-south-1 RCLONE_CONFIG_STG_NO_CHECK_BUCKET=true
export AWS_PROFILE=bricketx-transfer
echo "from bucket: $DEV_BUCKET   at: $RCLONE_CONFIG_DEV_ENDPOINT   to bucket: $STG_BUCKET"
```

    The transfer key can only list, read, write and delete in the staging bucket (no bucket-level calls), hence `NO_CHECK_BUCKET`. Use
    `rclone copy`, never `rclone sync` (`sync` deletes whatever the destination holds that the source does not). A dry run first lists
    only the object names it would copy:

```bash
rclone copy "DEV:$DEV_BUCKET" "STG:$STG_BUCKET" --metadata --dry-run -v
```

    Then the copy. `--metadata` carries `Content-Type` and any other object metadata across. Running it again skips what is already
    there (add `--ignore-times` to force a fresh copy of everything):

```bash
rclone copy "DEV:$DEV_BUCKET" "STG:$STG_BUCKET" --metadata --transfers 8 --progress
```

    Both sides should then show the same `Total objects` and `Total size` (the transfer key sees only this bucket, so always name it;
    `_transfer/` is excluded in case anything of step 6 is left):

```bash
rclone size "DEV:$DEV_BUCKET"
```

```bash
rclone size "STG:$STG_BUCKET" --exclude "_transfer/**"
```

    Compare every object's key and `Content-Type` (names only, no contents). `diff` prints a line for every difference; when there are
    none it says "all keys and Content-Types match". The last command shows five sample lines from staging:

```bash
rclone lsf -R --files-only --format "mp" --separator "|" "DEV:$DEV_BUCKET" | tr -d '\r' | LC_ALL=C sort > /tmp/dev.types
rclone lsf -R --files-only --format "mp" --separator "|" --exclude "_transfer/**" "STG:$STG_BUCKET" | tr -d '\r' | LC_ALL=C sort > /tmp/stg.types
diff /tmp/dev.types /tmp/stg.types && echo "all keys and Content-Types match"
shuf -n 5 /tmp/stg.types
rm /tmp/dev.types /tmp/stg.types
```

    Optionally, the strongest check, which reads every object on both sides through this machine and compares the bytes (slower):

```bash
rclone check "DEV:$DEV_BUCKET" "STG:$STG_BUCKET" --download --exclude "_transfer/**"
```

    The database stores object keys only, never the bucket name, so nothing in it changes. (Rich-text images also keep an old MinIO
    link beside their key; it is replaced with a fresh staging link every time the content is read.)

## Host: start

13. Start and check:

```bash
dc up -d api worker
```

```bash
curl -fsS "$(sudo grep -oP "^API_PUBLIC_URL='\K[^']+" /etc/bricketx/staging.env)/health"
```

```bash
dc logs --tail=200 api worker
```

    Sign in to admin-web as a development admin (password and authenticator as in development) and open a KYC document and a statement:
    that proves the keys, the grants and the files together.

## Windows: tidy up

14. Clear rclone's variables, then remove the transfer key: in the IAM console, delete the access key and the
    `bricketx-staging-transfer` user; on Windows, delete the `[bricketx-transfer]` section from `%USERPROFILE%\.aws\credentials` and
    the `[profile bricketx-transfer]` section from `%USERPROFILE%\.aws\config` (open them in an editor; never print them). rclone left
    no config file; closing the Git Bash window of step 12 also clears these, but unset them if it stays open. In that window:

```bash
unset RCLONE_CONFIG_DEV_TYPE RCLONE_CONFIG_DEV_PROVIDER RCLONE_CONFIG_DEV_FORCE_PATH_STYLE RCLONE_CONFIG_DEV_ENDPOINT RCLONE_CONFIG_DEV_REGION RCLONE_CONFIG_DEV_ACCESS_KEY_ID RCLONE_CONFIG_DEV_SECRET_ACCESS_KEY RCLONE_CONFIG_STG_TYPE RCLONE_CONFIG_STG_PROVIDER RCLONE_CONFIG_STG_ENV_AUTH RCLONE_CONFIG_STG_REGION RCLONE_CONFIG_STG_NO_CHECK_BUCKET AWS_PROFILE DEV_BUCKET STG_BUCKET; unset -f envval
```

    Optionally remove rclone itself, and check that it left no config folder (the second command should print `False`):

```powershell
winget uninstall --id Rclone.Rclone -e
```

```powershell
Test-Path "$env:APPDATA\rclone"
```

    Then the IAM and `.aws` clean-up:

```powershell
notepad "$env:USERPROFILE\.aws\credentials"
```

```powershell
notepad "$env:USERPROFILE\.aws\config"
```

## What to expect afterwards

- The worker carries on whatever development left mid-way exactly as the app would (a published profit period not yet fully accrued is
  accrued, a missing investor document is written, a statement batch waiting for approval still waits). Its emails go to every
  address in the copy except those at reserved test domains.
- Payout, withdrawal and commission sending is **off** until the super admin turns it on in admin-web. Refunds that development's
  Airwallex sandbox had accepted (`submitted`) stay that way: staging's sandbox never sends their settlement.
- If staging's Airwallex sandbox is a different account from development's, the daily reverse reconciliation reports development's
  deposits as not found there, and payments admins are told once each.
- Statements and confirmations already generated in development print the support address development had then; they are immutable.
