/**
 * Which client each route is for, so each frontend generates its client from its own OpenAPI document (`/openapi/<audience>.json`) and a
 * route meant for one portal never reaches another portal's code. The one rule, read off the path: `/auth/*` is shared by every portal;
 * `/admin/*` is admin-web's; `/agent/*` is agent-web's; the few public non-auth routes go with the investor; everything else is the investor's.
 * The one exception inside `/auth/*`: the staff-only sign-in steps (STAFF_AUTH_PATHS) are left out of the investor's document.
 * tests/openapi/audiences.test.ts holds every mounted route to it, and checks each route's guard agrees with the audience it lands in.
 */
export type Audience = "investor" | "admin" | "agent" | "auth" | "staff_auth" | "public";

/**
 * The documents served beside the full `/openapi.json`, and which audiences each holds. `auth` is in all three; `staff_auth` in the admin's
 * and agent's, never the investor's; `public` only in the investor's.
 */
export const AUDIENCE_DOCUMENTS = {
  investor: ["investor", "auth", "public"],
  admin: ["admin", "auth", "staff_auth"],
  agent: ["agent", "auth", "staff_auth"],
} as const satisfies Record<string, readonly Audience[]>;
export type AudienceDocument = keyof typeof AUDIENCE_DOCUMENTS;

// Routes no token guards that are not under /auth: a preview link is its own credential (investor-web's preview page), as is an update
// email's "stop these emails" token (investor-web's unsubscribe page, and a mail client's one-click button); the liveness probe and
// the Airwallex webhook are called by machines, not by a portal. Express-style or OpenAPI-style parameters are both accepted (normalised below).
const PUBLIC_PATHS = new Set(["/health", "/aw-webhook", "/packages/{id}/preview", "/email/unsubscribe", "/email/unsubscribe/one-click"]);

// Sign-in steps under /auth that no investor ever takes, so the investor document (investor-web and the mobile app) never carries them:
// admin MFA enrolment, recovery codes and moving the authenticator (investors are never asked for MFA), and setting the password of an invited or directly created
// staff account. The routes themselves are unchanged; only which documents describe them.
export const STAFF_AUTH_PATHS: ReadonlySet<string> = new Set([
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
]);

// A route whose path sits in one audience's area but is another's tool. The one today is a development-only shortcut (routerMounts.ts's
// DEV_ROUTER_MOUNTS, never in production, not in any document) that lets an admin mark an investment funded.
const OVERRIDES: Record<string, Audience> = {
  "/investments/{id}/dev/funds-received": "admin",
};

/** `/packages/:id/preview` → `/packages/{id}/preview`, so Express routes and OpenAPI paths classify alike. */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

export function audienceOf(path: string): Audience {
  const p = toOpenApiPath(path);
  if (p in OVERRIDES) return OVERRIDES[p];
  if (PUBLIC_PATHS.has(p)) return "public";
  if (STAFF_AUTH_PATHS.has(p)) return "staff_auth";
  if (under(p, "/auth")) return "auth";
  if (under(p, "/admin")) return "admin";
  if (under(p, "/agent")) return "agent";
  return "investor";
}
