import type { ZodOpenApiOperationObject, ZodOpenApiPathsObject, ZodOpenApiResponseObject } from "zod-openapi";
import { deletionIdParamSchema, deletionInvestorIdParamSchema, deletionPreviewSchema } from "../deletion/schema";

// Permanent delete (deletion/): a preview and a DELETE for each of eight kinds. Several of these paths already exist with other methods, so the
// operations are MERGED into the assembled paths (withDeletionPaths), never spread over them.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

interface KindDoc {
  path: string;
  tag: string;
  what: string;
  rule: string;
  roles: string;
  investorParam?: boolean;
}

const ADMIN_ROLES = "role: admin | super_admin.";

const KINDS: KindDoc[] = [
  {
    path: "/admin/packages/{id}",
    tag: "Packages",
    what: "a draft package",
    roles: ADMIN_ROLES,
    rule: "Only a draft that nobody has invested in (no investment of any status, drafts included) and that was never published (no version history). Internal notes, published updates, profit periods, pools, maturity plans naming it, support requests, historical performance, ledger accounts or an approval about it also block it. Its content, draft updates, preview links, bank details and every stored file go with it.",
  },
  { path: "/admin/spvs/{id}", tag: "SPVs", what: "an SPV", roles: ADMIN_ROLES, rule: "Only one with no category. Otherwise deactivate it (PATCH active:false)." },
  {
    path: "/admin/categories/{id}",
    tag: "Categories",
    what: "a category",
    roles: ADMIN_ROLES,
    rule: "Only one never used: no package or investment allocation, ledger account or ledger correction names it, and no gallery, site or asset is grouped under it. Otherwise deactivate it.",
  },
  {
    path: "/admin/investments/{id}",
    tag: "Admin Investments",
    what: "an unsigned draft investment",
    roles: "role: admin | super_admin (not finance_admin).",
    rule: "Only one still in draft with nothing signed, no money recorded, no approval, no support request, and not a reinvestment. Its status history and unsigned agreement (and any signature image uploaded for it) go with it.",
  },
  {
    path: "/admin/investors/{investorId}",
    tag: "Investors",
    what: "a test investor account",
    roles: "role: admin | super_admin (not finance_admin).",
    rule: "Only an account with no money history (no ledger account, no investment beyond unsigned drafts, no signed agreement, refund, withdrawal, statement or commission) whose identity checks never received any decision and never screened as a possible or confirmed match. A support request, a filed document, an agent's notes or an approved change of agent also block it. The account, its unsigned drafts, its whole KYC case and documents, its bank details and their history go with it; its sessions end.",
    investorParam: true,
  },
  {
    path: "/admin/agents/{id}",
    tag: "Admin Agents",
    what: "an agent who never signed in",
    roles: "role: admin | super_admin.",
    rule: "Only an agent who never signed in, however the account was made, with no linked investor or investment, no commission, notes or bank details, and no lapse or capability history. Otherwise deactivate it.",
  },
  {
    path: "/admin/admins/{id}",
    tag: "Admin Management",
    what: "an admin who never signed in",
    roles: "role: super_admin ONLY.",
    rule: "Only an admin (admin, finance_admin or compliance_admin; never the super admin) who never signed in, however the account was made, and whom no record names as having acted. Otherwise deactivate it.",
  },
  {
    path: "/admin/esign/templates/{id}",
    tag: "E-Sign Admin",
    what: "a draft agreement version",
    roles: ADMIN_ROLES,
    rule: "Only a draft (a published or archived version is kept for good: signed agreements point at it) with no publish request waiting (withdraw it first; a withdrawn or rejected one stays in the history), no agreement started on it and was not copied into another version. Its signers and boxes go with it; its PDF too, unless another version uses the same file.",
  },
];

export function deletionPaths(s: Shared): ZodOpenApiPathsObject {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string) => ({ description, content: { "application/json": { schema: deletionPreviewSchema } } }) as ZodOpenApiResponseObject;
  const paths: ZodOpenApiPathsObject = {};
  for (const k of KINDS) {
    const params = { path: k.investorParam ? deletionInvestorIdParamSchema : deletionIdParamSchema };
    paths[`${k.path}/deletion`] = {
      get: op({
        tags: [k.tag],
        summary: `Check whether ${k.what} can be deleted permanently`,
        description: `${k.roles} ${k.rule} Writes nothing. \`deletable\` is false when \`blockers\` is not empty; \`willDelete\` counts the related rows that would go with it. Show this in the confirm dialog before calling DELETE.`,
        security: [bearerAuth],
        requestParams: params,
        responses: { "200": json("What deleting it would do, or why it cannot be deleted"), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    };
    paths[k.path] = {
      delete: op({
        tags: [k.tag],
        summary: `Delete ${k.what} permanently`,
        description: `${k.roles} ${k.rule} Cannot be undone. The check runs again inside the delete's own transaction: anything that blocks it is 409 NOT_DELETABLE with \`error.details.blockers\` (the preview's list) and nothing is deleted. Audited (what was deleted, by name or reference) before it goes; stored files are removed once it has committed. The super admin must send the current authenticator code in X-Step-Up-Code; an admin sends none.`,
        security: [bearerAuth],
        requestParams: params,
        responses: {
          "200": json("Deleted: what it was and the rows that went with it"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("It cannot be deleted (NOT_DELETABLE, error.details.blockers), or something changed while it was being deleted"),
          "422": validationFailed,
        },
      }),
    };
  }
  return paths;
}

/** The assembled paths with the delete operations added to path items that already exist (never replacing their other methods). */
export function withDeletionPaths(base: ZodOpenApiPathsObject, extra: ZodOpenApiPathsObject): ZodOpenApiPathsObject {
  const merged: ZodOpenApiPathsObject = { ...base };
  for (const [path, item] of Object.entries(extra)) {
    const existing = merged[path] ?? {};
    for (const method of Object.keys(item)) {
      if (method in existing) throw new Error(`${method.toUpperCase()} ${path} is already in the OpenAPI document.`);
    }
    merged[path] = { ...existing, ...item };
  }
  return merged;
}
