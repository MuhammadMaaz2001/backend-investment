import { Request, Response, NextFunction } from "express";
import { ForbiddenError } from "../errors/AppError";

// Must run after authGuard — reads roles off the verified access token's claims (embedded
// at login/refresh from user_roles, see auth/service.ts's getRolesAndPermissions), not a
// fresh DB read. Rejects with 403 if none of the caller's roles are in `roles`.
//
// The returned function carries the list it was built with as `.roles`, which is what lets
// tests/security/route-inventory.test.ts read every route's allowed roles straight off the router.
export function roleGuard(roles: string[]) {
  const guard = (req: Request, _res: Response, next: NextFunction) => {
    const callerRoles = req.user?.roles ?? [];
    const allowed = callerRoles.some((r) => roles.includes(r));
    if (!allowed) {
      return next(new ForbiddenError("You do not have permission to perform this action"));
    }
    next();
  };
  return Object.assign(guard, { roles: [...roles] });
}
