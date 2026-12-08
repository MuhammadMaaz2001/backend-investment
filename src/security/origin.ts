import type { NextFunction, Request, Response } from "express";
import type { CorsOptions } from "cors";
import { env } from "../config/env";
import { ForbiddenError } from "../errors/AppError";

/**
 * The browser origins allowed to talk to this API with credentials: PORTAL_URL and ADMIN_PORTAL_URL (config/env.ts).
 * One list serves two checks — CORS (which sites may read responses) and the Origin check on the two cookie-driven
 * routes, refresh and logout (which sites may cause them to run at all).
 */

export function isAllowedOrigin(origin: string, allowed: readonly string[] = env.CORS_ALLOWED_ORIGINS): boolean {
  return allowed.includes(origin);
}

export function corsOptions(allowed: readonly string[] = env.CORS_ALLOWED_ORIGINS): CorsOptions {
  return {
    // No Origin header means a non-browser caller (curl, a server, the test client): CORS does not apply to it.
    // A browser always sends one on a cross-site request, and it must be on the list.
    origin: (origin, callback) => callback(null, origin === undefined || isAllowedOrigin(origin, allowed)),
    credentials: true,
    // Without this a browser hides every response header but the CORS-safelisted few, so the frontends could not read these.
    // Retry-After: how long to wait after a 429. The rest belong to the audit log CSV export (auditLogs/controller.ts): the file name and the row cap.
    exposedHeaders: ["Retry-After", "Content-Disposition", "X-Export-Row-Count", "X-Export-Row-Limit", "X-Export-Total-Matching", "X-Export-Truncated"],
  };
}

/**
 * For routes that act on a cookie the browser attaches by itself (refresh, logout): when the request names a site
 * (Origin, or failing that Referer) that is not on the list, refuse it. A request naming neither comes from something
 * that is not a browser page and cannot be a forged cross-site form or fetch, so it passes.
 */
export function requireAllowedOrigin(allowed: readonly string[] = env.CORS_ALLOWED_ORIGINS) {
  return (req: Request, _res: Response, next: NextFunction) => {
    let origin = req.get("origin");
    if (origin === undefined) {
      const referer = req.get("referer");
      if (referer) {
        try {
          origin = new URL(referer).origin;
        } catch {
          origin = "invalid";
        }
      }
    }
    if (origin === undefined || isAllowedOrigin(origin, allowed)) return next();
    next(new ForbiddenError("This request did not come from an allowed site"));
  };
}
