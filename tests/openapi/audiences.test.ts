import { describe, expect, it } from "vitest";
import { ADMIN_ROLES, AGENT_ROLES, INVESTOR_ROLES } from "../../src/config/constants";
import { openApiDocument } from "../../src/openapi/document";
import { AUDIENCE_DOCUMENTS, STAFF_AUTH_PATHS, audienceOf, toOpenApiPath, type Audience, type AudienceDocument } from "../../src/openapi/audiences";
import { AUDIENCE_DOCUMENT_NAMES, openApiDocumentFor, schemasUsedBy } from "../../src/openapi/split";
import { routeInventory, routeKey } from "../helpers/routeInventory";

/**
 * Each portal generates its API client from its own document (/openapi/investor.json, /openapi/admin.json, /openapi/agent.json), cut
 * from the full /openapi.json by src/openapi/split.ts. This holds every mounted route (the real route inventory, not a hand-kept list) to
 * exactly one portal, or to the shared sign-in (/auth) or public routes; checks the route's guard agrees with the portal it lands in; and
 * checks no portal's document carries another portal's path, or a schema that its own paths don't use.
 */

type Json = any;
const full = JSON.parse(JSON.stringify(openApiDocument)) as Json;
const routes = routeInventory();
const PORTALS: AudienceDocument[] = ["investor", "admin", "agent"];
const METHODS = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];
const sorted = (list: readonly string[]) => [...list].sort();

/** The documents a path is in, read off the documents themselves. */
function documentsHolding(path: string): AudienceDocument[] {
  return PORTALS.filter((name) => path in openApiDocumentFor(name).paths);
}

function refsIn(value: Json, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) refsIn(item, found);
  else if (value && typeof value === "object") {
    for (const [k, child] of Object.entries(value)) {
      if (k === "$ref" && typeof child === "string") found.add(child);
      else refsIn(child, found);
    }
  }
  return found;
}

describe("route audiences", () => {
  it("finds the routes and every audience (guards the checks below against an empty inventory)", () => {
    expect(routes.length).toBeGreaterThan(120);
    const counts = new Map<Audience, number>();
    for (const route of routes) counts.set(audienceOf(route.path), (counts.get(audienceOf(route.path)) ?? 0) + 1);
    expect(counts.get("admin")).toBeGreaterThan(80);
    expect(counts.get("investor")).toBeGreaterThan(40);
    expect(counts.get("agent")).toBeGreaterThan(20);
    expect(counts.get("auth")).toBeGreaterThan(10);
    expect(counts.get("staff_auth")).toBe(STAFF_AUTH_PATHS.size);
    expect(counts.get("public")).toBeGreaterThan(0);
  });

  it("reads the audience off the path, on whole path segments, for Express and OpenAPI paths alike", () => {
    expect(audienceOf("/admin/approvals/:id")).toBe("admin");
    expect(audienceOf("/agent/me")).toBe("agent");
    expect(audienceOf("/auth/login")).toBe("auth");
    expect(audienceOf("/auth/mfa/enroll/start")).toBe("staff_auth");
    expect(audienceOf("/auth/mfa/verify")).toBe("auth");
    expect(audienceOf("/packages/:id/preview")).toBe("public");
    expect(audienceOf("/packages/{id}/preview")).toBe("public");
    expect(audienceOf("/packages/{id}")).toBe("investor");
    expect(audienceOf("/investments/:id/dev/funds-received")).toBe("admin");
    // A prefix is a whole segment: a path that merely starts with the same letters is not that audience's.
    expect(audienceOf("/administrators")).toBe("investor");
    expect(audienceOf("/agents")).toBe("investor");
  });

  it("every route's guard agrees with its audience", () => {
    const disagreements: string[] = [];
    for (const route of routes) {
      const audience = audienceOf(route.path);
      const roles = route.roles ?? [];
      const ok =
        audience === "admin"
          ? route.auth === "bearer" && roles.length > 0 && roles.every((r) => (ADMIN_ROLES as readonly string[]).includes(r))
          : audience === "agent"
            ? route.auth === "bearer" && JSON.stringify(roles) === JSON.stringify(sorted(AGENT_ROLES))
            : audience === "investor"
              ? // the investor roles exactly, or the signed-in catalog any account may browse (route-inventory's ANY_SIGNED_IN_ACCOUNT)
                route.auth === "bearer" && (route.roles === null || JSON.stringify(roles) === JSON.stringify(sorted(INVESTOR_ROLES)))
              : audience === "public"
                ? route.auth === "none"
                : route.path.startsWith("/auth/");
      if (!ok) disagreements.push(`${routeKey(route)} → ${audience} (${route.auth}, ${route.roles?.join(",") ?? "no roles"})`);
    }
    expect(disagreements).toEqual([]);
  });

  it("every route needing no token is a shared sign-in route or one of the public ones", () => {
    const open = routes.filter((r) => r.auth === "none").filter((r) => !["auth", "staff_auth", "public"].includes(audienceOf(r.path)));
    expect(open.map(routeKey)).toEqual([]);
  });

  it("every documented path is in exactly one portal's document, or in each document it is shared with", () => {
    const misplaced: string[] = [];
    for (const path of Object.keys(full.paths)) {
      const audience = audienceOf(path);
      const expected = PORTALS.filter((name) => (AUDIENCE_DOCUMENTS[name] as readonly Audience[]).includes(audience));
      const actual = documentsHolding(path);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) misplaced.push(`${path} (${audience}): in ${actual.join(",") || "none"}`);
      if (audience === "admin" || audience === "agent" || audience === "investor") {
        if (actual.length !== 1) misplaced.push(`${path}: a ${audience} path must be in exactly one document`);
      }
      if (audience === "auth" && actual.length !== PORTALS.length) misplaced.push(`${path}: a sign-in path is shared by every portal`);
      if (audience === "staff_auth" && actual.includes("investor")) misplaced.push(`${path}: a staff-only sign-in path is never the investor's`);
    }
    expect(misplaced).toEqual([]);
  });

  it("every documented operation is a mounted route, classified the same way", () => {
    const mounted = new Set(routes.map((r) => `${r.method} ${toOpenApiPath(r.path)}`));
    const undocumentedRoutes: string[] = [];
    for (const [path, item] of Object.entries(full.paths as Record<string, Json>)) {
      for (const method of METHODS.filter((m) => m in item)) {
        if (!mounted.has(`${method.toUpperCase()} ${path}`)) undocumentedRoutes.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(undocumentedRoutes).toEqual([]);
  });

  it.each([
    ["investor", ["/admin", "/agent"]],
    ["admin", ["/agent"]],
    ["agent", ["/admin"]],
  ] as const)("the %s document carries no other portal's path", (name, foreignPrefixes) => {
    const paths = Object.keys(openApiDocumentFor(name).paths);
    expect(paths.length).toBeGreaterThan(10);
    for (const path of paths) {
      for (const prefix of foreignPrefixes) expect(path === prefix || path.startsWith(`${prefix}/`), `${name}: ${path}`).toBe(false);
      expect((AUDIENCE_DOCUMENTS[name] as readonly Audience[]).includes(audienceOf(path)), `${name}: ${path}`).toBe(true);
    }
  });

  // The mobile app and investor-web generate their client from the investor document: staff-only sign-in steps (MFA enrolment, recovery
  // codes, an invited admin's first password) must not be in it, but stay in the admin document, and the investor's own sign-in stays.
  const STAFF_ONLY = [
    "/auth/mfa/enroll/request-code",
    "/auth/mfa/enroll/start",
    "/auth/mfa/enroll/confirm",
    "/auth/mfa/recovery-codes/regenerate",
    "/auth/mfa",
    "/auth/mfa/move",
    "/auth/mfa/move/request-code",
    "/auth/mfa/move/start",
    "/auth/mfa/move/confirm",
    "/auth/set-password",
  ];

  it("staff-only sign-in routes are in the admin document and never in the investor document", () => {
    expect(sorted([...STAFF_AUTH_PATHS])).toEqual(sorted(STAFF_ONLY));
    const investor = openApiDocumentFor("investor").paths;
    const admin = openApiDocumentFor("admin").paths;
    for (const path of STAFF_ONLY) {
      expect(Object.keys(full.paths[path] ?? {}).length, `${path} is documented`).toBeGreaterThan(0);
      expect(path in investor, `investor.json: ${path}`).toBe(false);
      expect(admin[path], `admin.json: ${path}`).toEqual(full.paths[path]);
    }
  });

  it("the investor document keeps the investor's own sign-in routes", () => {
    const investor = Object.keys(openApiDocumentFor("investor").paths);
    for (const path of ["/auth/login", "/auth/mfa/verify", "/auth/refresh", "/auth/logout"]) expect(investor, path).toContain(path);
    const mobile = Object.keys(full.paths).filter((p) => p.startsWith("/auth/mobile/"));
    expect(mobile.length).toBeGreaterThan(0);
    for (const path of mobile) expect(investor, path).toContain(path);
  });

  it("no path of one portal is in another portal's document (each pair)", () => {
    for (const a of PORTALS) {
      for (const b of PORTALS.filter((x) => x !== a)) {
        const own = Object.keys(openApiDocumentFor(a).paths).filter((p) => audienceOf(p) === a);
        const other = new Set(Object.keys(openApiDocumentFor(b).paths));
        expect(own.filter((p) => other.has(p)), `${a} paths in ${b}.json`).toEqual([]);
      }
    }
  });

  it("the documents together hold every path of the full one, operation for operation", () => {
    const union = new Set(PORTALS.flatMap((name) => Object.keys(openApiDocumentFor(name).paths)));
    expect(sorted([...union])).toEqual(sorted(Object.keys(full.paths)));
    for (const name of PORTALS) {
      for (const [path, item] of Object.entries(openApiDocumentFor(name).paths as Record<string, Json>)) expect(item, `${name}: ${path}`).toEqual(full.paths[path]);
    }
  });

  it.each(AUDIENCE_DOCUMENT_NAMES)("the %s document carries exactly the schemas its paths use, under the full document's names, and every reference resolves", (name) => {
    const doc = openApiDocumentFor(name) as Json;
    const schemas = doc.components.schemas as Record<string, Json>;
    expect(Object.keys(schemas).length).toBeGreaterThan(0);
    expect(sorted(Object.keys(schemas))).toEqual(sorted([...schemasUsedBy(doc.paths, full.components.schemas)]));
    for (const [schemaName, schema] of Object.entries(schemas)) expect(schema, schemaName).toEqual(full.components.schemas[schemaName]);
    // Every $ref anywhere in the document points at something the document itself holds.
    for (const ref of refsIn(doc)) {
      const target = ref.replace(/^#\//, "").split("/").reduce((node: Json, part: string) => node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")], doc);
      expect(target, `${name}: ${ref}`).toBeDefined();
    }
  });

  it("a schema only another portal uses is not in a document (pruning is real, not a copy of the full set)", () => {
    const total = Object.keys(full.components.schemas).length;
    for (const name of PORTALS) expect(Object.keys((openApiDocumentFor(name) as Json).components.schemas).length).toBeLessThan(total);
  });
});
