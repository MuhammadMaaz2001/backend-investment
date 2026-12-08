# syntax=docker/dockerfile:1
# The Investment Portal API image: ONE image for every process a server runs, chosen by the first argument (deploy/docker-entrypoint.sh):
#   api (default)         the HTTP API                      node dist/src/index.js
#   worker                every background job, no HTTP     node dist/src/worker.js
#   migrate               prisma migrate deploy, as the database OWNER (MIGRATION_DATABASE_URL); run once per deploy, never at API start
#   migrate-status        prisma migrate status, same role (read-only)
#   seed-reference        roles, SPVs, default commission tiers (idempotent)
#   seed-staging          the staging demo set (staging servers only)
#   bootstrap-super-admin --email <address> [--name "<name>"]   the one super admin (emails a set-password link)
#   break-glass-reset-super-admin-mfa --email --operator --reason --confirm   the super admin lost authenticator AND recovery codes
#   verify-decrypt [--sample N]   read-only: do this server's field-encryption keys open its data (counts only)
# Nothing environment-specific is baked in: every setting comes from the environment at run time (deploy/README.md).

ARG NODE_VERSION=24.14.0

# ---- base: Debian slim (glibc: argon2's prebuilt binary and Prisma's schema engine both expect it) with OpenSSL for the schema engine.
FROM node:${NODE_VERSION}-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false

# ---- production dependencies only. Install scripts are off; the one the image needs is run explicitly: @prisma/engines fetches the
# schema engine `migrate` uses. (argon2 and msgpackr-extract load their prebuilt binaries at run time; Scarf's telemetry never runs.)
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
 && npm rebuild @prisma/engines \
 && npm cache clean --force

# ---- build: every dependency, the generated Prisma client, then TypeScript -> dist/.
FROM base AS build
# The type check needs about 1.9 GB of heap (the generated Prisma client), above Node's default on a 2 GB host; swap covers the rest.
# This stage only: the runtime image sets no heap size (the compose file does, per service).
ENV NODE_OPTIONS=--max-old-space-size=2560
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY prisma ./prisma
# prisma.config.ts reads DATABASE_URL when it loads; `generate` never connects, so a placeholder that points nowhere is enough here.
RUN DATABASE_URL="postgresql://build:build@127.0.0.1:1/build" npx prisma generate
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# ---- runtime
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --chown=root:root package.json prisma.config.ts ./
COPY --chown=root:root prisma ./prisma
# The agreement PDF the staging seed publishes, where the compiled seed looks for it (scripts/lib/agreementTemplateSeed.ts).
COPY --chown=root:root tests/fixtures/agreement-template.pdf ./dist/tests/fixtures/agreement-template.pdf
COPY --chown=root:root deploy/docker-entrypoint.sh /usr/local/bin/bricketx
RUN chmod 0755 /usr/local/bin/bricketx
# The files are root's and read-only to the process, which runs as the image's unprivileged `node` user.
USER node
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/bricketx"]
CMD ["api"]
