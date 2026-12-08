# Investment Portal staging deployment

One EC2 host (t3.small: 2 vCPU, 2 GB RAM and a 4 GB swap file; Ubuntu 24.04, Docker + Docker Compose) in `ap-south-1` (Asia Pacific,
Mumbai) runs everything that is code, and Redis; AWS runs the database and the files.

| On the host (`docker-compose.staging.yml`) | What it is |
| --- | --- |
| `api` | the HTTP API (`bricketx-api` image, command `api`), port 4000 inside the Docker network only |
| `worker` | every background job: notifications and the 04:00 UTC admin digest, payment checks, profit accrual, payout batch build, maturity pass, statements, statement batches, reports, the outbound payment sweeper (same image, command `worker`) |
| `investor-web`, `admin-web`, `agent-web` | the three Next.js portals, built from their own repositories |
| `caddy` | HTTPS for all four hostnames (Let's Encrypt), the only service with published ports (80, 443) |
| `redis` | Redis 7.4: sessions, codes, rate limits, BullMQ queues. No published port, on a network only `api`, `worker` and the one-off commands join; password (`REDIS_PASSWORD`), append-only file in the `redis-data` volume, `maxmemory-policy noeviction` |
| `migrate`, `seed-reference`, `seed-staging` | one-off commands (`run --rm`), never left running |

| AWS service | Used for |
| --- | --- |
| RDS PostgreSQL 18 (db.t4g.micro) | the database: owner role for migrations, app role for the API and worker (`db/`) |
| S3 | every file (KYC documents, agreements, statements, reports, package media) through the instance role |
| SSM Parameter Store | every setting, as environment variables (`fetch-ssm-env.sh`) |
| Resend | email, from the verified `your-domain.example` domain |

Every URL and origin comes from the environment, so moving from `sslip.io` names to subdomains of `your-domain.example` is a change of
four parameters plus a rebuild of the portals (their API and storage origins are baked in when they are built). The full list of settings,
with placeholders, is `../.env.staging.example`.

## Before the first deploy (AWS, once)

Nothing in this repository creates AWS resources. These must exist:

- **EC2**: t3.small (x86_64), Ubuntu 24.04 LTS, with the tools in "Server setup" below. **No key pair and no SSH**: every host command
  runs in an AWS Systems Manager **Session Manager** shell in the browser (the Ubuntu AMI ships the SSM agent), as the `ubuntu` user
  (`sudo -iu ubuntu`). Security group: 80 and 443 from anywhere, nothing else inbound (port 22 closed).
  - **Root volume: 30 GB gp3**, not the AMI's 8 GB: it holds the 4 GB swap file, the images (kept per release for rolling back) and
    the build cache.
  - **CPU credit specification `standard`**, not unlimited: a long build that uses up the credits runs at the baseline (slower), never
    billed for surplus credits.
  - **Instance metadata hop limit 2** (`aws ec2 modify-instance-metadata-options --instance-id <id> --http-tokens required --http-put-response-hop-limit 2`):
    the containers reach the instance role through IMDSv2, one hop further than the host. With the default of 1, S3 calls fail with a
    credentials error.
  - **Instance role** with: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*` and `s3:ListBucket` on
    `arn:aws:s3:::<bucket>`; `ssm:GetParametersByPath` on `arn:aws:ssm:ap-south-1:<account>:parameter/bricketx/staging/*`; `kms:Decrypt`
    on the key the SecureString parameters use; and the AWS managed policy `AmazonSSMManagedInstanceCore` (Session Manager).
- **RDS PostgreSQL 18**, db.t4g.micro (the Free tier template), reachable only from the EC2 security group on 5432. Parameter group:
  `timezone = UTC`, `rds.force_ssl = 1`. Automated backups: 7 days if the account allows, otherwise 1.
- **No Redis service**: Redis is the `redis` container on the host (above).
- **S3 bucket** in `ap-south-1`: block all public access, default encryption on, versioning on, and this CORS configuration (browsers upload
  to presigned URLs directly; use the real portal URLs):

  ```json
  [
    {
      "AllowedMethods": ["PUT", "GET"],
      "AllowedOrigins": ["https://investor.<staging-host>", "https://admin.<staging-host>", "https://agent.<staging-host>"],
      "AllowedHeaders": ["content-type"],
      "MaxAgeSeconds": 3000
    }
  ]
  ```
- **SSM parameters**: one per variable in `../.env.staging.example`, under `/bricketx/staging/app/` and `/bricketx/staging/migrate/`
  (SecureString for every secret), plus the two database role passwords under `/bricketx/staging/db/`; `ssm-put-staging.sh` creates
  them all (below). Redis has one: `/bricketx/staging/app/REDIS_PASSWORD`; the compose file builds the API's Redis address from it.
  `/bricketx/staging/seed/` only for an empty start with the demo set ("First deploy"), not for a copy of development.
- **Airwallex sandbox**: webhook URL `<API_PUBLIC_URL>/aw-webhook`, its secret in `AIRWALLEX_WEBHOOK_SECRET`. (A deployment with no Airwallex
  at all leaves all four `AIRWALLEX_` variables unset: see "Running without Airwallex".)

The hostnames: with `sslip.io`, `api.203-0-113-10.sslip.io` resolves to `203.0.113.10` with no DNS setup. Use the instance's Elastic IP, so
the names survive a stop and start.

### Create the SSM parameters

`ssm-put-staging.sh` creates every parameter under `/bricketx/staging/app/`, `/migrate/` and `/db/` in one run, from AWS **CloudShell**
(signed in as your admin IAM user, region **Asia Pacific (Mumbai) `ap-south-1`**; it refuses any other). It needs nothing else from
the repository. **Before `db/01-roles-and-database.sql` has run**: it generates the two database role passwords, which that step then
reads from `/bricketx/staging/db/`.

- **Generated** (`openssl rand -hex 48`): the JWT, OTP and unsubscribe secrets, `REDIS_PASSWORD`, `DOCS_PASSWORD` and both role
  passwords; `DATABASE_URL` and `MIGRATION_DATABASE_URL` are built from those. **Pasted at hidden prompts**, checked by the API's own
  rules: development's `FIELD_ENCRYPTION_KEYS` and `BLIND_INDEX_KEY` (open its `.env` in an editor and copy each whole value),
  `RESEND_API_KEY`, and the three Airwallex sandbox values. Every other setting is fixed in the script, with the hosts, RDS endpoint and
  bucket at its top to review.
- **Not created**: `/bricketx/staging/seed/`, `COOKIE_DOMAIN` (unset is the same as empty: the refresh cookie stays on the API host),
  `EMAIL_ALLOWED_RECIPIENTS` unless you give one (staging emails everyone, like production), the S3 endpoint and keys, image tags.
- No value is shown, written to disk or put on a command line: each goes to boto3's `put_parameter` (CloudShell's `python3` has boto3;
  the script stops at the start if it cannot import it) on a pipe's standard input, Standard tier, the default `aws/ssm` key. A failed
  write shows only its short error code (such as `AccessDenied`). An existing parameter is left alone (listed as skipped) unless you run it
  with `--overwrite`; running it again only fills in what is missing.

1. Download `deploy/ssm-put-staging.sh` from your local checkout. In the AWS console (region Mumbai), open CloudShell, then **Actions →
   Upload file** and choose it; it lands in CloudShell's home folder.
2. Fill in the five `FILL-ME-IN` email settings at its top (`EMAIL_FROM`, `SUPPORT_EMAIL`, `SECURITY_ALERT_EMAILS`, `ACME_EMAIL`,
   `DOCS_USERNAME`) in CloudShell's copy, so the repository keeps the placeholders; it stops while one is left. Leave
   `EMAIL_ALLOWED_RECIPIENTS` as `FILL-ME-IN` (no allowlist: `/app` then holds 43 parameters). If you do give one, it must cover every
   `SECURITY_ALERT_EMAILS` address, and `/app` holds 44:

```bash
nano ~/ssm-put-staging.sh
```

3. Run it, and paste each value when asked (nothing is shown as you paste):

```bash
bash ~/ssm-put-staging.sh
```

   It prints each parameter's name, type and created/skipped, checks that `/app` (43; 44 with an allowlist), `/migrate` (1) and `/db` (2) hold exactly its
   parameters (what `fetch-ssm-env.sh` will write), and prints the host's next commands (the env files, then "The database roles").
4. Delete it from CloudShell (its home folder is kept between sessions):

```bash
rm ~/ssm-put-staging.sh
```

## Server setup (once)

Open a Session Manager shell on the instance (EC2 console → the instance → Connect → Session Manager) and become `ubuntu`; every host
command in these documents runs there:

```bash
sudo -iu ubuntu
```

### Memory: swap and kernel settings

2 GB is enough to run staging (about 0.7–1 GB in use) but not to build it: the API's type check alone needs about 2 GB, a portal's
build 1–2.5 GB. A 4 GB swap file covers the builds. `vm.swappiness=10` keeps the running services in RAM, swapping only under real
pressure; `vm.overcommit_memory=1` is Redis's own requirement (its background rewrite of the append-only file forks the process, and
without it the fork can fail).

```bash
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```

```bash
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

```bash
printf 'vm.swappiness=10\nvm.overcommit_memory=1\n' | sudo tee /etc/sysctl.d/99-bricketx.conf && sudo sysctl --system
```

Check: `free -h` shows about 4.0Gi of swap, and `swapon --show` lists `/swapfile` (both again after a reboot):

```bash
free -h && swapon --show
```

### Tools

A fresh Ubuntu 24.04 already has python3 (3.12, used by `fetch-ssm-env.sh`), curl, openssl and GNU grep/sed. `get.docker.com` installs
Docker Engine with the **Compose plugin** (`docker compose`) and Buildx; git you install. Missing: the **AWS CLI v2** (`fetch-ssm-env.sh`,
the S3 transfer in `COPY-DEV-TO-STAGING.md`), and `unzip` to install it:

```bash
sudo apt-get update && sudo apt-get install -y unzip
```

```bash
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscliv2.zip && unzip -q /tmp/awscliv2.zip -d /tmp && sudo /tmp/aws/install && rm -rf /tmp/aws /tmp/awscliv2.zip
```

```bash
aws --version && docker compose version && python3 --version && git --version
```

`postgresql-client` is not used: every `psql` and `pg_restore` here runs from the official `postgres` image (Ubuntu 24.04's client is
version 16, which cannot read a dump made by PostgreSQL 18).

### Repositories, certificates, settings

The four repositories side by side (the compose file builds the portals from `../../bricketx-portal-*-web`, relative to `deploy/`):

```bash
sudo mkdir -p /opt/bricketx /etc/bricketx && sudo chown "$USER" /opt/bricketx && sudo chmod 700 /etc/bricketx
```

**GitHub access is over HTTPS with a read-only token; the host holds no SSH or deploy key and no stored credential** (never set a git
`credential.helper` here). Create a **fine-grained personal access token** at GitHub → Settings → Developer settings → Personal access
tokens → Fine-grained tokens (`https://github.com/settings/personal-access-tokens/new`): resource owner `MuhammadMaaz2001`, only the
four repositories below, permission **Contents: Read-only**, expiry **90 days**. **It expires**: when a clone or pull says authentication
failed, create a new one the same way (and delete the old one there). Keep it in your password manager, not on the host.

The token is typed at a silent prompt (nothing echoed, nothing in shell history: the commands below name `${GH_TOKEN}`, never its value),
used once, and unset. Each clone's saved remote is reset to the plain URL, so `.git/config` never keeps it:

```bash
read -rs -p "GitHub token (read-only): " GH_TOKEN && echo
```

```bash
cd /opt/bricketx && for r in bricketx-portal-backend bricketx-portal-investor-web bricketx-portal-admin-web bricketx-portal-agent-web; do git clone "https://x-access-token:${GH_TOKEN}@github.com/MuhammadMaaz2001/$r.git" && git -C "$r" remote set-url origin "https://github.com/MuhammadMaaz2001/$r.git"; done; unset GH_TOKEN
```

Check that no token was saved (prints only file names, and must print nothing):

```bash
grep -rl "x-access-token" /opt/bricketx/*/.git
```

The RDS certificate authorities (for `sslmode=verify-full`), and the environment files from SSM (mode 600, values never printed):

```bash
sudo curl -fsSL https://truststore.pki.rds.amazonaws.com/ap-south-1/ap-south-1-bundle.pem -o /etc/bricketx/rds-ca.pem
```

```bash
cd /opt/bricketx/bricketx-portal-backend && sudo sh -c 'for p in app migrate; do f=/etc/bricketx/staging.env; [ $p = app ] || f=/etc/bricketx/staging-$p.env; AWS_REGION=ap-south-1 deploy/fetch-ssm-env.sh /bricketx/staging/$p $f; done'
```

An empty start with the demo set ("First deploy") also needs the seed file, from its own parameters (`/bricketx/staging/seed/`, which
`ssm-put-staging.sh` does not create):

```bash
sudo sh -c 'AWS_REGION=ap-south-1 deploy/fetch-ssm-env.sh /bricketx/staging/seed /etc/bricketx/staging-seed.env'
```

Every command below runs from `/opt/bricketx/bricketx-portal-backend` through this shorthand (put it in your shell profile). The env
files are root's, hence `sudo`, which keeps only the image tags of your environment:

```bash
dc() { sudo --preserve-env=API_TAG,INVESTOR_WEB_TAG,ADMIN_WEB_TAG,AGENT_WEB_TAG docker compose -f deploy/docker-compose.staging.yml --env-file /etc/bricketx/staging.env "$@"; }
```

Nobody knows the database owner's password (`ssm-put-staging.sh` generated it), so the steps that connect as the owner run through
this second shorthand: it reads the password from SSM into a root-only file, deletes the file at once, and runs the command with it
in `PGPASSWORD` (handed to the container by name: `-e PGPASSWORD`), never on a command line:

```bash
as_owner() { sudo sh -c 'F=/etc/bricketx/staging-db.env; AWS_REGION=ap-south-1 deploy/fetch-ssm-env.sh /bricketx/staging/db "$F" && . "$F"; rm -f "$F"; [ -n "${OWNER_PASSWORD:-}" ] || { echo "The owner password could not be read from SSM." >&2; exit 1; }; PGPASSWORD="$OWNER_PASSWORD"; export PGPASSWORD; exec "$@"' as_owner "$@"; }
```

### The database roles (once)

`db/01-roles-and-database.sql` creates the owner role (migrations), the app role (the API and worker), the database and the default
privileges, as the RDS master user. `db/02-app-privileges.sql` then gives the app role its rights on the migrated tables and takes back
`UPDATE`, `DELETE` and `TRUNCATE` on `audit_logs`, `ledger_transactions` and `ledger_postings`. psql runs from the official Postgres image,
so the host needs no client.

The two role passwords are the ones `ssm-put-staging.sh` generated (`/bricketx/staging/db/`; `DATABASE_URL` and
`MIGRATION_DATABASE_URL` already carry them). This one command writes them to a temporary root-only file, hands them to psql by
variable NAME only (the SQL reads them with `\getenv`, so no password is on any command line), and deletes the file whatever happened.
psql asks for the RDS master password:

```bash
sudo sh -c 'AWS_REGION=ap-south-1 deploy/fetch-ssm-env.sh /bricketx/staging/db /etc/bricketx/staging-db.env && set -a && . /etc/bricketx/staging-db.env && set +a && docker run --rm -it -e OWNER_PASSWORD -e APP_PASSWORD -v "$(pwd)/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=<rds-endpoint> dbname=postgres user=<master-user> sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/01-roles-and-database.sql; rc=$?; rm -f /etc/bricketx/staging-db.env; exit $rc'
```

It stops before creating anything unless both passwords arrived (32+ characters each). Check the file is gone (prints nothing):

```bash
sudo ls /etc/bricketx/staging-db.env 2>/dev/null
```

**`DATABASE_URL` and `MIGRATION_DATABASE_URL`**: the same database, two roles. `DATABASE_URL` is the **app role**, what the API, the worker
and the seed commands use: it reads and writes rows and cannot change the schema or rewrite the audit log and ledger.
`MIGRATION_DATABASE_URL` is the **owner role**: only the `migrate` command reads it (its own env file, which no long-running container
mounts). The app's URL uses `sslmode=verify-full` (node-postgres, checked against the RDS CA); the migration URL uses `sslmode=require`
(Prisma's migration engine, which encrypts but has its own certificate settings).

## First deploy

These steps start staging empty, with the demo set. **Starting from a copy of the development data instead** (no `seed-staging`, no
`bootstrap-super-admin`): `COPY-DEV-TO-STAGING.md`.

```bash
export API_TAG=$(git rev-parse --short HEAD)
```

**One image at a time, never a bare `dc build`** (it builds all four together, which runs the host out of memory). Each build is
followed by `docker builder prune -f` (drops the build cache: the next build starts cold, but the disk stays free) and
`docker image prune -f` (drops untagged images only; tagged ones stay for rolling back). The API build swaps (it needs about 2 GB) and
may take a while; a portal build too. If one runs out of memory or takes far too long: "Building elsewhere" below.

```bash
dc build api && sudo docker builder prune -f && sudo docker image prune -f
```

```bash
dc build agent-web && sudo docker builder prune -f && sudo docker image prune -f
```

```bash
dc build investor-web && sudo docker builder prune -f && sudo docker image prune -f
```

```bash
dc build admin-web && sudo docker builder prune -f && sudo docker image prune -f
```

```bash
dc run --rm migrate
```

```bash
as_owner docker run --rm -it -e PGPASSWORD -v "$PWD/deploy/db:/sql:ro" -v /etc/bricketx/rds-ca.pem:/rds-ca.pem:ro postgres:18-alpine psql "host=<rds-endpoint> dbname=bricketx_portal_staging user=bricketx_owner sslmode=verify-full sslrootcert=/rds-ca.pem" -f /sql/02-app-privileges.sql
```

```bash
dc run --rm seed-reference
```

```bash
dc up -d
```

```bash
dc ps
```

Then the one super admin (emails a set-password link valid 72 hours; never seeded), and the demo data set:

```bash
dc run --rm api bootstrap-super-admin --email <super-admin-address> --name "<Full Name>"
```

```bash
dc run --rm seed-staging
```

`seed-staging` creates (and on a re-run leaves exactly as they are): two `admin`s (a maker and a checker), a finance admin, a compliance
admin, three investors with KYC approved and a payout account, an agent who referred one of them, three published packages, and the
agreement template published by one seeded admin and approved by the other. Every address is a plus-address of `STAGING_SEED_EMAIL`. It
prints what it did, never a password. No investment and no money.

## Auto-deploy

**This copy ships no GitHub workflow, so a push deploys nothing** until you add one (and set up the AWS side below) for your own
account. With one, a push to `main` in any of the four repositories deploys that service to staging: no SSH, no AWS keys in
GitHub, no token typed. The repository's workflow (`.github/workflows/deploy-staging.yml`; each portal has the same file with its own
`SERVICE`) assumes an IAM role through GitHub's OIDC token. That role may only run the SSM document `BricketX-Staging-Deploy`
(`ssm/`) on the staging instance, which runs `deploy.sh <service>` as `ubuntu`:

- **api**: fast-forwards this checkout to GitHub's `main`, builds the image, applies migrations (a failure stops there, the running
  api and worker untouched), re-applies `db/02-app-privileges.sql` if a migration ran, recreates api and worker and waits for them.
- **a portal**: fast-forwards its checkout, builds its image, recreates only it and waits.
- Every time: one deploy at a time (a second waits), the env files fetched again from SSM, image tags = each checkout's commit,
  build cache pruned, a log in `/var/log/bricketx/` (30 days). The job shows the script's last lines and fails when the deploy fails.
- A push touching only `docs/` or Markdown files does not deploy; the Actions tab's **Run workflow** deploys `main` regardless.
- A re-run at the same commit skips the build when that image exists. To rebuild it anyway (a portal's build-time setting changed),
  remove the image first: `sudo docker image rm bricketx-<service>:<tag>`.
- Still by hand: changes to the compose file's other services, the Caddyfile or Redis settings (`dc up -d`), and any rollback.

**Whoever can push to `main` runs code on this server.** In each repository, Settings → Rules → Rulesets → New branch ruleset, target
`main`: at least **Restrict deletions** and **Block force pushes**; **Require a pull request before merging** is optional (it stops
direct pushes to `main`).

### Set it up (once)

1. **The GitHub read token in SSM.** A fine-grained token as in "Repositories, certificates, settings" (the four repositories,
   Contents: Read-only; give it the longest expiry you accept). AWS console → Systems Manager → Parameter Store (region Mumbai) →
   Create parameter: name `/bricketx/staging/github/READ_TOKEN`, tier Standard, type **SecureString** (KMS key `alias/aws/ssm`), paste
   the token as the value. The instance role already reads `/bricketx/staging/*`; `fetch-ssm-env.sh` never reads this path, so the
   token is in no env file. **When it expires** deploys fail with "GitHub refused the read token": create a new one, then Parameter
   Store → this parameter → Edit → paste the new value.
2. **The SSM document.** Open CloudShell (AWS console, region Mumbai), **Actions → Upload file**, and choose
   `deploy/ssm/BricketX-Staging-Deploy.json` from your checkout (it lands in CloudShell's home folder). Then:

```bash
cd ~ && aws ssm create-document --region ap-south-1 --name BricketX-Staging-Deploy --document-type Command --document-format JSON --content file://BricketX-Staging-Deploy.json --query DocumentDescription.Status --output text
```

   It prints `Creating`, then the document is `Active`. **After a later change to that file** (upload it again first), a new version,
   printed by the first command, made the default by the second:

```bash
cd ~ && aws ssm update-document --region ap-south-1 --name BricketX-Staging-Deploy --document-version '$LATEST' --content file://BricketX-Staging-Deploy.json --query DocumentDescription.DocumentVersion --output text
```

```bash
aws ssm update-document-default-version --region ap-south-1 --name BricketX-Staging-Deploy --document-version <the number printed above>
```

3. **GitHub as an identity provider** (once per AWS account; IAM is global, no region):

```bash
aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
```

   It prints the provider's ARN. (Or the console: IAM → Identity providers → Add provider → OpenID Connect, provider URL
   `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`.)
4. **The role.** In CloudShell, **Actions → Upload file** twice: `deploy/iam/github-deploy-trust-policy.json` and
   `deploy/iam/github-deploy-permissions.json`. The permissions allow only this document on this instance, plus reading the command's
   result. The trust policy accepts a GitHub token only when its audience is `sts.amazonaws.com` (`StringEquals`) and its `sub` claim is
   `main` of one of the four repositories (`StringLike`). **GitHub writes that claim with the account's and repository's immutable ids**,
   `repo:MuhammadMaaz2001@77742322/<repository>@<repository id>:ref:refs/heads/main` (not the older
   `repo:MuhammadMaaz2001/<repository>:ref:refs/heads/main`, which never matches here), so the policy names the owner id `77742322`
   exactly and takes any repository id (`@*`); the repository name still says which one. A stricter policy names each repository's id in
   place of `*` (each id is in CloudTrail: "When the job cannot assume the role" below). Both files say `ACCOUNT_ID`; this fills in
   yours, into two new files:

```bash
cd ~ && ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text) && sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" github-deploy-trust-policy.json > trust.json && sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" github-deploy-permissions.json > permissions.json && grep -c "$ACCOUNT_ID" trust.json permissions.json
```

   It prints `trust.json:1` and `permissions.json:2`. Create the role (it prints the role's ARN, for step 5):

```bash
cd ~ && aws iam create-role --role-name bricketx-staging-github-deploy --assume-role-policy-document file://trust.json --max-session-duration 10800 --query Role.Arn --output text
```

   Attach its permissions (prints nothing):

```bash
cd ~ && aws iam put-role-policy --role-name bricketx-staging-github-deploy --policy-name deploy-staging --policy-document file://permissions.json
```

   Remove every uploaded and generated file from CloudShell's home folder:

```bash
cd ~ && rm -f BricketX-Staging-Deploy.json github-deploy-trust-policy.json github-deploy-permissions.json trust.json permissions.json
```

   The role's ARN again, whenever you need it:

```bash
aws iam get-role --role-name bricketx-staging-github-deploy --query Role.Arn --output text
```

   **Changing the trust policy of the existing role** (upload `github-deploy-trust-policy.json` again, run the fill-in command above,
   then this; it prints nothing), and remove the files afterwards as above:

```bash
cd ~ && aws iam update-assume-role-policy --role-name bricketx-staging-github-deploy --policy-document file://trust.json
```

5. **In each of the four repositories**:
   - Settings → Secrets and variables → Actions → **Variables** → New repository variable: `STAGING_DEPLOY_ROLE_ARN` = the role's ARN
     (not a secret).
   - A workflow of your own, saved as `.github/workflows/deploy-staging.yml` (not included here): on a push to `main` it assumes the role
     and sends the SSM document to your instance with `service` set to that repository's service.
   - The branch ruleset above.
6. **Try it**: Actions → Deploy to staging → Run workflow, in this repository first. The host's checkouts must be on `main` (after
   `COPY-DEV-TO-STAGING.md` step 7: `git checkout main`).

### Deploying by hand (Actions down)

The same script, in a Session Manager shell as `ubuntu`, from `/opt/bricketx/bricketx-portal-backend` (no token to type: it reads it
from SSM). One of `api`, `investor-web`, `admin-web`, `agent-web`:

```bash
bash deploy/deploy.sh api
```

Its log: `ls -t /var/log/bricketx/ | head`. A command sent by Actions is also under Systems Manager → Run Command → Command history.

### When the job cannot assume the role

The "AWS credentials" step fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity` when the token GitHub sent does not match
the trust policy. CloudTrail records every attempt with the claim GitHub really sent. In CloudShell (region Mumbai), the last ten
attempts: time, result (`ok` or the error) and the `sub` claim (no token or secret is in these records):

```bash
aws cloudtrail lookup-events --region ap-south-1 --lookup-attributes AttributeKey=EventName,AttributeValue=AssumeRoleWithWebIdentity --max-results 10 --query 'Events[].CloudTrailEvent' --output json | jq -r '.[] | fromjson | [.eventTime, (.errorCode // "ok"), (.userIdentity.userName // .userIdentity.principalId)] | @tsv'
```

- An attempt appears in CloudTrail up to about 15 minutes after the job ran. None at all: try `--region us-east-1` (a token sent to
  the global STS endpoint is recorded there), and check the workflow has `permissions: id-token: write`.
- A `sub` that does not fit a pattern in `deploy/iam/github-deploy-trust-policy.json` (another owner id, a branch other than `main`,
  `:environment:<name>` because the job uses a GitHub environment, `:pull_request`) is the cause: deploys run only from `main`, with no
  environment. If GitHub changes the claim's format, put the new form in that file and update the role (step 4).
- `ok` here but the deploy step fails with `AccessDenied` on `ssm:SendCommand`: the role's permissions (`github-deploy-permissions.json`)
  name another document, instance or account.

## Each release

Normally automatic (Auto-deploy above); by hand, `deploy/deploy.sh`. The steps below are what it does, for when the script itself cannot
run. Updates use the same silent token prompt, then **`git fetch <url> main` and a fast-forward merge, never `git pull <url>`**: a pull
records its own arguments, token included, in the repository's reflog (`.git/logs/`), while a fetch writes the address without it. The
remote-tracking `origin/main` is not moved by this, so `git status` may say "ahead of origin/main"; `git log -1` shows what you have.

```bash
read -rs -p "GitHub token (read-only): " GH_TOKEN && echo
```

```bash
git fetch "https://x-access-token:${GH_TOKEN}@github.com/MuhammadMaaz2001/bricketx-portal-backend.git" main && git merge --ff-only FETCH_HEAD; unset GH_TOKEN
```

```bash
export API_TAG=$(git rev-parse --short HEAD)
```

The API build needs about 2 GB while staging keeps running. To leave it more RAM, stop the portals first (they are down meanwhile) and
start them again after:

```bash
dc stop investor-web admin-web agent-web
```

```bash
dc build api && sudo docker builder prune -f && sudo docker image prune -f
```

```bash
dc up -d investor-web admin-web agent-web
```

```bash
dc run --rm migrate
```

Re-run `db/02-app-privileges.sql` (the command above) whenever the release added a migration, then start the new API and worker:

```bash
dc up -d api worker
```

A portal release: the token prompt above again (the last command unset it), the same fetch and merge in its repository, then its build (the tag variable names the image,
e.g. `INVESTOR_WEB_TAG`; the admin and agent portals the same way with their own names):

```bash
git -C ../bricketx-portal-investor-web fetch "https://x-access-token:${GH_TOKEN}@github.com/MuhammadMaaz2001/bricketx-portal-investor-web.git" main && git -C ../bricketx-portal-investor-web merge --ff-only FETCH_HEAD; unset GH_TOKEN
```

```bash
export INVESTOR_WEB_TAG=$(git -C ../bricketx-portal-investor-web rev-parse --short HEAD) && dc build investor-web && sudo docker builder prune -f && sudo docker image prune -f && dc up -d investor-web
```

Changed settings: update SSM, fetch the env files again, then `dc up -d` (Compose recreates the containers whose settings changed). A
change to a URL, `STORAGE_ORIGINS` or the bucket also needs the portals rebuilt (one at a time, as above).

## Building elsewhere (when a build is too much for the host)

An image can be built on Windows (Docker Desktop) and carried to the host through the staging bucket, the same way as the database dump
in `COPY-DEV-TO-STAGING.md`. Nothing secret is in an image (every setting comes from the environment at run time; a portal bakes in
only its public URLs). It needs that document's temporary transfer key (step 5: create it the same way, delete it at the end, step 14).

1. **Windows, Git Bash** (a PowerShell 5.1 pipe would corrupt the image), in a checkout at the **same commit** as the host's (the tag
   is that commit). The host is x86_64, hence the platform. The API (a portal: in its repository, `bricketx-<portal>-web` as the image
   name, with the same `--build-arg` values `docker-compose.staging.yml` passes it):

```bash
TAG=$(git rev-parse --short HEAD) && docker build --platform linux/amd64 -t "bricketx-api:$TAG" . && docker save "bricketx-api:$TAG" | gzip > ~/bricketx-api.tar.gz && echo "$TAG"
```

```bash
aws s3 cp ~/bricketx-api.tar.gz s3://<staging-bucket>/_transfer/bricketx-api.tar.gz --profile bricketx-transfer && rm ~/bricketx-api.tar.gz
```

2. **Host**: load it, remove the file, start it with that tag (no `dc build`):

```bash
install -d -m 700 /tmp/bx && aws s3 cp s3://<staging-bucket>/_transfer/bricketx-api.tar.gz /tmp/bx/ --region ap-south-1 && sudo docker load -i /tmp/bx/bricketx-api.tar.gz; rm -rf /tmp/bx
```

```bash
export API_TAG=<tag> && dc run --rm migrate && dc up -d api worker
```

3. **Windows, PowerShell**: delete **every version and delete marker** under `_transfer/`, exactly as `COPY-DEV-TO-STAGING.md` step 11
   (its three commands; the last must print `"versions": null` and `"deleteMarkers": null`).

## Logs and checks

```bash
dc logs -f --tail=200 api worker
```

```bash
dc logs -f --tail=100 caddy
```

```bash
curl -fsS "$(sudo grep -oP "^API_PUBLIC_URL='\K[^']+" /etc/bricketx/staging.env)/health"
```

`/health` answers `200 {"status":"ok","database":"ok","redis":"ok"}` or `503` naming the one that did not answer; it is logged at debug
only. The API and worker log JSON lines to stdout (no secrets, emails or query strings); Docker keeps 5 x 20 MB per container.

## Break-glass: the super admin lost their authenticator AND their recovery codes

Only for the super admin, and only when both are gone. An admin who still has a recovery code, or still has the old phone, moves to a
new phone themselves (Account → Security in the admin portal). Any other admin is reset by the super admin in the admin portal. There is
no web route for this one: it runs on the server, by someone with access to it.

1. **Confirm the request out of band.** Speak to the super admin by phone or in person; never act on an email or chat message alone.
2. **Check the alert list.** The reset is announced to `SECURITY_ALERT_EMAILS` and the super admin before anything changes, and refuses if
   that email cannot be sent. Make sure at least one person on that list knows it is coming.
3. **Run it** from `/opt/bricketx/bricketx-portal-backend` with the `dc` shorthand above. Use the super admin's own address, your own name,
   and a reason someone reading the audit log later will understand. The last argument is typed exactly as shown:

```bash
dc run --rm api break-glass-reset-super-admin-mfa --email <super-admin-address> --operator "<Your Full Name>" --reason "<why, e.g. phone and recovery codes lost, confirmed by phone>" --confirm RESET-SUPER-ADMIN-MFA
```

4. **Read what it printed.** It prints no address, secret or code. Exit 0: the reset is done (or there was nothing to reset). Exit 1:
   nothing was changed; the message says why (wrong address, alert list empty or not deliverable, email failed). Exit 2: the reset is done
   but the "it is done" email failed (the advance alert did go out); tell the alert list yourself.
5. **The super admin signs in again** with their password (or uses "forgot password" first if that is lost too). They are asked to set up
   two-factor sign-in, with a code emailed to them, and are given ten new recovery codes. Every earlier session of theirs has already ended.
6. **Check the audit log** for `super_admin_mfa_break_glass_reset`: it records your name, the server and the reason (no email address).

## Roll back

Images are tagged with the commit they were built from (`docker image ls bricketx-api`). Start the previous one:

```bash
export API_TAG=<previous-tag> && dc up -d api worker
```

Migrations only go forward: rolling the image back is safe only to a release built against the same migrations (or one whose code
ignores the newer columns). A migration that has to be undone is a new migration, never an edit of an applied one.

## The API docs (mobile and frontend developers)

With `DOCS_ENABLED=true`, behind HTTP basic auth (`DOCS_USERNAME` / `DOCS_PASSWORD`, failed attempts rate-limited):

- Swagger UI: `<API_PUBLIC_URL>/docs/`
- Contracts: `<API_PUBLIC_URL>/openapi/investor.json`, `/openapi/admin.json`, `/openapi/agent.json`, `/openapi.json`

A portal regenerates its client from staging with `OPENAPI_URL=<API_PUBLIC_URL>/openapi/<portal>.json`, `OPENAPI_USERNAME` and
`OPENAPI_PASSWORD` set, then `npm run gen:api`. `DOCS_ENABLED=false` removes every one of these paths; production refuses to start with it on.

## Running without Airwallex (manual-only)

A deployment can run with no Airwallex at all: money in is recorded by staff, money out is paid by staff outside the system and recorded.
The ledger, the approvals, the statements and every notice are the same as when the bank network delivers the payment.

**How to turn it on: set none of the four `AIRWALLEX_` variables** (`AIRWALLEX_WEBHOOK_SECRET`, `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY`,
`AIRWALLEX_BASE_URL`). The webhook secret is what says "connected". Setting the API variables without the secret is a half configuration
and the API **refuses to start**, naming the variables; set the secret too, or remove them all. On a staging server built with
`ssm-put-staging.sh` the four parameters exist, so remove them before the next deploy (`aws ssm delete-parameters --names
/bricketx/staging/app/AIRWALLEX_BASE_URL /bricketx/staging/app/AIRWALLEX_CLIENT_ID /bricketx/staging/app/AIRWALLEX_API_KEY
/bricketx/staging/app/AIRWALLEX_WEBHOOK_SECRET`, region `ap-south-1`); the script's own parameter count for `/app` is then four fewer. The
same has to be done in the Airwallex dashboard: remove the webhook that points at `<API_PUBLIC_URL>/aw-webhook`.

What a manual-only deployment does and does not do:

- **No webhook route**: `POST /aw-webhook` answers 404 like any unknown path. Nothing arrives by itself.
- **No sender, no Airwallex job, no Airwallex call**: the outbound sender is not started, the daily comparison with Airwallex is not
  scheduled, and bank details are not checked with Airwallex (an account is usable once it is complete). Nothing in the process ever
  reaches Airwallex; the worker and the API behave the same.
- **Every outgoing payment is manual**: a refund, payout, withdrawal or commission payment is approved as usual, then appears in admin-web's
  manual queue (`GET /admin/payments/manual-queue`). Staff pay it outside the system, then record it (paid date, sending account, bank
  reference, any fee); a different administrator confirms. Several payouts, or several commission payments, can be recorded in one request.
  The super admin may do both steps alone, with the authenticator code.
- **Money in is recorded the same way**: "Record payment received (manual)" on the investment (`POST /admin/investments/:id/manual-payment`),
  raised by finance admin or admin, confirmed by a different admin. Confirming books it like any deposit and the investment goes on to its
  activation approval.
- **The payout kill switch has nothing to stop** (it stops only the automatic sender), and admin-web's settings page shows
  `airwallexConnected: false` (`GET /admin/payments/settings`). The default rail cannot be set to Airwallex while it is not connected.

**Moving to Airwallex later**: set all four variables (the sandbox on staging, the live ones only on production), restart the API and the
worker, point the Airwallex webhook at `/aw-webhook`, then let the super admin choose the default rail (`PUT
/admin/payments/settings/outbound-rail`, with a reason and the authenticator code). The default only decides payments created from then on;
a payment already set to be paid by hand stays manual (an administrator can move one that has not been recorded with "use Airwallex").

**Both at once**: with Airwallex connected, the super admin can still keep the default rail on `manual`, and any one payment that has not
been sent can be moved to manual ("pay manually instead") while payout sending is switched off or the bank network is down. A payment moves
to manual only while nothing of it can be at Airwallex (the database refuses it otherwise), and a payment on the manual rail is never
claimed by the sender.

## Things to know

- **Staging runs the production code** (`NODE_ENV=production`): Secure cookies, no development routes, strict secrets. `APP_ENV=staging`
  only holds it to the Airwallex sandbox (it refuses the live host) and allows the docs and the staging seed.
- **Payout, withdrawal and commission sending starts switched OFF** (as in production). The super admin turns it on in admin-web to try
  sandbox transfers. The sandbox never settles an outbound transfer by itself: simulate it in the Airwallex sandbox dashboard.
- **Email is real, to everyone** (like production): anyone who registers is emailed through Resend. Reserved test domains (`.test`,
  `.local`, `.localhost`, `.invalid`, `.example`, `example.com`/`.net`/`.org`) are never emailed, here or anywhere (a notification is
  marked skipped); every other address in the data is. Test with plus-addresses of a mailbox you read. The optional
  `EMAIL_ALLOWED_RECIPIENTS` (not set on staging) would limit email to the addresses and `@domains` it lists.
- Caddy keeps its certificates in the `caddy-data` volume; never delete it casually (Let's Encrypt rate-limits re-issuing).
- Redis keeps its append-only file in the `redis-data` volume: deleting it signs everyone out and drops queued jobs. The API accepts
  plain `redis://` only for this container on a staging server, with a password; production and any other host need `rediss://` (TLS).
- **Memory**: each service has a ceiling (`mem_limit`) and, for Node, a smaller heap (`--max-old-space-size`) in the compose file. If
  the host still runs out, the kernel stops a portal first, then the worker, then the API or Caddy, Redis last (`oom_score_adj`). The
  restart policy `unless-stopped` brings a stopped one back. `docker stats --no-stream` shows each one's use.
