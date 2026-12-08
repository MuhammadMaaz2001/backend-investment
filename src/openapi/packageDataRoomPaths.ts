import { z } from "zod";
import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import { PACKAGE_PREVIEW_HEADER } from "../config/constants";
import { packageIdParamSchema } from "../packages/schema";
import {
  adminPackageUpdateResponseSchema,
  adminPackageUpdatesResponseSchema,
  createPackageNoteSchema,
  createPackageUpdateSchema,
  deletePackageUpdateResponseSchema,
  editPackageUpdateSchema,
  investorPackageUpdatesResponseSchema,
  listAdminUpdatesQuerySchema,
  listNotesQuerySchema,
  listPublishedUpdatesQuerySchema,
  listVersionsQuerySchema,
  packageNoteResponseSchema,
  packageNotesResponseSchema,
  packagePreviewResponseSchema,
  packageUpdateParamsSchema,
  packageVersionParamsSchema,
  packageVersionResponseSchema,
  packageVersionsResponseSchema,
  previewLinkResponseSchema,
} from "../packages/dataRoomSchema";

// Package data room: the updates feed, version history, internal notes and preview links. Built with the same shared pieces as document.ts.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  tooManyRequests: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function packageDataRoomPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, validationFailed, tooManyRequests, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const ROLES = "role: admin | super_admin.";
  const IMAGES =
    "`images` are objectKeys from POST /admin/packages/{id}/presign with kind `update_image` (JPEG, PNG or WebP, up to 20 MB), at most six per post. Each is read back and checked when the post is saved; one file belongs to one post only.";

  return {
    "/admin/packages/{id}/updates": {
      get: op({
        tags: ["Packages"],
        summary: "List a package's updates (drafts and published)",
        description: `${ROLES} Newest first by creation. Filter with \`status\`. Paginated.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema, query: listAdminUpdatesQuerySchema },
        responses: { "200": json("Updates", adminPackageUpdatesResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
      post: op({
        tags: ["Packages"],
        summary: "Draft a package update",
        description: `${ROLES} Creates a DRAFT, visible to admins only. \`bodyHtml\` is sanitised on write and carries no images, video or embedded content; add pictures as images. ${IMAGES} Publish it with POST .../publish.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        requestBody: body(createPackageUpdateSchema),
        responses: {
          "201": json("The draft", adminPackageUpdateResponseSchema),
          "400": errorResponse("An image key is not one this package's presign minted, is used twice or by another update, or is not an allowed image"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Package not found"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/packages/{id}/updates/{updateId}": {
      patch: op({
        tags: ["Packages"],
        summary: "Edit a package update",
        description: `${ROLES} Draft or published. Send only what changes; \`images\`, when sent, is the post's whole set. Editing a published update changes what investors read but never notifies anyone again. ${IMAGES}`,
        security: [bearerAuth],
        requestParams: { path: packageUpdateParamsSchema },
        requestBody: body(editPackageUpdateSchema),
        responses: {
          "200": json("The update", adminPackageUpdateResponseSchema),
          "400": errorResponse("An image key is not allowed (see the draft endpoint)"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Package or update not found"),
          "422": validationFailed,
        },
      }),
      delete: op({
        tags: ["Packages"],
        summary: "Delete a draft package update",
        description: `${ROLES} Drafts only. A published update can be edited but never deleted or unpublished (409; the database refuses too).`,
        security: [bearerAuth],
        requestParams: { path: packageUpdateParamsSchema },
        responses: {
          "200": json("Deleted", deletePackageUpdateResponseSchema),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Package or update not found"),
          "409": errorResponse("The update is published"),
        },
      }),
    },
    "/admin/packages/{id}/updates/{updateId}/publish": {
      post: op({
        tags: ["Packages"],
        summary: "Publish a package update",
        description: `${ROLES} Makes the draft visible to investors and, in the same transaction and once only, sends every holder of the package an in-app notice (fixed text, link type \`package\`, no email). Holders are investors with an investment signed through matured (not draft, cancelled, withdrawn or reversed) on an active account. A second attempt is 409 and tells no one.`,
        security: [bearerAuth],
        requestParams: { path: packageUpdateParamsSchema },
        responses: {
          "200": json("The published update", adminPackageUpdateResponseSchema),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Package or update not found"),
          "409": errorResponse("Already published"),
        },
      }),
    },
    "/admin/packages/{id}/versions": {
      get: op({
        tags: ["Packages"],
        summary: "A package's version history",
        description: `${ROLES} A version is recorded each time the package is published and each time the content of a published package is saved, unless the content is the same as the latest version. Newest first, with what changed from the version before. Paginated.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema, query: listVersionsQuerySchema },
        responses: { "200": json("Versions", packageVersionsResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
    },
    "/admin/packages/{id}/versions/{versionNumber}": {
      get: op({
        tags: ["Packages"],
        summary: "One version of a package, with its content",
        description: `${ROLES} The investor-visible content as it stood. Media and documents are storage keys, never signed links. It never holds bank details, the default investor share, internal notes or updates.`,
        security: [bearerAuth],
        requestParams: { path: packageVersionParamsSchema },
        responses: { "200": json("The version", packageVersionResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package or version not found"), "422": validationFailed },
      }),
    },
    "/admin/packages/{id}/notes": {
      get: op({
        tags: ["Packages"],
        summary: "A package's internal notes",
        description: `${ROLES} Plain text, newest first. For admins only; no investor response ever carries them. Paginated.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema, query: listNotesQuerySchema },
        responses: { "200": json("Notes", packageNotesResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
      post: op({
        tags: ["Packages"],
        summary: "Add an internal note to a package",
        description: `${ROLES} Append-only: a note can be neither edited nor deleted. The audit entry names the note by id, never its text.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        requestBody: body(createPackageNoteSchema),
        responses: { "201": json("The note", packageNoteResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "422": validationFailed },
      }),
    },
    "/admin/packages/{id}/preview-link": {
      post: op({
        tags: ["Packages"],
        summary: "Get a short-lived preview link for a draft or archived package",
        description: `${ROLES} Audited. Returns a token once. Open the investor preview with it as the X-Preview-Token header on GET /packages/{id}/preview (never in a URL). It is read-only, works for this package only, lasts about half an hour, and stops working as soon as the package is published. A package that is already published needs no preview (409).`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        responses: { "201": json("The token and when it expires", previewLinkResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found"), "409": errorResponse("The package is published") },
      }),
    },
    "/packages/{id}/updates": {
      get: op({
        tags: ["Investor Packages"],
        summary: "A package's published updates",
        description:
          "role: investor | premium_investor. Published updates only, newest first (by when each was published, then id), paginated, with fresh signed image links. A published package's updates are open to any signed-in investor. An archived package's are shown only to an investor who holds an investment in it (signed through matured); a draft package, an archived package the caller does not hold, and an unknown id are all the same 404.",
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema, query: listPublishedUpdatesQuerySchema },
        responses: { "200": json("Updates", investorPackageUpdatesResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Package not found, or not visible to the caller"), "422": validationFailed },
      }),
    },
    "/packages/{id}/preview": {
      get: op({
        tags: ["Investor Packages"],
        summary: "Preview a draft or archived package as an investor would see it",
        description:
          "No sign-in: the preview token (from POST /admin/packages/{id}/preview-link) in the X-Preview-Token header is the credential. Read-only and for that one package only. The same shape as GET /packages/{id}, plus the first page of published updates. An unknown, expired, revoked or other package's token is a plain 404.",
        requestParams: { path: packageIdParamSchema, header: z.object({ [PACKAGE_PREVIEW_HEADER]: z.string().optional() }) },
        responses: { "200": json("The package", packagePreviewResponseSchema), "404": errorResponse("Package not found, or the link is not valid"), "422": validationFailed, "429": tooManyRequests },
      }),
    },
  };
}
