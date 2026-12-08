import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody } from "../middleware/validate";
import { DASHBOARD_OVERVIEW_EDITOR_ROLES, INVESTOR_ROLES } from "../config/constants";
import * as controller from "./overviewController";
import { Request, Response } from "express";
import { getInvestorStats } from "./stats";
import { overviewPresignSchema, saveOverviewSchema } from "./overviewSchema";

// The investor dashboard's "what the company does" panel. Investors read the one shared block (mounted at /dashboard); an admin or the
// super admin writes it (mounted at /admin/dashboard/overview). Nothing in either request names an owner - there is only one panel.
export const overviewInvestorRouter = Router();
overviewInvestorRouter.use(authGuard, roleGuard(INVESTOR_ROLES));
overviewInvestorRouter.get("/overview", controller.getForInvestor);
// The investor's own dashboard numbers: nobody else's, and nothing of the returns engine.
overviewInvestorRouter.get("/stats", async (req: Request, res: Response) => {
  res.status(200).json(await getInvestorStats(req.user!.sub));
});

export const overviewAdminRouter = Router();
overviewAdminRouter.use(authGuard, liveAdminGuard, roleGuard(DASHBOARD_OVERVIEW_EDITOR_ROLES));
overviewAdminRouter.get("/", controller.getForAdmin);
overviewAdminRouter.put("/", validateBody(saveOverviewSchema), controller.save);
overviewAdminRouter.post("/image/presign", validateBody(overviewPresignSchema), controller.presignImage);
