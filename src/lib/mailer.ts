import { Resend } from "resend";
import { env } from "../config/env";
import { writeOutboxEmail } from "./devOutbox";
import { realEmailAllowed } from "./mailPolicy";
import { isRecipientAllowed } from "./emailAllowlist";
import { isReservedEmailDomain } from "./reservedEmailDomains";
import { logger } from "./logger";

const resend = new Resend(env.RESEND_API_KEY);

// `body`/`html` and the recipient are intentionally never logged — callers in auth/service.ts put raw
// OTPs and password-reset tokens in `body`, and CLAUDE.md forbids secrets and PII in logs. What is logged is the
// subject and the provider's message id, which is enough to find the send in the provider's own dashboard.
// `html` is optional (existing OTP/password-reset callers pass text only, unchanged) — the
// notifications module (src/notifications/templates.ts) is the first caller to pass both, per
// the "plain text and HTML, both readable" requirement. Still the one mail path through Resend
// — no second client/integration added for this.
// `headers`: extra mail headers, today only an investor update email's List-Unsubscribe pair (notifications/dispatch.ts). A future SES
// sender must carry them too.
export async function sendEmail(to: string, subject: string, body: string, html?: string, headers?: Record<string, string>): Promise<void> {
  // A server with EMAIL_ALLOWED_RECIPIENTS set (staging, whose data was copied from development) mails only those addresses and
  // domains. Anything else goes nowhere, not even the outbox, and is not a failure; notification rows are marked `skipped` before
  // they get here (notifications/dispatch.ts, digest.ts). Never the recipient in the log.
  if (!isRecipientAllowed(to, env.EMAIL_ALLOWED_RECIPIENTS)) {
    logger.info({ subject }, "[mailer] not sent: the recipient is not on EMAIL_ALLOWED_RECIPIENTS");
    return;
  }

  // Development only (env.ts refuses to start in production with this on): keep a local copy first, so a
  // code can be read even when the real send below fails or goes nowhere. Never blocks the send.
  if (env.DEV_EMAIL_OUTBOX) {
    try {
      writeOutboxEmail({ to, subject, text: body, html });
    } catch (err) {
      logger.error({ err }, "[mailer] could not write the development outbox");
    }
  }

  // Development (and any dev script) sends nothing to the real provider: the copy above is the email. Not a failure, so a queued
  // notification is marked sent, and nothing about it (recipient, text) is logged.
  if (!realEmailAllowed(env.EMAIL_SEND_REAL)) {
    logger.info({ subject }, "[mailer] not sent: development email goes to the local outbox only");
    return;
  }

  // A reserved test domain (.test, .local, example.com...: lib/reservedEmailDomains.ts) can never receive email: never handed to the
  // provider, in any environment. Placed after the outbox, so development still reads its codes there. Not a failure; never the address.
  if (isReservedEmailDomain(to)) {
    logger.info({ subject }, "[mailer] not sent: the recipient is at a reserved test domain");
    return;
  }

  const { data, error } = await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    subject,
    text: body,
    ...(html ? { html } : {}),
    ...(headers ? { headers } : {}),
  });

  if (error) {
    // Never the recipient: a provider's message can quote the address, so only its kind is kept.
    logger.error({ subject, reason: error.name }, "[mailer] send failed");
    throw new Error(`Failed to send email (${error.name})`);
  }

  logger.info({ subject, messageId: data?.id }, "[mailer] sent");
}
