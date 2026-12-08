import { env } from "../config/env";
import { sendEmail } from "../lib/mailer";
import { logger } from "../lib/logger";
import type { MoveFactor } from "../security/mfaEnrollment";

/**
 * An admin moved their authenticator to a new phone (auth/mfaMove.ts): announced to SECURITY_ALERT_EMAILS once it has committed, because a
 * replaced authenticator is exactly what someone holding a stolen password and code would do to keep the account. Names the account by id,
 * the factor that opened the move, the time and the address. Never an email address, a code or a secret. Never throws; a failure is only logged.
 */
export async function sendAuthenticatorChangedAlert(alert: { userId: string; factor: MoveFactor | null; ip: string | undefined; at: Date }): Promise<void> {
  if (env.SECURITY_ALERT_EMAILS.length === 0) return;
  const factor = alert.factor === "recovery_code" ? "password, a recovery code and an emailed code" : alert.factor === "totp" ? "password and a code from the old authenticator" : "password and a second factor";
  const body = [
    "An admin moved their two-factor sign-in to a new authenticator app. The old authenticator no longer works, every other session of theirs was signed out, and they were given a new set of recovery codes.",
    "",
    `Account: ${alert.userId}`,
    `Confirmed with: ${factor}`,
    `Time: ${alert.at.toISOString()}`,
    `From address: ${alert.ip ?? "unknown"}`,
    "",
    "If this was not expected, act now: the super admin can reset an admin's two-factor sign-in in the admin screen; the super admin's own can be reset only by someone with access to the server.",
  ].join("\n");
  await Promise.allSettled(
    env.SECURITY_ALERT_EMAILS.map((to) =>
      sendEmail(to, "Security alert: an admin's authenticator was changed", body).catch((err: unknown) => {
        logger.error({ err }, "[auth] authenticator-changed security alert failed to send");
      }),
    ),
  );
}
