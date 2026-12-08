import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { CATALOG_ROLES, PERMANENT_DELETE_ROLES } from "../config/constants";
import { largeJsonBody } from "../lib/largeBody";
import * as controller from "./controller";
import * as deletion from "../deletion/controller";
import * as dataRoom from "./dataRoomController";
import * as performance from "./performance/controller";
import * as esignAdmin from "../esign/adminController";
import { packageAgreementTemplateSchema } from "../esign/adminSchema";
import { performanceYearParamsSchema } from "./performance/schema";
import {
  createPackageNoteSchema,
  createPackageUpdateSchema,
  editPackageUpdateSchema,
  listAdminUpdatesQuerySchema,
  listNotesQuerySchema,
  listVersionsQuerySchema,
  packageUpdateParamsSchema,
  packageVersionParamsSchema,
} from "./dataRoomSchema";
import {
  createPackageSchema,
  listPackagesQuerySchema,
  packageIdParamSchema,
  packagePresignSchema,
  publishPackageSchema,
  setAllocationsSchema,
  updatePackageSchema,
  upsertContentSchema,
} from "./schema";

export const packagesRouter = Router();

packagesRouter.use(authGuard, liveAdminGuard, roleGuard(CATALOG_ROLES));

packagesRouter.get("/", validateQuery(listPackagesQuerySchema), controller.list);
packagesRouter.get("/:id", validateParams(packageIdParamSchema), controller.getOne);
packagesRouter.post("/", largeJsonBody, validateBody(createPackageSchema), controller.create);
packagesRouter.patch(
  "/:id",
  largeJsonBody,
  validateParams(packageIdParamSchema),
  validateBody(updatePackageSchema),
  controller.update,
);
packagesRouter.put(
  "/:id/allocations",
  validateParams(packageIdParamSchema),
  validateBody(setAllocationsSchema),
  controller.setAllocations,
);
packagesRouter.put(
  "/:id/content",
  validateParams(packageIdParamSchema),
  validateBody(upsertContentSchema),
  controller.upsertContent,
);
packagesRouter.post(
  "/:id/presign",
  validateParams(packageIdParamSchema),
  validateBody(packagePresignSchema),
  controller.presign,
);
packagesRouter.post(
  "/:id/publish",
  validateParams(packageIdParamSchema),
  validateBody(publishPackageSchema),
  controller.publish,
);
packagesRouter.post(
  "/:id/archive",
  validateParams(packageIdParamSchema),
  controller.archive,
);

// Data room: the updates feed, version history, internal notes and preview links (all admin | super_admin, like the rest of this router).
packagesRouter.get("/:id/updates", validateParams(packageIdParamSchema), validateQuery(listAdminUpdatesQuerySchema), dataRoom.listUpdates);
packagesRouter.post("/:id/updates", validateParams(packageIdParamSchema), validateBody(createPackageUpdateSchema), dataRoom.createUpdate);
packagesRouter.patch("/:id/updates/:updateId", validateParams(packageUpdateParamsSchema), validateBody(editPackageUpdateSchema), dataRoom.editUpdate);
packagesRouter.post("/:id/updates/:updateId/publish", validateParams(packageUpdateParamsSchema), dataRoom.publishUpdate);
packagesRouter.delete("/:id/updates/:updateId", validateParams(packageUpdateParamsSchema), dataRoom.deleteUpdate);
packagesRouter.get("/:id/versions", validateParams(packageIdParamSchema), validateQuery(listVersionsQuerySchema), dataRoom.listVersions);
packagesRouter.get("/:id/versions/:versionNumber", validateParams(packageVersionParamsSchema), dataRoom.getVersion);
packagesRouter.get("/:id/notes", validateParams(packageIdParamSchema), validateQuery(listNotesQuerySchema), dataRoom.listNotes);
packagesRouter.post("/:id/notes", validateParams(packageIdParamSchema), validateBody(createPackageNoteSchema), dataRoom.addNote);
packagesRouter.post("/:id/preview-link", validateParams(packageIdParamSchema), dataRoom.issuePreviewLink);

// Historical performance (packages/performance/): every year's figure or what stops it, and raising one year for approval.
packagesRouter.get("/:id/performance", validateParams(packageIdParamSchema), performance.adminView);
packagesRouter.post("/:id/performance/:year", validateParams(performanceYearParamsSchema), performance.raise);

// Which agreement the package's investors sign (esign/packageAgreement.ts): a template name, or the default. No approval; audited.
packagesRouter.get("/:id/agreement-template", validateParams(packageIdParamSchema), esignAdmin.getPackageAgreement);
packagesRouter.put("/:id/agreement-template", validateParams(packageIdParamSchema), validateBody(packageAgreementTemplateSchema), esignAdmin.setPackageAgreement);

// Permanent delete of a draft package nobody has invested in (deletion/): what it would do, then the delete itself.
packagesRouter.get("/:id/deletion", roleGuard(PERMANENT_DELETE_ROLES), validateParams(packageIdParamSchema), deletion.previewFor("package"));
packagesRouter.delete("/:id", roleGuard(PERMANENT_DELETE_ROLES), validateParams(packageIdParamSchema), deletion.deleteFor("package"));
