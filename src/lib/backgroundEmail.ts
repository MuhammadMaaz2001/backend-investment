import { sendEmail } from "./mailer";
import { logger } from "./logger";

/**
 * Sends an email without making the request wait for it. The mail provider's round trip is by far the longest step a request that
 * SENDS something has over one that does not — and which addresses send something is exactly what the sign-in routes must not
 * reveal. So the request never awaits the send; a failure is logged by user id (never the address or the body). The returned
 * promise never rejects; tests await it through the mailer stub.
 */
export function sendEmailInBackground(userId: string, email: string, subject: string, body: string, failureMessage: string): void {
  sendEmail(email, subject, body).catch((err: unknown) => {
    logger.error({ userId, err }, failureMessage);
  });
}
