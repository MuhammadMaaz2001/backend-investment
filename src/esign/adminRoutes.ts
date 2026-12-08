import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams } from "../middleware/validate";
import { CATALOG_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import * as controller from "./adminController";
import * as deletion from "../deletion/controller";
import {
  countersignaturePresignSchema,
  copyTemplateVersionSchema,
  createFieldSchema,
  createTemplateRoleSchema,
  fieldIdParamSchema,
  investmentIdParamSchema,
  registerCountersignatureSchema,
  registerTemplateSchema,
  roleIdParamSchema,
  templateIdParamSchema,
  templatePresignSchema,
  templatePreviewSchema,
  updateFieldSchema,
  updateTemplateRoleSchema,
  updateTemplateSchema,
} from "./adminSchema";

export const esignAdminRouter = Router();

esignAdminRouter.use(authGuard, liveAdminGuard, roleGuard(CATALOG_ROLES));

esignAdminRouter.get("/data-bindings", controller.dataBindings);
esignAdminRouter.get("/field-presets", controller.fieldPresets);

esignAdminRouter.post("/templates/presign", validateBody(templatePresignSchema), controller.presignTemplate);
esignAdminRouter.post("/templates", validateBody(registerTemplateSchema), controller.registerTemplate);
esignAdminRouter.get("/templates", controller.listTemplates);
esignAdminRouter.get("/templates/:id", validateParams(templateIdParamSchema), controller.getTemplate);
esignAdminRouter.patch("/templates/:id", validateParams(templateIdParamSchema), validateBody(updateTemplateSchema), controller.updateTemplate);
esignAdminRouter.get("/templates/:id/file", validateParams(templateIdParamSchema), controller.getTemplateFile);
esignAdminRouter.post("/templates/:id/preview", validateParams(templateIdParamSchema), validateBody(templatePreviewSchema), controller.previewTemplate);
// A new draft copied from this version; publishing a version (or bringing an archived one back) is the esign_template:publish approval.
esignAdminRouter.post("/templates/:id/versions", validateParams(templateIdParamSchema), validateBody(copyTemplateVersionSchema), controller.createVersion);
esignAdminRouter.post("/templates/:id/publish", validateParams(templateIdParamSchema), controller.publishTemplate);
// Discarding a draft version nobody has used (deletion/): what it would do, then the delete itself.
esignAdminRouter.get("/templates/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(templateIdParamSchema), deletion.previewFor("esign_template"));
esignAdminRouter.delete("/templates/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(templateIdParamSchema), deletion.deleteFor("esign_template"));
esignAdminRouter.post(
  "/templates/:id/roles",
  validateParams(templateIdParamSchema),
  validateBody(createTemplateRoleSchema),
  controller.createRole,
);
esignAdminRouter.patch("/templates/:id/roles/:roleId", validateParams(roleIdParamSchema), validateBody(updateTemplateRoleSchema), controller.updateRole);
esignAdminRouter.delete("/templates/:id/roles/:roleId", validateParams(roleIdParamSchema), controller.deleteRole);
esignAdminRouter.post(
  "/templates/:id/fields",
  validateParams(templateIdParamSchema),
  validateBody(createFieldSchema),
  controller.createField,
);
esignAdminRouter.patch(
  "/templates/:id/fields/:fieldId",
  validateParams(fieldIdParamSchema),
  validateBody(updateFieldSchema),
  controller.updateField,
);
esignAdminRouter.delete(
  "/templates/:id/fields/:fieldId",
  validateParams(fieldIdParamSchema),
  controller.deleteField,
);

esignAdminRouter.post(
  "/investments/:investmentId/countersignature/presign",
  validateParams(investmentIdParamSchema),
  validateBody(countersignaturePresignSchema),
  controller.presignCountersignature,
);
esignAdminRouter.post(
  "/investments/:investmentId/countersignature",
  validateParams(investmentIdParamSchema),
  validateBody(registerCountersignatureSchema),
  controller.registerCountersignature,
);
esignAdminRouter.get(
  "/investments/:investmentId/countersignature",
  validateParams(investmentIdParamSchema),
  controller.getCountersignature,
);
