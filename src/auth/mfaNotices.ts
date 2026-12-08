import { prisma } from "../lib/prisma";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { BRAND } from "../config/brand";

export type MfaEvent = "enrolled" | "reset" | "recovery_used" | "authenticator_changed";

/**
 * Whenever an admin's two-factor sign-in is set up, cleared, moved to a new authenticator, or a recovery code is used in place of an authenticator code, the admin
 * and the super admin are emailed (one email if they are the same person). Fixed wording: no code, no secret, no address of anything
 * but the admin it concerns. Sent in the background; a failure is logged by user id. Only admins use two-factor sign-in.
 */
export async function notifyMfaEvent(admin: { id: string; email: string }, event: MfaEvent, extra: { remaining?: number; toMoveAuthenticator?: boolean } = {}): Promise<void> {
  const supers = await prisma.user.findMany({
    where: { userRoles: { some: { roleKey: "super_admin" } }, status: { notIn: ["inactive", "suspended", "closed"] } },
    select: { id: true, email: true },
  });
  const recipients = new Map<string, string>([[admin.id, admin.email], ...supers.map((u) => [u.id, u.email] as [string, string])]);

  const what =
    event === "enrolled"
      ? { subject: `Two-factor sign-in was set up on an admin account on ${BRAND.name}`, line: "two-factor sign-in was set up" }
      : event === "reset"
        ? { subject: `Two-factor sign-in was reset on an admin account on ${BRAND.name}`, line: "two-factor sign-in was reset; the admin must set it up again at their next sign-in" }
        : event === "authenticator_changed"
          ? {
              subject: `The authenticator app was changed on an admin account on ${BRAND.name}`,
              line: "two-factor sign-in was moved to a new authenticator app. The old one no longer works, every other session was signed out, and a new set of recovery codes replaced the old ones",
            }
          : {
              subject: `A recovery code was used on an admin account on ${BRAND.name}`,
              line: `a one-time recovery code was used ${extra.toMoveAuthenticator ? "to start moving two-factor sign-in to a new authenticator app" : "to sign in"}${extra.remaining !== undefined ? ` (${extra.remaining} unused ${extra.remaining === 1 ? "code remains" : "codes remain"})` : ""}`,
            };

  for (const [userId, email] of recipients) {
    const own = userId === admin.id;
    sendEmailInBackground(
      userId,
      email,
      what.subject,
      `For the ${BRAND.name} admin account ${admin.email}, ${what.line}. ${own ? "If this was not you, contact your administrator at once." : "If this was not expected, look into it in the admin screen."}`,
      "[auth] mfa notice email failed to send",
    );
  }
}
