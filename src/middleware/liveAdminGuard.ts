import { Request, Response, NextFunction } from "express";
import { SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { UnauthorizedError } from "../errors/AppError";
import { prisma } from "../lib/prisma";

/**
 * For routes that move money (and the admin-management and MFA-enrolment routes): the access token's claims are not enough.
 * authGuard trusts a token for its whole life (15 minutes), so an admin who was deactivated, lost a role or had their sessions
 * ended could keep acting until it expired. This re-reads the user from the database on every request:
 *   - the account must exist and not be deactivated or suspended,
 *   - the token's token_version must equal the user's current one (ending sessions bumps it),
 *   - the roles used by the role guards after it are the user's roles NOW, not the ones the token was signed with.
 * Must run after authGuard/enrollmentGuard. The returned function carries `.liveCheck` so tests/security/route-inventory.test.ts
 * can see which routes have it.
 */
export const SESSION_ENDED_MESSAGE = "Your session has ended. Please sign in again.";

async function check(req: Request, _res: Response, next: NextFunction) {
  const claims = req.user;
  if (!claims) return next(new UnauthorizedError("Missing access token"));
  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: { status: true, tokenVersion: true, userRoles: { select: { roleKey: true } } },
  });
  if (!user || SIGN_IN_BLOCKED_STATUSES.includes(user.status) || user.tokenVersion !== (claims.tv ?? 0)) {
    return next(new UnauthorizedError(SESSION_ENDED_MESSAGE));
  }
  req.user = { ...claims, roles: user.userRoles.map((r) => r.roleKey) };
  next();
}

export const liveAdminGuard = Object.assign(check, { liveCheck: true as const });

/** The same live check for the agent portal (/agent): an agent who was deactivated or whose sessions were ended is stopped at once. Named apart so the route inventory can tell which guard stands in front of which route. */
export const liveAgentGuard = Object.assign(check, { liveCheck: true as const });
