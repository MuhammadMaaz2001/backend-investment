import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import { PROJECT_LATEST_UPDATES_MAX, PROJECT_MAX_MEDIA } from "../config/constants";
import { categoryIdParamSchema, categoryPresignResponseSchema, categoryPresignSchema } from "../categories/schema";
import {
  adminProjectResponseSchema,
  adminProjectsResponseSchema,
  adminProjectUpdateResponseSchema,
  adminProjectUpdatesResponseSchema,
  categoryProjectParamsSchema,
  categoryProjectUpdateParamsSchema,
  createProjectSchema,
  createProjectUpdateSchema,
  deleteProjectUpdateResponseSchema,
  editProjectSchema,
  editProjectUpdateSchema,
  investorCategoryResponseSchema,
  investorProjectResponseSchema,
  investorProjectsResponseSchema,
  investorProjectUpdatesResponseSchema,
  latestProjectUpdatesQuerySchema,
  latestProjectUpdatesResponseSchema,
  listAdminProjectUpdatesQuerySchema,
  listProjectUpdatesQuerySchema,
  projectIdParamSchema,
} from "../categories/projectSchema";

// Category projects: a category's profile uploads, its projects and their updates (admin), and what an investor reads (categories/investor.ts).
// Built with the same shared pieces as document.ts.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function categoryProjectsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const ROLES = "role: admin | super_admin.";
  const MEDIA = `\`media\` is the project's whole set (at most ${PROJECT_MAX_MEDIA}): objectKeys from POST /admin/categories/{id}/presign with kind \`project_image\` (JPEG, PNG or WebP, up to 20 MB) or \`project_video\` (MP4, MOV or WebM, up to 500 MB), matching each item's \`type\`. Each new file is read back and checked; one file belongs to one project only; a file left out is deleted.`;
  const IMAGES =
    "`images` are objectKeys from POST /admin/categories/{id}/presign with kind `update_image` (JPEG, PNG or WebP, up to 20 MB), at most six per post. Each is read back and checked when the post is saved; one file belongs to one post only.";
  const HOLDER =
    "An investor holds a category when one of their investments is signed or later (not draft, cancelled, withdrawn or reversed) and its package allocates to the category, or the investment's own allocation names it.";
  const projectNotFound = errorResponse("Category or project not found (another category's project is not found too)");
  const updateNotFound = errorResponse("Category, project or update not found");
  const badMedia = errorResponse("A file key is not one this category's presign minted for that kind, is used twice or elsewhere, or is not an allowed file");

  return {
    "/admin/categories/{id}/presign": {
      post: op({
        tags: ["Categories"],
        summary: "Get an upload link for a category file",
        description: `${ROLES} \`kind\`: \`cover_image\` (the category's cover; JPEG, PNG or WebP, up to 20 MB), \`project_image\` / \`project_video\` (a project's photos and videos), \`update_image\` (a project update's pictures). PUT the file to \`uploadUrl\` with the same Content-Type, then send \`objectKey\` on the save that uses it. Nothing is stored until then.`,
        security: [bearerAuth],
        requestParams: { path: categoryIdParamSchema },
        requestBody: body(categoryPresignSchema),
        responses: {
          "200": json("The upload link and the key to save", categoryPresignResponseSchema),
          "400": errorResponse("File too large or of a type not allowed for this kind"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": errorResponse("Category not found"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/categories/{id}/projects": {
      get: op({
        tags: ["Categories"],
        summary: "List a category's projects",
        description: `${ROLES} Every project, shown or hidden, in display order then name, with fresh media links and how many updates each has published.`,
        security: [bearerAuth],
        requestParams: { path: categoryIdParamSchema },
        responses: { "200": json("Projects", adminProjectsResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Category not found"), "422": validationFailed },
      }),
      post: op({
        tags: ["Categories"],
        summary: "Add a project to a category",
        description: `${ROLES} Audited. A project names a city and country only, never an exact address. \`descriptionHtml\` is sanitised on write and carries no images, video or embedded content. Starts hidden unless \`visible\` is true; investors who hold the category see it only while visible. A project is never deleted: hide it instead. ${MEDIA}`,
        security: [bearerAuth],
        requestParams: { path: categoryIdParamSchema },
        requestBody: body(createProjectSchema),
        responses: { "201": json("The project", adminProjectResponseSchema), "400": badMedia, "401": notAuthenticated, "403": forbidden, "404": errorResponse("Category not found"), "422": validationFailed },
      }),
    },
    "/admin/categories/{id}/projects/{projectId}": {
      get: op({
        tags: ["Categories"],
        summary: "Get a project",
        description: `${ROLES}`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectParamsSchema },
        responses: { "200": json("The project", adminProjectResponseSchema), "401": notAuthenticated, "403": forbidden, "404": projectNotFound, "422": validationFailed },
      }),
      patch: op({
        tags: ["Categories"],
        summary: "Edit, show or hide a project",
        description: `${ROLES} Audited. Send only what changes. \`visible: false\` hides the project and all its updates from investors at once (nobody is told). ${MEDIA}`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectParamsSchema },
        requestBody: body(editProjectSchema),
        responses: { "200": json("The project", adminProjectResponseSchema), "400": badMedia, "401": notAuthenticated, "403": forbidden, "404": projectNotFound, "422": validationFailed },
      }),
    },
    "/admin/categories/{id}/projects/{projectId}/updates": {
      get: op({
        tags: ["Categories"],
        summary: "List a project's updates (drafts, published and retracted)",
        description: `${ROLES} Newest first by creation. Filter with \`status\`. Paginated.`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectParamsSchema, query: listAdminProjectUpdatesQuerySchema },
        responses: { "200": json("Updates", adminProjectUpdatesResponseSchema), "401": notAuthenticated, "403": forbidden, "404": projectNotFound, "422": validationFailed },
      }),
      post: op({
        tags: ["Categories"],
        summary: "Draft a project update",
        description: `${ROLES} Audited. Creates a DRAFT, visible to admins only. \`bodyHtml\` is sanitised on write and carries no images, video or embedded content; add pictures as images. ${IMAGES} Publish it with POST .../publish.`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectParamsSchema },
        requestBody: body(createProjectUpdateSchema),
        responses: { "201": json("The draft", adminProjectUpdateResponseSchema), "400": badMedia, "401": notAuthenticated, "403": forbidden, "404": projectNotFound, "422": validationFailed },
      }),
    },
    "/admin/categories/{id}/projects/{projectId}/updates/{updateId}": {
      patch: op({
        tags: ["Categories"],
        summary: "Edit a project update",
        description: `${ROLES} Audited. Draft or published (a retracted one never changes: 409). Send only what changes; \`images\`, when sent, is the post's whole set. Editing a published update changes what investors read but never notifies anyone again. ${IMAGES}`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectUpdateParamsSchema },
        requestBody: body(editProjectUpdateSchema),
        responses: {
          "200": json("The update", adminProjectUpdateResponseSchema),
          "400": badMedia,
          "401": notAuthenticated,
          "403": forbidden,
          "404": updateNotFound,
          "409": errorResponse("The update is retracted"),
          "422": validationFailed,
        },
      }),
      delete: op({
        tags: ["Categories"],
        summary: "Delete a draft project update",
        description: `${ROLES} Audited. Drafts only; its images go too. A published or retracted update is never deleted (409; the database refuses too).`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectUpdateParamsSchema },
        responses: { "200": json("Deleted", deleteProjectUpdateResponseSchema), "401": notAuthenticated, "403": forbidden, "404": updateNotFound, "409": errorResponse("The update is published or retracted"), "422": validationFailed },
      }),
    },
    "/admin/categories/{id}/projects/{projectId}/updates/{updateId}/publish": {
      post: op({
        tags: ["Categories"],
        summary: "Publish a project update",
        description: `${ROLES} Audited. Makes the draft visible to the category's holders and, in the same transaction and once only, sends each of them (on an active account) an in-app notice (fixed text, link type \`project\` with the project id, no email). ${HOLDER} The project must be visible (409 otherwise). A second attempt, or publishing a retracted update, is 409 and tells no one.`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectUpdateParamsSchema },
        responses: {
          "200": json("The published update", adminProjectUpdateResponseSchema),
          "401": notAuthenticated,
          "403": forbidden,
          "404": updateNotFound,
          "409": errorResponse("Already published or retracted, or the project is hidden"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/categories/{id}/projects/{projectId}/updates/{updateId}/retract": {
      post: op({
        tags: ["Categories"],
        summary: "Retract a published project update",
        description: `${ROLES} Audited. Takes a published update back from investors: it is kept for the record (with when and by whom), frozen (never edited, republished or deleted again; the database refuses too) and hidden from every investor read. Tells no one. A draft cannot be retracted (delete it), nor an update twice (409).`,
        security: [bearerAuth],
        requestParams: { path: categoryProjectUpdateParamsSchema },
        responses: {
          "200": json("The retracted update", adminProjectUpdateResponseSchema),
          "401": notAuthenticated,
          "403": forbidden,
          "404": updateNotFound,
          "409": errorResponse("The update is a draft or already retracted"),
          "422": validationFailed,
        },
      }),
    },

    // ---------- Investor ----------
    "/categories/{id}": {
      get: op({
        tags: ["Investor Projects"],
        summary: "A category's profile",
        description: `role: investor | premium_investor. For a category a published package allocates to, or one the investor holds; anything else is 404. \`holdsCategory\` says whether its projects can be opened. ${HOLDER}`,
        security: [bearerAuth],
        requestParams: { path: categoryIdParamSchema },
        responses: { "200": json("The category", investorCategoryResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Category not found"), "422": validationFailed },
      }),
    },
    "/categories/{id}/projects": {
      get: op({
        tags: ["Investor Projects"],
        summary: "A held category's projects",
        description: `role: investor | premium_investor. The category's visible projects, in display order then name. Only for an investor who holds the category; anyone else gets the same 404 as an unknown id. ${HOLDER}`,
        security: [bearerAuth],
        requestParams: { path: categoryIdParamSchema },
        responses: { "200": json("Projects", investorProjectsResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Category not found"), "422": validationFailed },
      }),
    },
    "/projects/updates/latest": {
      get: op({
        tags: ["Investor Projects"],
        summary: "The newest project updates across the investor's categories",
        description: `role: investor | premium_investor. The newest published updates (\`limit\`, 1 to ${PROJECT_LATEST_UPDATES_MAX}, default 3) across every visible project of every category the investor holds; an empty list when they hold none. ${HOLDER}`,
        security: [bearerAuth],
        requestParams: { query: latestProjectUpdatesQuerySchema },
        responses: { "200": json("Updates", latestProjectUpdatesResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/projects/{id}": {
      get: op({
        tags: ["Investor Projects"],
        summary: "A project",
        description: `role: investor | premium_investor. A visible project of a category the investor holds, with fresh media links; a hidden project, another category's or an unknown id is the same 404. ${HOLDER}`,
        security: [bearerAuth],
        requestParams: { path: projectIdParamSchema },
        responses: { "200": json("The project", investorProjectResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Project not found"), "422": validationFailed },
      }),
    },
    "/projects/{id}/updates": {
      get: op({
        tags: ["Investor Projects"],
        summary: "A project's published updates",
        description: `role: investor | premium_investor. Published updates only (never a draft or a retracted one), newest first, paginated, with fresh image links. Same 404 rule as GET /projects/{id}.`,
        security: [bearerAuth],
        requestParams: { path: projectIdParamSchema, query: listProjectUpdatesQuerySchema },
        responses: { "200": json("Updates", investorProjectUpdatesResponseSchema), "401": notAuthenticated, "403": forbidden, "404": errorResponse("Project not found"), "422": validationFailed },
      }),
    },
  };
}
