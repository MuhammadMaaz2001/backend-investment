import { Request, Response } from "express";
import { ForbiddenError } from "../errors/AppError";
import * as authService from "./service";
import type { MobileRefreshInput } from "./schema";

// The investor app's sign-in (POST /auth/mobile/*). The same service, limits, lockout and rotation as the web portal - the one
// difference is where the refresh token travels: in the JSON body, in and out, never in a cookie. The app keeps it in the device
// keychain. There is no Origin check (a native app sends none) and nothing here reads a cookie, so a page in a browser cannot
// make the app's token move. An admin or agent account is refused by the service (client "mobile").

export async function login(req: Request, res: Response) {
  const result = await authService.login(req.body, req.ip, "mobile");
  if (result.mfaRequired) {
    return res.status(200).json({ user: result.user, mfaRequired: true, mfaToken: result.mfaToken });
  }
  // The service refuses every account that could be asked to enrol (an admin) before this point; this only narrows the type.
  if (result.mfaEnrollmentRequired) throw new ForbiddenError("This app is for investor accounts. Please sign in on the web portal instead.");
  res.status(200).json({ accessToken: result.accessToken, refreshToken: result.refreshToken, user: result.user });
}

export async function mfaVerify(req: Request, res: Response) {
  const { accessToken, refreshToken, recoveryCodesRemaining } = await authService.mfaVerify(req.body, req.ip, "mobile");
  res.status(200).json({ accessToken, refreshToken, ...(recoveryCodesRemaining !== undefined ? { recoveryCodesRemaining } : {}) });
}

export async function refresh(req: Request, res: Response) {
  const { refreshToken: presented } = req.body as MobileRefreshInput;
  const { accessToken, refreshToken } = await authService.refresh(presented, "mobile");
  res.status(200).json({ accessToken, refreshToken });
}

export async function logout(req: Request, res: Response) {
  const { refreshToken } = req.body as MobileRefreshInput;
  await authService.logout(refreshToken, req.ip);
  res.status(204).send();
}
