import { Request, Response, NextFunction } from "express";
import { UnauthorizedError } from "../errors/AppError";
import { MFA_ENROLLMENT_SCOPE, verifyAccessToken } from "../lib/jwt";

function verify(req: Request, next: NextFunction, allowEnrollmentToken: boolean) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next(new UnauthorizedError("Missing access token"));
  }

  try {
    const claims = verifyAccessToken(header.slice("Bearer ".length));
    // A restricted enrollment-only token (an admin who has not set up two-factor sign-in) opens
    // nothing but the enrollment routes.
    if (claims.scope === MFA_ENROLLMENT_SCOPE && !allowEnrollmentToken) {
      return next(new UnauthorizedError("Finish setting up two-factor sign-in before using the portal"));
    }
    req.user = claims;
    next();
  } catch {
    next(new UnauthorizedError("Invalid or expired access token"));
  }
}

export function authGuard(req: Request, _res: Response, next: NextFunction) {
  verify(req, next, false);
}

/** Like authGuard, but also accepts the restricted enrollment-only token — for the two-factor
 * enrollment routes, which that token exists to reach. */
export function enrollmentGuard(req: Request, _res: Response, next: NextFunction) {
  verify(req, next, true);
}
