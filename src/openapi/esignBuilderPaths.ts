import type { ZodOpenApiOperationObject, ZodOpenApiPathsObject, ZodOpenApiResponseObject } from "zod-openapi";
import { packageIdParamSchema } from "../packages/schema";
import {
  copyTemplateVersionSchema,
  deleteRoleResponseSchema,
  fieldPresetsResponseSchema,
  packageAgreementTemplateResponseSchema,
  packageAgreementTemplateSchema,
  publishTemplateResponseSchema,
  roleIdParamSchema,
  templateDetailResponseSchema,
  templateIdParamSchema,
  templatePreviewSchema,
  templateRoleResponseSchema,
  updateTemplateRoleSchema,
  updateTemplateSchema,
} from "../esign/adminSchema";

// The e-sign builder (esign/templateVersions.ts, templatePublish.ts, templatePreview.ts, packageAgreement.ts). Several of these paths already
// exist with other methods, so the operations are MERGED into the assembled paths (withDeletionPaths), never spread over them.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

const ROLES = "role: admin | super_admin.";
const NOT_EDITABLE = "409 TEMPLATE_NOT_EDITABLE: the version is published or archived (start a new version from it), or a publish of it is waiting for approval (withdraw it first).";

export function esignBuilderPaths(s: Shared): ZodOpenApiPathsObject {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;

  return {
    "/admin/esign/field-presets": {
      get: op({
        tags: ["E-Sign Admin"],
        summary: "List the quick fields",
        description: `${ROLES} Ready-made boxes on top of the five base types: each is a base type with its fill mode, the detail it prints (filled from data) or the format a signer's typing is checked against (typed by another signer), and a default size. Create one with POST /admin/esign/templates/{id}/fields \`{preset, page, position}\`.`,
        security: [bearerAuth],
        responses: { "200": json("Every quick field", fieldPresetsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/esign/templates/{id}": {
      patch: op({
        tags: ["E-Sign Admin"],
        summary: "Change a draft version's title",
        description: `${ROLES} The title is shown to investors (their documents list, the signing certificate), and a version needs one to be published. ${NOT_EDITABLE} The same title again writes nothing. Returns the version's detail.`,
        security: [bearerAuth],
        requestParams: { path: templateIdParamSchema },
        requestBody: body(updateTemplateSchema),
        responses: { "200": json("The version, its roles, fields and rules", templateDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse(NOT_EDITABLE), "422": validationFailed },
      }),
    },
    "/admin/esign/templates/{id}/versions": {
      post: op({
        tags: ["E-Sign Admin"],
        summary: "Start a new draft version from this one",
        description: `${ROLES} Copies the version's roles and fields into the name's next version, as a draft, on the same PDF or a newly uploaded one (objectKey from POST /admin/esign/templates/presign). This is how a published agreement is changed: the published version itself never changes. Fields on a page the new PDF doesn't have are copied anyway and listed in the new version's blockers. A name has one draft at a time: 409 TEMPLATE_DRAFT_EXISTS (error.details: draftTemplateId, version) when one is already open. Audited.`,
        security: [bearerAuth],
        requestParams: { path: templateIdParamSchema },
        requestBody: body(copyTemplateVersionSchema),
        responses: {
          "201": json("The new draft, its roles, fields and rules", templateDetailResponseSchema),
          "400": errorResponse("The uploaded file is not a PDF we can read"),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": errorResponse("A draft of this agreement already exists (TEMPLATE_DRAFT_EXISTS)"),
          "422": validationFailed,
        },
      }),
    },
    "/admin/esign/templates/{id}/preview": {
      post: op({
        tags: ["E-Sign Admin"],
        summary: "Preview this version filled with sample data",
        description: `${ROLES} Streams the version's PDF filled through the same stamping as a real agreement, with SAMPLE values, never a real investor's: sample=typical (everyday values) or long (the longest realistic values: a long name with a middle name, a 12-digit amount, the longest package name we have, a long address), so a box too small shows text shrunk or cut short exactly as a signed agreement would. witness=true fills the witness's boxes too. Any status. Fetch it as a blob with the Authorization header. Cache-Control: private, no-store. Not audited.`,
        security: [bearerAuth],
        requestParams: { path: templateIdParamSchema },
        requestBody: body(templatePreviewSchema),
        responses: { "200": { description: "application/pdf body (Content-Disposition: inline)" }, "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/esign/templates/{id}/publish": {
      post: op({
        tags: ["E-Sign Admin"],
        summary: "Send this version for approval to become the agreement investors sign",
        description: `${ROLES} Raises esign_template:publish (maker-checker: decided by admin | super_admin, never the maker; the super admin's raise publishes at once, with no step-up code: no money moves). On approval the name's live version is archived and this one goes live; envelopes already started keep their version. An archived version can be brought back the same way (a rollback), through the same checks. Refused: 409 TEMPLATE_ALREADY_LIVE (it is the live version), 409 PUBLISH_ALREADY_WAITING (a version of this name is already waiting: error.details.approvalRequestId), 409 TEMPLATE_NOT_READY (error.details.blockers: the detail's list). Approving refuses with 409 TEMPLATE_CHANGED when the version changed after it was raised, or TEMPLATE_NOT_READY. Audited.`,
        security: [bearerAuth],
        requestParams: { path: templateIdParamSchema },
        responses: { "200": json("The approval request (status approved when the super admin raised it)", publishTemplateResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("TEMPLATE_ALREADY_LIVE, PUBLISH_ALREADY_WAITING or TEMPLATE_NOT_READY") },
      }),
    },
    "/admin/esign/templates/{id}/roles/{roleId}": {
      patch: op({
        tags: ["E-Sign Admin"],
        summary: "Change a signer on a draft version",
        description: `${ROLES} Label, signing order, whether the signer is required, and the question the investor is asked about them (null: \"Do you have a {label}?\"). The key is fixed. ${NOT_EDITABLE} 409 ROLE_LABEL_TAKEN: another signer has that name. 422 INVESTOR_ALWAYS_SIGNS: required false on the investor. Audited.`,
        security: [bearerAuth],
        requestParams: { path: roleIdParamSchema },
        requestBody: body(updateTemplateRoleSchema),
        responses: { "200": json("The signer", templateRoleResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse(NOT_EDITABLE), "422": validationFailed },
      }),
      delete: op({
        tags: ["E-Sign Admin"],
        summary: "Remove a signer from a draft version",
        description: `${ROLES} Refused (409) while the signer still has boxes on the agreement: move or delete them first. The investor is never removed (409 INVESTOR_ALWAYS_SIGNS). ${NOT_EDITABLE} Audited.`,
        security: [bearerAuth],
        requestParams: { path: roleIdParamSchema },
        responses: { "200": json("Removed", deleteRoleResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The signer still has boxes, or the version can't change"), "422": validationFailed },
      }),
    },
    "/admin/packages/{id}/agreement-template": {
      get: op({
        tags: ["Packages"],
        summary: "Which agreement this package's investors sign",
        description: `${ROLES} The template name chosen for the package (null: the default agreement) and the live version new agreements are drawn from.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        responses: { "200": json("The package's agreement", packageAgreementTemplateResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
      put: op({
        tags: ["Packages"],
        summary: "Choose which agreement this package's investors sign",
        description: `${ROLES} No approval; audited. By template name, so every version of that name published later reaches the package. null: back to the default agreement. The name must have a published version (422 TEMPLATE_NOT_PUBLISHED). Only agreements started after the change use it; one already started keeps its version. The same choice again writes nothing.`,
        security: [bearerAuth],
        requestParams: { path: packageIdParamSchema },
        requestBody: body(packageAgreementTemplateSchema),
        responses: { "200": json("The package's agreement", packageAgreementTemplateResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": errorResponse("Validation failed, or the agreement has no published version (TEMPLATE_NOT_PUBLISHED)") },
      }),
    },
  };
}
