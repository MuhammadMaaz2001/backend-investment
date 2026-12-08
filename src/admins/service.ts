import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import { ADMIN_ROLES, SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { env } from "../config/env";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { normalizeEmail } from "../lib/email";
import { generateOpaqueToken } from "../lib/otp";
import { hashPassword } from "../lib/password";
import { notifyMfaEvent } from "../auth/mfaNotices";
import { closeEnrollment, closeMove } from "../security/mfaEnrollment";
import { revokeAllFamilies } from "../security/refreshTokens";
import { SUPER_ADMIN_ROLE_KEY, assignRolesInTx } from "../users/roles";
import { ROLE_LABELS, createInvitation, revokeInvitations, sendInvitationEmail } from "./invitations";
import { sendNewAdminAlert } from "./alerts";
import type { AdminView, ChangeAdminRolesInput, InviteAdminInput } from "./schema";
import { BRAND } from "../config/brand";

/**
 * The admin lifecycle, for the super admin alone (admins/routes.ts). There is no maker-checker here: one super admin, protected by
 * MFA, creates, changes and deactivates admins. Every action is audited in the transaction that makes it and emailed to the admin
 * it concerns; whatever ends a session (roles changed, deactivation, MFA reset) bumps users.token_version and revokes the refresh
 * tokens, so it takes effect at once on the routes that re-check (middleware/liveAdminGuard.ts) and at the next refresh elsewhere.
 * The super admin's own account is never touched from here (no second one exists to undo a mistake).
 */

type Tx = Prisma.TransactionClient;
const isBlocked = (status: string) => SIGN_IN_BLOCKED_STATUSES.includes(status);
const labels = (roles: string[]) => roles.map((r) => ROLE_LABELS[r] ?? r).join(", ");

interface AdminRow {
  id: string;
  email: string;
  displayName: string | null;
  status: string;
  passwordPending: boolean;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  lastSignInAt: Date | null;
  createdAt: Date;
  userRoles: { roleKey: string }[];
}

function toView(user: AdminRow, invitationExpiresAt: Date | null): AdminView {
  const roles = user.userRoles.map((r) => r.roleKey).sort();
  const status = isBlocked(user.status) ? "deactivated" : user.passwordPending ? "invited" : "active";
  return {
    id: user.id,
    email: user.email,
    name: user.displayName,
    roles,
    isSuperAdmin: roles.includes(SUPER_ADMIN_ROLE_KEY),
    status,
    mfaEnrolled: user.twoFactorEnabled && !!user.twoFactorSecret,
    lastSignInAt: user.lastSignInAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    invitationExpiresAt: status === "invited" ? (invitationExpiresAt?.toISOString() ?? null) : null,
  };
}

const ADMIN_SELECT = {
  id: true,
  email: true,
  displayName: true,
  status: true,
  passwordPending: true,
  twoFactorEnabled: true,
  twoFactorSecret: true,
  lastSignInAt: true,
  createdAt: true,
  userRoles: { select: { roleKey: true } },
} satisfies Prisma.UserSelect;

async function liveInvitationExpiries(db: Tx | typeof prisma, userIds: string[]): Promise<Map<string, Date>> {
  if (userIds.length === 0) return new Map();
  const rows = await db.adminInvitation.findMany({
    where: { userId: { in: userIds }, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { userId: true, expiresAt: true },
  });
  return new Map(rows.map((r) => [r.userId, r.expiresAt]));
}

async function viewOf(db: Tx | typeof prisma, id: string): Promise<AdminView> {
  const user = await db.user.findUniqueOrThrow({ where: { id }, select: ADMIN_SELECT });
  return toView(user, (await liveInvitationExpiries(db, [id])).get(id) ?? null);
}

/** Every user holding an admin role, oldest first. */
export async function listAdmins(): Promise<AdminView[]> {
  const users = await prisma.user.findMany({
    where: { userRoles: { some: { roleKey: { in: [...ADMIN_ROLES] } } } },
    select: ADMIN_SELECT,
    orderBy: { createdAt: "asc" },
  });
  const expiries = await liveInvitationExpiries(prisma, users.map((u) => u.id));
  return users.map((u) => toView(u, expiries.get(u.id) ?? null));
}

/**
 * Locks and loads the admin an action is about. Not found if the id is not an admin at all; refused if it is the super admin (which
 * includes the caller: the super admin cannot deactivate, re-role or reset themselves).
 */
async function lockManagedAdmin(tx: Tx, actorId: string, id: string, selfMessage: string) {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
  const user = await tx.user.findUnique({ where: { id }, select: ADMIN_SELECT });
  const roles = user?.userRoles.map((r) => r.roleKey) ?? [];
  if (!user || !roles.some((r) => (ADMIN_ROLES as readonly string[]).includes(r))) throw new NotFoundError("Admin");
  if (id === actorId) throw new ConflictError(selfMessage);
  if (roles.includes(SUPER_ADMIN_ROLE_KEY)) throw new ConflictError("The super admin account cannot be changed from here.");
  return { user, roles };
}

/** Ends every session the admin has: after the transaction that bumped token_version has committed. */
async function endSessions(userId: string): Promise<void> {
  await revokeAllFamilies(userId);
  await closeEnrollment(userId);
  await closeMove(userId);
}

export interface NewAdminAccount {
  email: string;
  name: string;
  roles: readonly string[];
  /** The stored hash: of the admin's real password, or of a random value nobody knows while `passwordPending`. */
  passwordHash: string;
  passwordPending: boolean;
  emailVerified: boolean;
}

/** The admin's user and roles inside the caller's transaction (assignRolesInTx refuses a second super admin). The caller has checked the email is free. */
export async function createAdminAccountInTx(tx: Tx, input: NewAdminAccount, now: Date) {
  const user = await tx.user.create({
    data: { email: input.email, password: input.passwordHash, status: "active", emailVerified: input.emailVerified, passwordPending: input.passwordPending, displayName: input.name, createdAt: now, updatedAt: now },
  });
  await assignRolesInTx(tx, user.id, input.roles);
  return user;
}

/** The admin as the admin-management screen shows them. */
export const getAdminView = (id: string): Promise<AdminView> => viewOf(prisma, id);

export async function inviteAdmin(actorId: string, input: InviteAdminInput, ip: string | undefined): Promise<AdminView> {
  const email = normalizeEmail(input.email);
  // No password exists yet: the stored one is the hash of a random value nobody knows, and password_pending says so.
  const unusablePassword = await hashPassword(generateOpaqueToken(32));
  const now = new Date();

  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw new ConflictError("An account with this email address already exists.");
      }
      const user = await createAdminAccountInTx(tx, { email, name: input.name, roles: input.roles, passwordHash: unusablePassword, passwordPending: true, emailVerified: false }, now);
      const invitation = await createInvitation(tx, user.id, actorId, now);
      await auditLog(tx, {
        actor: actorId,
        action: "admin_invited",
        entity: "user",
        entityId: user.id,
        details: { roles: [...input.roles].sort(), linkExpiresAt: invitation.expiresAt.toISOString() },
        ip,
      });
      return { user, invitation };
    });
  } catch (err) {
    // Two invitations for one address at the same moment: the loser is told what the winner's account is.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new ConflictError("An account with this email address already exists.");
    }
    throw err;
  }

  sendInvitationEmail(created.user, input.roles, created.invitation.token, false);
  await sendNewAdminAlert({ actorId, adminId: created.user.id, roles: input.roles, how: "invited", ip, at: new Date() });
  return viewOf(prisma, created.user.id);
}

/** A fresh link for an admin who has not set a password yet; the old link stops working at once. */
export async function reinviteAdmin(actorId: string, id: string, ip: string | undefined): Promise<AdminView> {
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const { user, roles } = await lockManagedAdmin(tx, actorId, id, "You cannot re-invite your own account.");
    if (isBlocked(user.status)) throw new ConflictError("This admin is deactivated. Reactivate them first.");
    if (!user.passwordPending) throw new ConflictError("This admin has already set a password, so there is nothing to resend.");
    const invitation = await createInvitation(tx, id, actorId, now);
    await auditLog(tx, { actor: actorId, action: "admin_reinvited", entity: "user", entityId: id, details: { linkExpiresAt: invitation.expiresAt.toISOString() }, ip });
    return { user, roles, invitation };
  });
  sendInvitationEmail(result.user, result.roles, result.invitation.token, true);
  return viewOf(prisma, id);
}

/** Replaces the admin's roles. Effective at once: token_version moves on and their sessions end. */
export async function changeAdminRoles(actorId: string, id: string, input: ChangeAdminRolesInput, ip: string | undefined): Promise<AdminView> {
  const next = [...input.roles].sort();
  const changed = await prisma.$transaction(async (tx) => {
    const { user, roles } = await lockManagedAdmin(tx, actorId, id, "You cannot change the roles of your own account.");
    const before = [...roles].sort();
    if (before.join(",") === next.join(",")) return null;
    await assignRolesInTx(tx, id, next, { replace: true });
    await tx.user.update({ where: { id }, data: { tokenVersion: { increment: 1 }, updatedAt: new Date() } });
    await auditLog(tx, { actor: actorId, action: "admin_roles_changed", entity: "user", entityId: id, details: { from: before, to: next }, ip });
    return { user, before };
  });
  if (changed) {
    await endSessions(id);
    sendEmailInBackground(
      changed.user.id,
      changed.user.email,
      `Your ${BRAND.name} admin roles were changed`,
      `Your roles in the admin portal are now: ${labels(next)} (before: ${labels(changed.before)}). The change applies immediately and you have been signed out; sign in again to continue. If you did not expect this, contact ${env.SUPPORT_EMAIL}.`,
      "[admins] roles-changed email failed to send",
    );
  }
  return viewOf(prisma, id);
}

/** Deactivates the admin: no sign-in, no refresh, no password reset; sessions end now; any unused invitation link stops working. */
export async function deactivateAdmin(actorId: string, id: string, ip: string | undefined): Promise<AdminView> {
  const changed = await prisma.$transaction(async (tx) => {
    const { user } = await lockManagedAdmin(tx, actorId, id, "You cannot deactivate your own account.");
    if (isBlocked(user.status)) return null;
    const now = new Date();
    await tx.user.update({ where: { id }, data: { status: "inactive", tokenVersion: { increment: 1 }, updatedAt: now } });
    await revokeInvitations(tx, id, now);
    await auditLog(tx, { actor: actorId, action: "admin_deactivated", entity: "user", entityId: id, ip });
    return user;
  });
  if (changed) {
    await endSessions(id);
    sendEmailInBackground(
      changed.id,
      changed.email,
      `Your ${BRAND.name} admin account was deactivated`,
      `Your ${BRAND.name} admin account has been deactivated and you have been signed out everywhere. If you think this is a mistake, contact ${env.SUPPORT_EMAIL}.`,
      "[admins] deactivation email failed to send",
    );
  }
  return viewOf(prisma, id);
}

export async function reactivateAdmin(actorId: string, id: string, ip: string | undefined): Promise<AdminView> {
  const changed = await prisma.$transaction(async (tx) => {
    const { user } = await lockManagedAdmin(tx, actorId, id, "You cannot reactivate your own account.");
    if (!isBlocked(user.status)) return null;
    await tx.user.update({ where: { id }, data: { status: "active", updatedAt: new Date() } });
    await auditLog(tx, { actor: actorId, action: "admin_reactivated", entity: "user", entityId: id, ip });
    return user;
  });
  if (changed) {
    sendEmailInBackground(
      changed.id,
      changed.email,
      `Your ${BRAND.name} admin account was reactivated`,
      `Your ${BRAND.name} admin account has been reactivated. ${changed.passwordPending ? "You have not set a password yet; ask your administrator to send you a new invitation." : "You can sign in again."}`,
      "[admins] reactivation email failed to send",
    );
  }
  return viewOf(prisma, id);
}

/** Clears the admin's authenticator (and any change to a new one waiting to be confirmed) and recovery codes and ends their sessions; they enrol again at the next sign-in. */
export async function resetAdminMfa(actorId: string, id: string, ip: string | undefined): Promise<AdminView> {
  const changed = await prisma.$transaction(async (tx) => {
    const { user } = await lockManagedAdmin(tx, actorId, id, "You cannot reset the two-factor sign-in of your own account.");
    if (!user.twoFactorEnabled && !user.twoFactorSecret) throw new ConflictError("This admin has no two-factor sign-in set up.");
    await tx.user.update({
      where: { id },
      data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorPendingExpiresAt: null, tokenVersion: { increment: 1 }, updatedAt: new Date() },
    });
    await tx.mfaRecoveryCode.deleteMany({ where: { userId: id } });
    await auditLog(tx, { actor: actorId, action: "admin_mfa_reset", entity: "user", entityId: id, ip });
    return user;
  });
  await endSessions(id);
  await notifyMfaEvent(changed, "reset");
  return viewOf(prisma, id);
}
