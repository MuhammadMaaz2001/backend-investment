import { Router, Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { ADMIN_ROLES, SIGN_IN_BLOCKED_STATUSES, TICKET_ADMIN_ROLES } from "../config/constants";

/**
 * The people a ticket (or anything else assignable) can be given to: active admin and super admin users, as {id, name} only. Any admin role may
 * ask, because assigning is offered to people who cannot manage admins. `name` is the name given at invitation, or the sign-in address when none was.
 * An account that has not set a password yet cannot act, so it is not offered. Mounted at /admin/admins/assignable, BEFORE /admin/admins (super admin only).
 */
export async function listAssignableAdmins() {
  const users = await prisma.user.findMany({
    where: { status: { notIn: [...SIGN_IN_BLOCKED_STATUSES] as never[] }, passwordPending: false, userRoles: { some: { roleKey: { in: TICKET_ADMIN_ROLES } } } },
    select: { id: true, displayName: true, email: true },
    orderBy: [{ displayName: "asc" }, { email: "asc" }],
  });
  return { admins: users.map((u) => ({ id: u.id, name: u.displayName?.trim() || u.email })) };
}

export const assignableAdminsRouter = Router();
assignableAdminsRouter.use(authGuard, liveAdminGuard, roleGuard([...ADMIN_ROLES]));
assignableAdminsRouter.get("/", async (_req: Request, res: Response) => {
  res.status(200).json(await listAssignableAdmins());
});
