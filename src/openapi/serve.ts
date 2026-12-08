import type { Express, RequestHandler } from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openApiDocument } from "./document";
import { AUDIENCE_DOCUMENT_NAMES, openApiDocumentFor } from "./split";
import { requireBasicAuth } from "../security/basicAuth";
import { docsByIp } from "../security/rateLimits";
import { BRAND } from "../config/brand";

/** The documents the /docs dropdown offers, in order; the first is shown on opening. */
const DOCS_DROPDOWN = [
  { name: "Investor", url: "/openapi/investor.json" },
  { name: "Admin", url: "/openapi/admin.json" },
  { name: "Agent", url: "/openapi/agent.json" },
  { name: "All", url: "/openapi.json" },
];

const swaggerUiOptions: swaggerUi.SwaggerUiOptions = {
  customSiteTitle: `${BRAND.name} API`,
  // Pinned to our own document, so a `?url=` on the page address can never load someone else's.
  swaggerUrl: DOCS_DROPDOWN[0].url,
  // swagger-ui-express passes these to Swagger UI's `urls` ({name, url} each); its type definitions say string[], which is wrong.
  swaggerUrls: DOCS_DROPDOWN as unknown as string[],
  swaggerOptions: {
    "urls.primaryName": DOCS_DROPDOWN[0].name,
    // Swagger UI's default posts the document's address to validator.swagger.io: the contract never goes to an outside site.
    validatorUrl: null,
    // A token typed into "Authorize" lasts only as long as the tab: never written to the browser's storage.
    persistAuthorization: false,
    // "Try it out" sends requests to this server: the documents' `servers` is "/", the same origin as the page.
  },
};

// The app-wide helmet policy, minus upgrade-insecure-requests: in development the page is served over plain http on localhost.
const docsContentSecurityPolicy = helmet.contentSecurityPolicy({ useDefaults: true, directives: { upgradeInsecureRequests: null } });

// The page's assets are relative ("./swagger-ui.css"), so it must be addressed as /docs/, never /docs.
const trailingSlash: RequestHandler = (req, res, next) => {
  const [path, query] = req.originalUrl.split("?");
  if (path === "/docs") return res.redirect(302, `/docs/${query ? `?${query}` : ""}`);
  next();
};

/**
 * The contract the frontends generate their clients from, and a page to read and try it. app.ts mounts this in development (open), and on
 * a staging server only with DOCS_ENABLED=true, every path then behind HTTP basic auth (`protect`, DOCS_USERNAME/DOCS_PASSWORD) with
 * failed attempts rate-limited. Elsewhere, production above all, every one of these paths is a plain 404: they name every admin route.
 * - `/openapi.json`: the full document; `/openapi/{investor,admin,agent}.json`: one portal's paths plus the shared ones (openapi/split.ts).
 * - `/docs`: Swagger UI with a document dropdown.
 */
export function mountApiDocs(app: Express, protect?: { username: string; password: string }): void {
  const gate: RequestHandler[] = protect ? [docsByIp, requireBasicAuth(protect, `${BRAND.name} API docs`)] : [];
  app.get("/openapi.json", ...gate, (_req, res) => {
    res.json(openApiDocument);
  });
  for (const name of AUDIENCE_DOCUMENT_NAMES) {
    app.get(`/openapi/${name}.json`, ...gate, (_req, res) => {
      res.json(openApiDocumentFor(name));
    });
  }
  app.use("/docs", ...gate, trailingSlash, docsContentSecurityPolicy, ...swaggerUi.serveFiles(undefined, swaggerUiOptions), swaggerUi.setup(undefined, swaggerUiOptions));
}
