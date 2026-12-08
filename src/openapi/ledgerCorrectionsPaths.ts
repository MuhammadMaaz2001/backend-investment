import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  correctionAccountsResponseSchema,
  correctionDetailResponseSchema,
  correctionDocumentPresignResponseSchema,
  correctionDocumentPresignSchema,
  correctionDocumentViewResponseSchema,
  correctionIdParamSchema,
  correctionLegsSchema,
  listCorrectionsQuerySchema,
  listCorrectionsResponseSchema,
  previewCorrectionResponseSchema,
  raiseCorrectionResponseSchema,
  raiseCorrectionSchema,
} from "../ledger/corrections/schema";
import { BRAND } from "../config/brand";

// Manual ledger corrections (/admin/ledger/corrections). Built with the same shared pieces as document.ts, passed in so this file stays a plain list.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function ledgerCorrectionsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const ROLES = "role: finance_admin | admin | super_admin (a compliance admin has no access). Deciding is for admin | super_admin in the Approval Center, never the person who raised it.";
  const WHAT =
    `A manual ledger correction moves an amount between ${BRAND.company}'s share and a category's capital allocation (or between two categories) as exactly two entries, a debit and a credit of the same amount. Any other account, and every investor-owned account, is refused (422). It sends no money and edits no earlier entry; undoing one is a new, opposite correction. It is refused when it would take an account below zero or change the assets-under-management reconciliation difference (422 when raised, 409 if the books moved before it was approved).`;

  return {
    "/admin/ledger/corrections/document/presign": {
      post: op({
        tags: ["Admin Ledger"],
        summary: "Get a link to upload a correction's supporting document",
        description: `${ROLES} A presigned PUT into the caller's own folder for ONE file (PDF, JPEG or PNG, up to 10 MB). Upload the file to \`uploadUrl\` with the same content type, then send the returned \`objectKey\` as \`document\` when raising the correction. Nothing is recorded until the correction is raised; the stored file is read back and checked then, and a file that fails is deleted.`,
        security: [bearerAuth],
        requestBody: body(correctionDocumentPresignSchema),
        responses: { "200": json("Where to upload", correctionDocumentPresignResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/ledger/corrections/preview": {
      post: op({
        tags: ["Admin Ledger"],
        summary: "Check a correction without raising it",
        description: `${ROLES} ${WHAT} A dry run that writes nothing and makes the same checks on the accounts, the amount, the balances and the reconciliation difference as raising it does (the reason and the document are checked only when it is raised). Returns each leg in words with its balance now and after, and the effect on the reconciliation difference (always 0.00 for one that passes).`,
        security: [bearerAuth],
        requestBody: body(correctionLegsSchema),
        responses: { "200": json("The correction would pass these checks", previewCorrectionResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/ledger/corrections": {
      post: op({
        tags: ["Admin Ledger"],
        summary: "Raise a manual ledger correction",
        description: `${ROLES} ${WHAT} Raises the \`ledger_adjustment:post\` approval for a second administrator; nothing is posted until it is approved, and the entries are dated the day of the approval. The reason (at least ten characters) and the supporting document are required. The super admin's own request is carried out at once and, because it moves money, needs the current authenticator code in X-Step-Up-Code (and alerts the security list). The maker can withdraw it while it is pending, from the Approval Center.`,
        security: [bearerAuth],
        requestBody: body(raiseCorrectionSchema),
        responses: {
          "201": json("Raised", raiseCorrectionResponseSchema),
          "400": errorResponse("The document is not one the caller uploaded, was already used for another correction, or is not a PDF, JPEG or PNG within the size limit"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("The books moved while it was being recorded"),
          "422": validationFailed,
        },
      }),
      get: op({
        tags: ["Admin Ledger"],
        summary: "List manual ledger corrections",
        description: `${ROLES} Newest first, optionally by status (pending_approval, posted, rejected, withdrawn). Each carries decidedBy (who approved or rejected it), decidedAt, and canWithdraw (true only for the person who raised it, while it waits).`,
        security: [bearerAuth],
        requestParams: { query: listCorrectionsQuerySchema },
        responses: { "200": json("A page of corrections", listCorrectionsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/ledger/corrections/accounts": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "The accounts a correction may use",
        description: `${ROLES} ${BRAND.Company}'s share first, then every active category by name, each with the ownerType, ownerId and accountType to send when raising or previewing a correction. A category is listed whether or not it has a ledger account yet. Nothing else can be corrected.`,
        security: [bearerAuth],
        responses: { "200": json("The accounts", correctionAccountsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/ledger/corrections/{id}": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "One manual ledger correction",
        description: `${ROLES} With, while it waits for approval, each leg's balance now and after and the effect on the reconciliation difference.`,
        security: [bearerAuth],
        requestParams: { path: correctionIdParamSchema },
        responses: { "200": json("The correction", correctionDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/ledger/corrections/{id}/document": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "Open a correction's supporting document",
        description: `${ROLES} The file's name, type and size, and a link that works for about one minute. Each open is audited.`,
        security: [bearerAuth],
        requestParams: { path: correctionIdParamSchema },
        responses: { "200": json("The document", correctionDocumentViewResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
  };
}
