import { z } from "zod";
import { ADMIN_INVITABLE_ROLES } from "../config/constants";
import { emailAddress } from "../lib/zod";

// Admin management - the super admin's screen. There is exactly one super admin, so super_admin is never an assignable role here.

export const assignableRoles = z
  .array(z.enum(ADMIN_INVITABLE_ROLES))
  .min(1, "Choose at least one role")
  .refine((roles) => new Set(roles).size === roles.length, { message: "Each role can be listed once" })
  .meta({ description: "admin | finance_admin | compliance_admin. Never super_admin." });

export const inviteAdminSchema = z.strictObject({
  email: emailAddress,
  name: z.string().trim().min(1).max(200),
  roles: assignableRoles,
});
export type InviteAdminInput = z.infer<typeof inviteAdminSchema>;

export const changeAdminRolesSchema = z.strictObject({ roles: assignableRoles });
export type ChangeAdminRolesInput = z.infer<typeof changeAdminRolesSchema>;

export const adminIdParamSchema = z.object({ id: z.string().uuid() });

// --- Response shapes (openapi/document.ts only) ---

export const adminEntity = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().nullable().meta({ description: "The name given at invitation; null for an admin created some other way." }),
  roles: z.array(z.string()),
  isSuperAdmin: z.boolean(),
  status: z.enum(["invited", "active", "deactivated"]).meta({ description: "invited = a link was sent and no password has been set yet; deactivated = cannot sign in." }),
  mfaEnrolled: z.boolean(),
  lastSignInAt: z.string().datetime().nullable().meta({ description: "A completed sign-in (password and, for an admin, the second factor). Refreshing a session does not count." }),
  createdAt: z.string().datetime(),
  invitationExpiresAt: z.string().datetime().nullable().meta({ description: "When the live set-password link expires; null unless status is invited." }),
});
export type AdminView = z.infer<typeof adminEntity>;

export const adminResponseSchema = z.object({ admin: adminEntity });
export const adminListResponseSchema = z.object({ admins: z.array(adminEntity) });
