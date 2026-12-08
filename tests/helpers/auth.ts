import { signAccessToken } from "../../src/lib/jwt";
import { hasTotpSecret, stepUpCodeNow } from "./totp";

/**
 * An authenticated request's Authorization header for `userId`, without going through the
 * real register/login/MFA HTTP round trip. This signs a real access token with the exact same
 * `signAccessToken` the login/refresh/mfaVerify code paths use — authGuard/roleGuard only ever
 * read claims off that token, never re-derive them from the DB — so this is a faithful
 * shortcut, not a mock of the auth system. With no `roles` the token carries `["investor"]`, as a real
 * sign-up does; pass `roles` for an admin (or `[]` to test a caller holding no role at all). The login/refresh flow itself (including admin MFA)
 * is exercised for real by tests/auth/refresh-rotation.test.ts.
 */
export function authHeaderFor(
  userId: string,
  opts: { roles?: string[]; permissions?: string[] } = {},
): { Authorization: string } {
  const headers = bareAuthHeaderFor(userId, opts);
  // A super admin created by the admin factory also carries a fresh step-up code on every request (see helpers/totp.ts), so a test
  // of an action the super admin takes directly does not have to supply one. The property is read when a request is built.
  if ((opts.roles ?? []).includes("super_admin") && hasTotpSecret(userId)) {
    Object.defineProperty(headers, "X-Step-Up-Code", { enumerable: true, get: () => stepUpCodeNow(userId) });
  }
  return headers;
}

/** The same Authorization header with NO step-up code, for the tests of the step-up itself. */
export function bareAuthHeaderFor(
  userId: string,
  opts: { roles?: string[]; permissions?: string[] } = {},
): { Authorization: string } {
  const token = signAccessToken({
    sub: userId,
    // A registered account holds the investor role (auth/service.ts's register), and every investor route requires it.
    roles: opts.roles ?? ["investor"],
    permissions: opts.permissions ?? [],
  });
  return { Authorization: `Bearer ${token}` };
}
