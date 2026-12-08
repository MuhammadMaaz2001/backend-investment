import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";

/** Every user holding one of PAYMENTS_ADMIN_ROLES, deduplicated — the finance-side audience for
 * an admin notification. Lives here rather than in payments/service.ts so investments/ can use
 * it without importing payments/ (which already imports investments/activation.ts). Accepts a
 * `tx` so it can be called from inside a caller's own transaction. */
export async function getPaymentsAdminRecipientUserIds(client: Prisma.TransactionClient | typeof prisma = prisma): Promise<string[]> {
  return getUserIdsWithRoles(PAYMENTS_ADMIN_ROLES, client);
}

/** Every user holding at least one of `roles`, deduplicated. */
export async function getUserIdsWithRoles(roles: string[], client: Prisma.TransactionClient | typeof prisma = prisma): Promise<string[]> {
  const rows = await client.userRole.findMany({
    where: { roleKey: { in: roles }, user: { status: { notIn: ["inactive", "suspended", "closed"] } } },
    select: { userId: true },
    distinct: ["userId"],
  });
  return rows.map((r) => r.userId);
}
