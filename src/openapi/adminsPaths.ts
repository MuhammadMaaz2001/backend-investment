import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import { adminIdParamSchema, adminListResponseSchema, adminResponseSchema, changeAdminRolesSchema, inviteAdminSchema } from "../admins/schema";
import { createAccountResponseSchema, createAccountSchema } from "../accounts/schema";

// Admin management - the super admin's screen (admin only, super_admin alone). Built with the same shared pieces as document.ts.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

const TAG = "Admin Management";
const effect =
  "Audited, and the admin is emailed. Anything that ends their sessions (roles changed, deactivation, MFA reset) moves their token_version on, so it is stopped at once on every money-moving route and at their next refresh elsewhere.";

export function adminsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const adminOk = (description: string) => ({ description, content: { "application/json": { schema: adminResponseSchema } } });
  return {
    "/admin/admins": {
      get: op({
        tags: [TAG],
        summary: "List admins",
        description: "Every account holding an admin role, oldest first: roles, status (invited | active | deactivated), whether MFA is enrolled, last completed sign-in. super_admin only.",
        security: [bearerAuth],
        responses: {
          "200": { description: "The admins", content: { "application/json": { schema: adminListResponseSchema } } },
          "401": notAuthenticated,
          "403": forbidden,
        },
      }),
      post: op({
        tags: [TAG],
        summary: "Invite an admin",
        description: `Creates the account with no password and emails a single-use set-password link (72 hours) to ${"`{ADMIN_PORTAL_URL}/set-password?token=<token>`"}; the page posts the token and a new password to POST /auth/set-password. After setting a password the admin must enrol MFA before they get a session. Roles are admin, finance_admin and compliance_admin - never super_admin. The new admin is announced to the security alert addresses. POST /admin/accounts creates an admin with a password instead. ${effect}`,
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: inviteAdminSchema } } },
        responses: {
          "201": adminOk("The invited admin (status invited)"),
          "401": notAuthenticated,
          "403": forbidden,
          "409": errorResponse("An account with that email address already exists"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/admins/{id}/reinvite": {
      post: op({
        tags: [TAG],
        summary: "Send an invited admin a new set-password link",
        description: "Only while the admin has not set a password yet. The earlier link stops working at once.",
        security: [bearerAuth],
        requestParams: { path: adminIdParamSchema },
        responses: {
          "200": adminOk("The admin, with the new link's expiry"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("Already set a password, or deactivated, or the super admin account"),
        },
      }),
    },
    "/admin/admins/{id}/roles": {
      patch: op({
        tags: [TAG],
        summary: "Change an admin's roles",
        description: `Replaces the whole role set. A change signs the admin out everywhere; sending the roles they already hold changes nothing. ${effect}`,
        security: [bearerAuth],
        requestParams: { path: adminIdParamSchema },
        requestBody: { content: { "application/json": { schema: changeAdminRolesSchema } } },
        responses: {
          "200": adminOk("The admin with their new roles"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("The super admin account cannot be changed from here"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/admins/{id}/deactivate": {
      post: op({
        tags: [TAG],
        summary: "Deactivate an admin",
        description: `They can no longer sign in, refresh a session or reset a password; their sessions end now and any unused invitation link stops working. The super admin cannot deactivate themselves (409). Repeating it changes nothing. ${effect}`,
        security: [bearerAuth],
        requestParams: { path: adminIdParamSchema },
        responses: {
          "200": adminOk("The admin (status deactivated)"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("The super admin account cannot be changed from here"),
        },
      }),
    },
    "/admin/admins/{id}/reactivate": {
      post: op({
        tags: [TAG],
        summary: "Reactivate a deactivated admin",
        description: "They can sign in again with the password they had (an admin who never set one needs a new invitation). Their old sessions stay ended.",
        security: [bearerAuth],
        requestParams: { path: adminIdParamSchema },
        responses: {
          "200": adminOk("The admin"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("The super admin account cannot be changed from here"),
        },
      }),
    },
    "/admin/admins/{id}/reset-mfa": {
      post: op({
        tags: [TAG],
        summary: "Reset an admin's two-factor sign-in",
        description: `Clears their authenticator and recovery codes and signs them out everywhere; at the next sign-in they are asked to enrol again. The admin and the super admin are emailed. ${effect}`,
        security: [bearerAuth],
        requestParams: { path: adminIdParamSchema },
        responses: {
          "200": adminOk("The admin (mfaEnrolled false)"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("The admin has no two-factor sign-in set up, or it is the super admin account"),
        },
      }),
    },
    "/admin/accounts": {
      post: op({
        tags: [TAG],
        summary: "Create an account with a password (investor, admin or agent)",
        description:
          "super_admin only. `kind` says which account: an investor (name, email, password, phone, optional country and agent referral code), an admin (name, email, password, roles - never super_admin) or an agent (name, email, password, optional licence). The password follows the registration rule and is permanent: the person can change it from their security settings. One transaction creates the account, marks its email verified and audits it (never the password); then an email with the sign-in address and password goes to the account's address, and `credentialsEmailSent` says whether the mail provider accepted it (if not, the account still exists and the person can use \"Forgot password\"). An investor starts at KYC like any new investor; a referral code links them to that agent exactly as at sign-up, and a code no agent has, or one of a lapsed or deactivated agent, is 422. An admin still sets up two-factor sign-in at the first sign-in; creating one needs the super admin's current authenticator code in X-Step-Up-Code and is announced to the security alert addresses (also when an admin is invited). An agent signs in with the password alone. An address any account already has - whatever its state, a pending invitation or a closed account included - is 409. At most 20 accounts an hour. The invitation links (POST /admin/admins, POST /admin/agents) remain the other way to create an admin or an agent.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: createAccountSchema } } },
        responses: {
          "201": { description: "The new account, shaped as the admin, agent or investor screens show it", content: { "application/json": { schema: createAccountResponseSchema } } },
          "401": notAuthenticated,
          "403": forbidden,
          "409": errorResponse("An account with this email address already exists"),
          "422": errorResponse("A field is missing or invalid (error.code VALIDATION_ERROR), or the referral code cannot be used: REFERRAL_CODE_UNKNOWN, REFERRAL_CODE_AGENT_LAPSED or REFERRAL_CODE_AGENT_INACTIVE"),
          "429": errorResponse("Too many accounts created in the last hour. A Retry-After header says how long to wait."),
        },
      }),
    },
  };
}
