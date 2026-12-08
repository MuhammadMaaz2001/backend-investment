import jwt from "jsonwebtoken";
import { env } from "../config/env";

/** A token with this scope was issued to an account that must enroll in two-factor sign-in before
 * it may do anything else (an admin who has not enrolled two-factor sign-in): authGuard refuses it everywhere
 * except the enrollment routes (middleware/authGuard.ts's enrollmentGuard). */
export const MFA_ENROLLMENT_SCOPE = "mfa_enrollment";

export interface AccessTokenClaims {
  sub: string;
  roles: string[];
  permissions: string[];
  /** The user's token_version when this was issued; absent (an older token) counts as 0. A route that must stop a revoked
   * admin at once compares it with the database (middleware/liveAdminGuard.ts). */
  tv?: number;
  scope?: typeof MFA_ENROLLMENT_SCOPE;
}

/** `expiresAt` (unix seconds) fixes the expiry instead of starting a new lifetime: a session handed out again inside the refresh grace window must not live longer. */
export function signAccessToken(claims: AccessTokenClaims, options: { expiresAt?: number } = {}): string {
  if (options.expiresAt !== undefined) return jwt.sign({ ...claims, exp: options.expiresAt }, env.JWT_ACCESS_SECRET);
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL as jwt.SignOptions["expiresIn"],
  });
}

/** When an access token this server signed expires (unix seconds). */
export function accessTokenExpiry(token: string): number {
  const exp = (jwt.decode(token) as jwt.JwtPayload | null)?.exp;
  if (typeof exp !== "number") throw new Error("An access token without an expiry was signed.");
  return exp;
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  return jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenClaims & jwt.JwtPayload;
}
