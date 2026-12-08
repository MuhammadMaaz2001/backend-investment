import { env } from "../config/env";
import type { AccountKind } from "./schema";
import { BRAND } from "../config/brand";

/**
 * The email that gives a person the account the super admin created for them: where to sign in, the address and the password. It carries a
 * password, so it is sent directly through the mailer, never through the notifications module (which stores what it sends), and nothing about it
 * is logged but the user id of a failed send.
 */
export function credentialsEmail(kind: AccountKind, input: { name: string; email: string; password: string }): { subject: string; body: string } {
  const portal = kind === "investor" ? env.PORTAL_URL : kind === "admin" ? env.ADMIN_PORTAL_URL : env.AGENT_PORTAL_URL;
  const what = kind === "investor" ? `an investor account on ${BRAND.name}` : kind === "admin" ? `an admin account on ${BRAND.name}` : `an agent account on ${BRAND.name}`;
  const next =
    kind === "investor"
      ? "Once you are signed in you can complete your identity verification and start investing."
      : kind === "admin"
        ? "When you first sign in you will be asked to set up two-factor sign-in with an authenticator app; a code is emailed to you to start it."
        : "Once you are signed in you can see the investors linked to you and your commission.";
  return {
    subject: `Your ${BRAND.name} account`,
    body: [
      `Hello ${input.name},`,
      "",
      `${what[0].toUpperCase()}${what.slice(1)} has been created for you.`,
      "",
      `Sign in at: ${portal}`,
      `Email: ${input.email}`,
      `Password: ${input.password}`,
      "",
      next,
      "",
      "Keep this password private. You can change it at any time from your security settings once you are signed in.",
      `If you were not expecting this email, contact ${env.SUPPORT_EMAIL}.`,
    ].join("\n"),
  };
}
