import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { validateBody, validateParams } from "../middleware/validate";
import * as controller from "./controller";
import { documentIdParamSchema, presignSchema, registerDocumentSchema } from "./schema";
import { roleGuard } from "../middleware/roleGuard";
import { INVESTOR_ROLES } from "../config/constants";

export const documentsRouter = Router();

documentsRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

documentsRouter.post("/presign", validateBody(presignSchema), controller.presign);
documentsRouter.post("/", validateBody(registerDocumentSchema), controller.register);
documentsRouter.get("/:id/download", validateParams(documentIdParamSchema), controller.download);
documentsRouter.delete("/:id", validateParams(documentIdParamSchema), controller.remove);
