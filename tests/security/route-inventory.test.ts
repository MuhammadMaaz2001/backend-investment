import { describe, expect, it } from "vitest";
import { ADMIN_ROLES, AGENT_ROLES, INVESTOR_ROLES, MFA_ROLES } from "../../src/config/constants";
import { DEV_ROUTER_MOUNTS, ROUTER_MOUNTS } from "../../src/routerMounts";
import { AGENT_OWN_DATA_PREFIXES, AGENT_SCANNED_READS } from "../helpers/agentReads";
import { routeInventory, routeKey as key, walk } from "../helpers/routeInventory";

/**
 * The route inventory: every route the app serves, with the guard that stands in front of it, read off the real routers
 * (not a hand-kept list). It fails when a route is added without a guard, when an /admin route is open to a role that is not
 * an admin role, when an investor route is not restricted to the investor roles, when a public auth route carries no rate
 * limit, and — through the snapshot file — whenever any route's access (who may call it) changes, so a widened role list
 * is a visible diff that has to be reviewed and accepted, never a silent edit.
 */

// The routes that need no access token, and why. Anything else must sit behind authGuard or enrollmentGuard.
const PUBLIC: Record<string, string> = {
  "GET /health": "liveness probe",
  "GET /openapi.json": "development only: the contract the frontends generate clients from",
  "GET /openapi/investor.json": "development only: the investor portal's part of the contract",
  "GET /openapi/admin.json": "development only: the admin portal's part of the contract",
  "GET /openapi/agent.json": "development only: the agent portal's part of the contract",
  "POST /aw-webhook": "authenticated by the HMAC signature over the raw body, not a token",
  "POST /auth/register": "sign-up",
  "POST /auth/verify-email": "emailed code",
  "POST /auth/resend-otp": "emailed code",
  "POST /auth/login": "sign-in",
  "POST /auth/mfa/verify": "second step, bound to the sign-in by a single-use token",
  "POST /auth/mobile/login": "the investor app's sign-in",
  "POST /auth/mobile/mfa/verify": "the investor app's second step, bound to the sign-in by a single-use token",
  "POST /auth/mobile/refresh": "the investor app's refresh token, carried in the body",
  "POST /auth/mobile/logout": "the investor app's refresh token, carried in the body",
  "POST /auth/refresh": "refresh cookie",
  "POST /auth/logout": "refresh cookie",
  "POST /auth/forgot-password": "emailed code",
  "POST /auth/reset-password": "emailed code",
  "POST /auth/set-password": "single-use invitation token",
  "GET /packages/:id/preview": "a package preview link's token (X-Preview-Token header): read-only, for one package, short-lived, revoked on publish, rate-limited",
  "POST /email/unsubscribe": "an update email's signed token: can only turn that investor's update emails off; always 204; rate-limited",
  "POST /email/unsubscribe/one-click": "the same token from a mail client's one-click button (RFC 8058): always 204; rate-limited",
};
// Signed-in routes open to any account, not just one role family, and why.
const ANY_SIGNED_IN_ACCOUNT: Record<string, string> = {
  "POST /auth/change-password": "every account may change its own password",
  "GET /auth/me": "every account may read its own identity",
  "GET /packages": "the catalog an investor browses; reads no one's private data",
  "GET /packages/:id": "the catalog an investor browses; reads no one's private data",
};
const ENROLLMENT_ROUTES = ["POST /auth/mfa/enroll/request-code", "POST /auth/mfa/enroll/start", "POST /auth/mfa/enroll/confirm"];
// Routes that must re-read the account on every request: EVERY /admin route, and the MFA routes. An admin who was deactivated, demoted or
// whose sessions were ended is stopped everywhere at once, not when the access token expires.
// Moving an enrolled admin's authenticator to a new phone (auth/mfaMove.ts): a normal session, admin roles, live check, limited per account and address.
const MFA_MOVE_ROUTES = ["GET /auth/mfa", "POST /auth/mfa/move/request-code", "POST /auth/mfa/move/start", "POST /auth/mfa/move/confirm", "DELETE /auth/mfa/move"];
const MFA_MOVE_LIMITED = ["POST /auth/mfa/move/request-code", "POST /auth/mfa/move/start", "POST /auth/mfa/move/confirm"];
const LIVE_AUTH_ROUTES = [...ENROLLMENT_ROUTES, "POST /auth/mfa/recovery-codes/regenerate", ...MFA_MOVE_ROUTES];
const INVESTOR_AREAS = ["/investors/", "/investments", "/kyc", "/esign/", "/portfolio", "/documents", "/statements", "/notifications", "/dashboard", "/account-closure", "/tickets"];

const routes = routeInventory();

describe("route inventory", () => {
  it("finds the routes (guards the walker itself: an empty or tiny inventory would make every check below vacuous)", () => {
    expect(routes.length).toBeGreaterThan(120);
    expect(routes.some((r) => key(r) === "POST /auth/login")).toBe(true);
    expect(routes.some((r) => key(r) === "GET /admin/approvals")).toBe(true);
    expect(routes.some((r) => key(r) === "POST /aw-webhook")).toBe(true);
  });

  it("has no unguarded route: everything is behind a token unless it is on the public list", () => {
    const unguarded = routes.filter((r) => r.auth === "none" && !(key(r) in PUBLIC)).map(key);
    expect(unguarded).toEqual([]);
  });

  it("every public route is one that is meant to be (the allowlist names no route that does not exist)", () => {
    const present = new Set(routes.map(key));
    for (const publicRoute of Object.keys(PUBLIC)) {
      // The OpenAPI documents (and /docs, mounted with app.use) are served in development only, so they are legitimately absent here
      // (NODE_ENV=test); tests/security/environment.test.ts proves where they exist.
      if (/^GET \/openapi[/.]/.test(publicRoute)) continue;
      expect(present.has(publicRoute), publicRoute).toBe(true);
    }
  });

  it("every public auth route carries a rate limit (and the two that name an account carry one per account too)", () => {
    for (const route of routes.filter((r) => r.path.startsWith("/auth/") && key(r) in PUBLIC)) {
      expect({ route: key(route), limited: route.limits.length > 0 }).toEqual({ route: key(route), limited: true });
    }
    const named = (k: string) => routes.find((r) => key(r) === k)!.limits;
    for (const accountLimited of ["POST /auth/login", "POST /auth/mobile/login", "POST /auth/register", "POST /auth/forgot-password", "POST /auth/resend-otp"]) {
      expect(named(accountLimited).some((n) => n.endsWith("-account")), accountLimited).toBe(true);
      expect(named(accountLimited).some((n) => n.endsWith("-ip")), accountLimited).toBe(true);
    }
  });

  it("the authenticator-move routes take a normal admin session and are limited per account and per address", () => {
    for (const k of MFA_MOVE_ROUTES) {
      const route = routes.find((r) => key(r) === k);
      expect({ route: k, auth: route?.auth, roles: route?.roles }).toEqual({ route: k, auth: "bearer", roles: [...MFA_ROLES].sort() });
    }
    for (const k of MFA_MOVE_LIMITED) {
      const limits = routes.find((r) => key(r) === k)!.limits;
      expect(limits.some((n) => n.endsWith("-user")), k).toBe(true);
      expect(limits.some((n) => n.endsWith("-ip")), k).toBe(true);
    }
  });

  it("every /admin route has a role guard, and only admin roles are in it", () => {
    const admin = routes.filter((r) => r.path.startsWith("/admin/"));
    expect(admin.length).toBeGreaterThan(80);
    for (const route of admin) {
      expect({ route: key(route), auth: route.auth }).toEqual({ route: key(route), auth: "bearer" });
      expect(route.roles, key(route)).not.toBeNull();
      expect(route.roles!.length, key(route)).toBeGreaterThan(0);
      for (const role of route.roles!) expect((ADMIN_ROLES as readonly string[]).includes(role), `${key(route)} lists ${role}`).toBe(true);
    }
  });

  it("every /admin route, and the MFA routes, re-read the account (a revoked admin is stopped at once, everywhere)", () => {
    const admin = routes.filter((r) => r.path.startsWith("/admin/"));
    expect(admin.length).toBeGreaterThan(80);
    // A route added under /admin without liveAdminGuard fails here, by name.
    expect(admin.filter((r) => !r.live).map(key)).toEqual([]);
    for (const k of LIVE_AUTH_ROUTES) expect({ route: k, live: routes.find((r) => key(r) === k)?.live }).toEqual({ route: k, live: true });
    // Admin management is for the super admin alone. The ONE exception is the list of people a ticket can be assigned to (names only), open to every admin role.
    const assignable = "GET /admin/admins/assignable";
    for (const route of routes.filter((r) => r.path.startsWith("/admin/admins") && key(r) !== assignable)) expect({ route: key(route), roles: route.roles }).toEqual({ route: key(route), roles: ["super_admin"] });
    expect(routes.find((r) => key(r) === assignable)?.roles).toEqual([...ADMIN_ROLES].sort());
  });

  it("every investor route is restricted to the investor roles, exactly", () => {
    const investor = routes.filter((r) => INVESTOR_AREAS.some((area) => r.path.startsWith(area)) && !r.path.includes("/dev/"));
    expect(investor.length).toBeGreaterThan(40);
    for (const route of investor) {
      expect({ route: key(route), roles: route.roles }).toEqual({ route: key(route), roles: [...INVESTOR_ROLES].sort() });
    }
  });

  it("every /agent route is restricted to the agent role alone and re-reads the account (a deactivated agent is stopped at once)", () => {
    const agent = routes.filter((r) => r.path.startsWith("/agent/"));
    expect(agent.length).toBeGreaterThan(20);
    for (const route of agent) {
      expect({ route: key(route), auth: route.auth, roles: route.roles, live: route.live }).toEqual({ route: key(route), auth: "bearer", roles: [...AGENT_ROLES].sort(), live: true });
    }
  });

  it("every agent read is scanned by the agent-visibility guard (so no rate, tier, baseAmount or investor detail can reach an agent unseen)", () => {
    const reads = routes.filter((r) => r.method === "GET" && r.path.startsWith("/agent/") && !AGENT_OWN_DATA_PREFIXES.some((p) => r.path.startsWith(p))).map(key);
    expect(reads.length).toBeGreaterThanOrEqual(8);
    // A new GET under /agent fails here until it is added to tests/helpers/agentReads.ts and read for real in tests/agents/agent-visibility.test.ts.
    expect(reads.sort()).toEqual([...AGENT_SCANNED_READS].sort());
  });

  it("the signed-in routes open to any account are exactly the ones listed, and the enrollment routes take the enrollment token", () => {
    const anyAccount = routes.filter((r) => r.auth === "bearer" && r.roles === null).map(key).sort();
    expect(anyAccount).toEqual(Object.keys(ANY_SIGNED_IN_ACCOUNT).sort());
    for (const k of ENROLLMENT_ROUTES) {
      const route = routes.find((r) => key(r) === k)!;
      expect(route.auth).toBe("enrollment");
      // Two-factor sign-in is mandatory for the admin roles alone (agents sign in with a password only).
      expect(route.roles).toEqual([...MFA_ROLES].sort());
    }
  });

  it("the dev-only funds-received route is admin-only and is not part of the production routers", () => {
    const dev = DEV_ROUTER_MOUNTS.flatMap((m) => walk(m.router, m.path));
    expect(dev.map(key)).toEqual(["POST /investments/:id/dev/funds-received"]);
    expect(dev[0].roles).toEqual([...ADMIN_ROLES].sort());
    for (const { router, path } of ROUTER_MOUNTS) expect(walk(router, path).some((r) => r.path.includes("/dev/"))).toBe(false);
  });

  it("matches the reviewed snapshot: who may call what (a change here is a change of access and must be accepted on purpose)", async () => {
    const lines = routes.map((r) => {
      const who = r.auth === "none" ? "public" : r.roles ? r.roles.join(",") : r.auth === "enrollment" ? "enrollment-token" : "any signed-in account";
      const limits = r.limits.length > 0 ? `  [limits: ${r.limits.join(", ")}]` : "";
      const live = r.live ? "  [live-check]" : "";
      return `${key(r).padEnd(70)} ${who}${limits}${live}`;
    });
    await expect(lines.join("\n") + "\n").toMatchFileSnapshot("./route-inventory.snapshot.txt");
  });
});
