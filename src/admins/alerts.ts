import { env } from "../config/env";
import { prisma } from "../lib/prisma";
import { sendEmail } from "../lib/mailer";
import { logger } from "../lib/logger";
import { ROLE_LABELS } from "./invitations";

/**
 * Every new admin account, invited or created with a password, is announced to SECURITY_ALERT_EMAILS once it has committed: a new admin is exactly
 * what a stolen super-admin session would make to keep its access. The alert names the roles, the new account's id, the time, the address the
 * request came from and the super admin who did it. Never a password, a link or a code. Never throws; a failure is only logged.
 */

export interface NewAdminAlert {
  actorId: string;
  adminId: string;
  roles: readonly string[];
  how: "invited" | "created";
  ip: string | undefined;
  at: Date;
}

export async function sendNewAdminAlert(alert: NewAdminAlert): Promise<void> {
  if (env.SECURITY_ALERT_EMAILS.length === 0) return;
  try {
    const actor = await prisma.user.findUnique({ where: { id: alert.actorId }, select: { email: true } });
    const roles = [...alert.roles].sort().map((r) => ROLE_LABELS[r] ?? r).join(", ");
    const body = [
      alert.how === "invited"
        ? "The super admin invited a new admin. The invitation link lets them choose a password; they must set up two-factor sign-in before they can use the admin portal."
        : "The super admin created a new admin account with a password, which was emailed to the new admin. They must set up two-factor sign-in before they can use the admin portal.",
      "",
      `Roles: ${roles}`,
      `New account: ${alert.adminId}`,
      `Time: ${alert.at.toISOString()}`,
      `From address: ${alert.ip ?? "unknown"}`,
      `Done by: ${actor?.email ?? "unknown"}`,
      "",
      "If this was not expected, sign in to the admin screen and deactivate the account now.",
    ].join("\n");
    const subject = alert.how === "invited" ? "Security alert: a new admin was invited" : "Security alert: a new admin account was created";
    await Promise.allSettled(
      env.SECURITY_ALERT_EMAILS.map((to) =>
        sendEmail(to, subject, body).catch((err: unknown) => {
          logger.error({ err }, "[admins] new-admin security alert failed to send");
        }),
      ),
    );
  } catch (err) {
    logger.error({ err }, "[admins] new-admin security alert could not be prepared");
  }
}
