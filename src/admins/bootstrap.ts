import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { normalizeEmail } from "../lib/email";
import { generateOpaqueToken } from "../lib/otp";
import { hashPassword } from "../lib/password";
import { sendEmail } from "../lib/mailer";
import { SUPER_ADMIN_ROLE_KEY, assignRolesInTx } from "../users/roles";
import { createInvitation, invitationEmail } from "./invitations";

/**
 * Production bootstrap of the one super admin (scripts/bootstrap-super-admin.ts). Runs only while no super admin exists: it creates
 * the account with no password and emails a set-password link; the first sign-in then goes through MFA enrolment like any admin's.
 * It prints and returns no password, token or code. If the email cannot be sent the account it just made is removed again, so the
 * command can simply be run again.
 *
 * The one exception to "refuses if a super admin exists": `resend`, for a super admin who has NEVER set a password (the 72-hour link
 * expired unused). Nobody has had access, so a new link changes nothing about who can get in; once a password has been set it refuses.
 */

export class BootstrapRefusedError extends Error {}

export async function bootstrapSuperAdmin(input: { email: string; name?: string; resend?: boolean }): Promise<{ outcome: "created" | "resent" }> {
  const email = normalizeEmail(input.email);
  const now = new Date();

  const existing = await prisma.userRole.findFirst({ where: { roleKey: SUPER_ADMIN_ROLE_KEY }, include: { user: true } });
  if (existing) {
    const user = existing.user;
    if (!input.resend) throw new BootstrapRefusedError("A super admin already exists, so nothing was changed.");
    if (!user.passwordPending || user.email !== email) {
      throw new BootstrapRefusedError("A super admin already exists and has signed in or does not match this address, so nothing was changed.");
    }
    const invitation = await prisma.$transaction(async (tx) => {
      const created = await createInvitation(tx, user.id, null, now);
      await auditLog(tx, { actor: user.id, action: "super_admin_bootstrap_link_resent", entity: "user", entityId: user.id });
      return created;
    });
    const mail = invitationEmail(user, [SUPER_ADMIN_ROLE_KEY], invitation.token, true);
    await sendEmail(user.email, mail.subject, mail.body);
    return { outcome: "resent" };
  }

  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    throw new BootstrapRefusedError("An account with this address already exists, so nothing was changed.");
  }

  const unusablePassword = await hashPassword(generateOpaqueToken(32));
  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { email, password: unusablePassword, status: "active", emailVerified: false, passwordPending: true, displayName: input.name ?? null, createdAt: now, updatedAt: now },
    });
    await assignRolesInTx(tx, user.id, [SUPER_ADMIN_ROLE_KEY]);
    const invitation = await createInvitation(tx, user.id, null, now);
    await auditLog(tx, { actor: user.id, action: "super_admin_bootstrapped", entity: "user", entityId: user.id });
    return { user, invitation };
  });

  try {
    const mail = invitationEmail(created.user, [SUPER_ADMIN_ROLE_KEY], created.invitation.token, false);
    await sendEmail(created.user.email, mail.subject, mail.body);
  } catch (err) {
    // Nobody has the link: take the account back out so the command can be run again.
    await prisma.$transaction([
      prisma.adminInvitation.deleteMany({ where: { userId: created.user.id } }),
      prisma.userRole.deleteMany({ where: { userId: created.user.id } }),
      prisma.user.delete({ where: { id: created.user.id } }),
    ]);
    throw err;
  }
  return { outcome: "created" };
}
