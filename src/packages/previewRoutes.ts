import { Router } from "express";
import { validateParams } from "../middleware/validate";
import { packagePreviewByIp } from "../security/rateLimits";
import * as controller from "./dataRoomController";
import { packageIdParamSchema } from "./schema";

// GET /packages/:id/preview — the ONE route a preview token opens (packages/preview.ts). The token is the credential, sent in the X-Preview-Token
// header, so there is no signed-in user here. Mounted before the signed-in /packages router, which would otherwise answer every path under it
// with 401. Read-only, for one package, and anything wrong with the token is a plain 404.
export const packagePreviewRouter = Router();

packagePreviewRouter.get("/:id/preview", packagePreviewByIp, validateParams(packageIdParamSchema), controller.getPreview);
