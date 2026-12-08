import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { env, isProduction } from "./config/env";
import { errorHandler } from "./errors/errorHandler";
import { httpLogger } from "./lib/logger";
import { corsOptions } from "./security/origin";
import { requestContext } from "./security/stepUp";
import { DEV_ROUTER_MOUNTS, ROUTER_MOUNTS, WEBHOOK_MOUNT } from "./routerMounts";
import "./returns/reversal";
import "./payouts/batches";
import "./payouts/settlement";
import "./withdrawals/settlement";
import { mountApiDocs } from "./openapi/serve";
import { health } from "./health/controller";
import { isLargeBodyRoute } from "./lib/largeBody";

// Split out of index.ts (which just imports this and calls app.listen) so the test suite can
// import the exact same Express app and drive it with supertest, without also binding a real
// port. No behavior change — every middleware/route registration below is byte-for-byte what
// index.ts used to do inline.
export const app = express();

// How many reverse proxies sit in front (TRUST_PROXY, default 0). Without it req.ip is the proxy's address, which would
// make every per-address rate limit one shared bucket and every audit entry's address wrong.
app.set("trust proxy", env.TRUST_PROXY);

app.use(helmet());
// Only the sites named by PORTAL_URL / ADMIN_PORTAL_URL may call this API from a browser with credentials.
app.use(cors(corsOptions()));
app.use(httpLogger);
// Nothing this API returns is for a shared cache or the browser's disk: it is personal and financial. (A route that wants
// a different value, none today, sets its own.)
app.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Slice 3, 6.7 "Airwallex inbound" — MUST be mounted BEFORE express.json() below. Its own
// router (payments/routes.ts) applies express.raw() so the webhook handler gets the exact,
// untouched request body for HMAC signature verification; express.json() below would otherwise
// have already parsed (and made unrecoverable) the raw bytes Airwallex actually signed, since
// Express runs middleware/routers in registration order and a request that's already been
// responded to here never reaches express.json() at all. See payments/controller.ts and
// CLAUDE.md's payments-webhook entry.
// A fully manual deployment (no Airwallex configured) has no webhook route at all: the path answers 404 like any unknown one.
if (env.AIRWALLEX_CONNECTED) app.use(WEBHOOK_MOUNT.path, WEBHOOK_MOUNT.router);

const jsonBody = express.json({ limit: env.JSON_BODY_LIMIT });
// The disclaimer writes read their own, larger body after their guards (lib/largeBody.ts).
app.use((req, res, next) => (isLargeBodyRoute(req) ? next() : jsonBody(req, res, next)));
app.use(cookieParser());
// The step-up code and caller address for everything this request goes on to do (security/stepUp.ts).
app.use(requestContext);

// Liveness and readiness: the process answers and its database and Redis do (health/service.ts). Public, logged at debug only.
app.get("/health", health);

// Contract pipeline (Phase 0 §1.4) — derived from the same zod schemas the routes validate
// against, see openapi/document.ts: the full /openapi.json, one document per portal under /openapi/,
// and Swagger UI at /docs (openapi/serve.ts). Served in development, where the frontend repos run
// codegen against it, and on a staging server with DOCS_ENABLED=true behind HTTP basic auth (for the
// mobile and frontend developers). It names every admin route, so elsewhere these paths do not exist (404).
if (env.NODE_ENV === "development") {
  mountApiDocs(app);
} else if (env.DOCS_ENABLED && env.DOCS_USERNAME && env.DOCS_PASSWORD) {
  mountApiDocs(app, { username: env.DOCS_USERNAME, password: env.DOCS_PASSWORD });
}

// Local-testing routes exist only outside production (see routerMounts.ts), and are mounted first so that
// their paths are reached before the real routers at the same prefix.
if (!isProduction) {
  for (const { path, router } of DEV_ROUTER_MOUNTS) app.use(path, router);
}
for (const { path, router } of ROUTER_MOUNTS) app.use(path, router);

app.use(errorHandler);
