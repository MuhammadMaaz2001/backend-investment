import { prisma } from "../lib/prisma";
import type { Prisma } from "../generated/prisma/client";
import { ConflictError, BadRequestError } from "../errors/AppError";
import { ROLES } from "../config/constants";

/**
 * The one place a user is given roles after registration. There is exactly one super admin: they are
 * exempt from maker-checker (approvals/service.ts), so a second would be a second person who can act
 * alone. Every path that assigns roles — today the two dev scripts, later real admin management —
 * goes through here, and a second `super_admin` is refused.
 *
 * Serialised by a transaction-scoped advisory lock, so two assignments racing for the role cannot both
 * see "nobody holds it yet". (Not a database constraint: the test fixtures write `user_roles` directly,
 * and several suites build more than one super_admin to exercise role behaviour.)
 */
export const SUPER_ADMIN_ROLE_KEY = "super_admin";
const SUPER_ADMIN_LOCK_KEY = "bricketx:super_admin_role";

export interface AssignRolesOptions {
  /** Replace the user's whole role set with `roles` (removing any others) instead of adding to it. */
  replace?: boolean;
}

export async function assignRoles(userId: string, roles: readonly string[], options: AssignRolesOptions = {}): Promise<void> {
  await prisma.$transaction((tx) => assignRolesInTx(tx, userId, roles, options));
}

/** assignRoles inside a transaction the caller owns (the admin lifecycle changes roles atomically with other writes). Same rules. */
export async function assignRolesInTx(tx: Prisma.TransactionClient, userId: string, roles: readonly string[], options: AssignRolesOptions = {}): Promise<void> {
  const known = new Set<string>(ROLES);
  const unknown = roles.filter((r) => !known.has(r));
  if (unknown.length > 0) throw new BadRequestError(`Unknown role: ${unknown.join(", ")}`);

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SUPER_ADMIN_LOCK_KEY}))`;

  if (roles.includes(SUPER_ADMIN_ROLE_KEY)) {
    const other = await tx.userRole.findFirst({ where: { roleKey: SUPER_ADMIN_ROLE_KEY, userId: { not: userId } }, select: { userId: true } });
    if (other) {
      throw new ConflictError("There can be only one super admin, and another account already holds that role.");
    }
  }

  if (options.replace) {
    await tx.userRole.deleteMany({ where: { userId, roleKey: { notIn: [...roles] } } });
  }
  for (const roleKey of roles) {
    await tx.userRole.upsert({
      where: { userId_roleKey: { userId, roleKey } },
      update: {},
      create: { userId, roleKey },
    });
  }
}
