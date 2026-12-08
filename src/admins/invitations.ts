import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "../generated/prisma/client";
import { ADMIN_INVITATION_TTL_HOURS } from "../config/constants";
import { env } from "../config/env";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { BRAND } from "../config/brand";

/**
 * Set-password links for invited admins and agents. The token is 32 random bytes, emailed once and stored only as its SHA-256. An admin has at
 * most one live link: creating a new one retires the old one in the same transaction (the partial unique index on admin_invitations
 * allows no more), which is what makes a re-invite "kill the old link". Using the link is auth/service.ts's setPassword.
 */

export const ROLE_LABELS: Record<string, string> = {
  admin: "Admin",
  finance_admin: "Finance admin",
  compliance_admin: "Compliance admin",
  super_admin: "Super admin",
  agent: "Agent",
};

export const hashInvitationToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Retires any live link for the user and creates a new one. Returns the token (the only time it exists in plain) and when it expires. */
export async function createInvitation(
  tx: Prisma.TransactionClient,
  userId: string,
  createdBy: string | null,
  now: Date,
): Promise<{ token: string; expiresAt: Date }> {
  await tx.adminInvitation.updateMany({ where: { userId, usedAt: null, revokedAt: null }, data: { revokedAt: now } });
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(now.getTime() + ADMIN_INVITATION_TTL_HOURS * 60 * 60 * 1000);
  await tx.adminInvitation.create({ data: { userId, tokenHash: hashInvitationToken(token), createdBy, createdAt: now, expiresAt } });
  return { token, expiresAt };
}

/** Retires a user's live link without making a new one (deactivation). */
export async function revokeInvitations(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<void> {
  await tx.adminInvitation.updateMany({ where: { userId, usedAt: null, revokedAt: null }, data: { revokedAt: now } });
}

/** Where the link leads: the admin portal for an admin, the agent portal for an agent. */
export type InvitationPortal = "admin" | "agent";

export function invitationLink(token: string, portal: InvitationPortal = "admin"): string {
  return `${portal === "agent" ? env.AGENT_PORTAL_URL : env.ADMIN_PORTAL_URL}/set-password?token=${token}`;
}

/** The invitation email's subject and text. It carries the link (a secret), so it is sent directly rather than through the notifications module. */
export function invitationEmail(user: { displayName: string | null }, roles: string[], token: string, reminder: boolean, portal: InvitationPortal = "admin"): { subject: string; body: string } {
  const roleText = roles.map((r) => ROLE_LABELS[r] ?? r).join(", ");
  const place = portal === "agent" ? "agent" : "admin";
  return {
    subject: reminder ? `Your new ${BRAND.name} ${place} invitation` : `You have been invited to ${BRAND.name} as ${portal === "agent" ? "an agent" : "an admin"}`,
    body: [
      `Hello${user.displayName ? ` ${user.displayName}` : ""},`,
      "",
      reminder
        ? `A new link has been sent for your ${BRAND.name} ${place} account. Any earlier link no longer works.`
        : `You have been invited to the ${place} portal of ${BRAND.name} (${roleText}).`,
      "",
      `Choose your password here: ${invitationLink(token, portal)}`,
      "",
      portal === "agent"
        ? `The link works once and expires in ${ADMIN_INVITATION_TTL_HOURS} hours. After you set a password you can sign in to the agent portal with your email address and that password.`
        : `The link works once and expires in ${ADMIN_INVITATION_TTL_HOURS} hours. After you set a password you will be asked to set up two-factor sign-in with an authenticator app before you can use the portal.`,
      `If you were not expecting this, ignore this email or contact ${env.SUPPORT_EMAIL}.`,
    ].join("\n"),
  };
}

/** Sends the invitation without making the request wait for it. */
export function sendInvitationEmail(user: { id: string; email: string; displayName: string | null }, roles: string[], token: string, reminder: boolean, portal: InvitationPortal = "admin"): void {
  const mail = invitationEmail(user, roles, token, reminder, portal);
  sendEmailInBackground(user.id, user.email, mail.subject, mail.body, "[admins] invitation email failed to send");
}
