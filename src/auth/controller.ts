import { Request, Response } from "express";
import { env, isProduction } from "../config/env";
import { UnauthorizedError } from "../errors/AppError";
import * as authService from "./service";
import * as mfaMove from "./mfaMove";

const REFRESH_COOKIE_NAME = "refreshToken";
const REFRESH_COOKIE_PATH = "/auth";

/** `lifeMs`: the life the token has left, when it is not a fresh one (a session handed out again inside the refresh grace window must not live longer). */
function setRefreshCookie(res: Response, token: string, lifeMs?: number) {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    path: REFRESH_COOKIE_PATH,
    domain: env.COOKIE_DOMAIN,
    maxAge: lifeMs ?? env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  });
}

function clearRefreshCookie(res: Response) {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    path: REFRESH_COOKIE_PATH,
    domain: env.COOKIE_DOMAIN,
  });
}

// A1
export async function register(req: Request, res: Response) {
  const result = await authService.register(req.body, req.ip);
  // Identical for a new address and one that already has an account (that holder is emailed instead).
  res.status(201).json({ ...result, message: "Check your email for a verification code." });
}

// A2
export async function verifyEmail(req: Request, res: Response) {
  await authService.verifyEmail(req.body, req.ip);
  res.status(200).json({ verified: true });
}

// A3
export async function resendOtp(req: Request, res: Response) {
  await authService.resendOtp(req.body);
  res.status(200).json({ message: "If that address is waiting for a code, a new one is on its way." });
}

// A4
export async function login(req: Request, res: Response) {
  const result = await authService.login(req.body, req.ip);

  if (result.mfaRequired) {
    return res.status(200).json({ user: result.user, mfaRequired: true, mfaToken: result.mfaToken });
  }

  // An admin (any admin role) who has not enrolled: a restricted token for the enrollment routes only, no refresh cookie.
  if (result.mfaEnrollmentRequired) {
    return res.status(200).json({ accessToken: result.accessToken, user: result.user, mfaEnrollmentRequired: true });
  }

  setRefreshCookie(res, result.refreshToken);
  res.status(200).json({ accessToken: result.accessToken, user: result.user });
}

// A4b
export async function mfaVerify(req: Request, res: Response) {
  const { accessToken, refreshToken, recoveryCodesRemaining } = await authService.mfaVerify(req.body, req.ip);
  setRefreshCookie(res, refreshToken);
  res.status(200).json({ accessToken, ...(recoveryCodesRemaining !== undefined ? { recoveryCodesRemaining } : {}) });
}

// A4c-0
export async function mfaEnrollRequestCode(req: Request, res: Response) {
  const result = await authService.mfaEnrollRequestCode(req.user!.sub);
  res.status(200).json(result);
}

// A4c
export async function mfaEnrollStart(req: Request, res: Response) {
  const result = await authService.mfaEnrollStart(req.user!.sub, req.body);
  res.status(200).json(result);
}

// A4e
export async function regenerateRecoveryCodes(req: Request, res: Response) {
  const result = await authService.regenerateRecoveryCodes(req.user!.sub, req.body, req.ip);
  res.status(200).json(result);
}

// Moving the authenticator to a new phone (auth/mfaMove.ts)
export async function mfaStatus(req: Request, res: Response) {
  res.status(200).json(await mfaMove.getMfaStatus(req.user!.sub));
}

export async function mfaMoveRequestCode(req: Request, res: Response) {
  res.status(200).json(await mfaMove.requestMoveCode(req.user!.sub));
}

export async function mfaMoveStart(req: Request, res: Response) {
  res.status(200).json(await mfaMove.startMove(req.user!.sub, req.body, req.ip));
}

export async function mfaMoveConfirm(req: Request, res: Response) {
  const { accessToken, refreshToken, recoveryCodes } = await mfaMove.confirmMove(req.user!.sub, req.body, req.ip);
  setRefreshCookie(res, refreshToken);
  res.status(200).json({ accessToken, recoveryCodes });
}

export async function mfaMoveCancel(req: Request, res: Response) {
  await mfaMove.cancelMove(req.user!.sub);
  res.status(204).send();
}

// A8b
export async function setPassword(req: Request, res: Response) {
  await authService.setPassword(req.body, req.ip);
  res.status(200).json({ message: "Password set. You can sign in now." });
}

// A4d
export async function mfaEnrollConfirm(req: Request, res: Response) {
  const result = await authService.mfaEnrollConfirm(req.user!.sub, req.body, req.ip);
  res.status(200).json(result);
}

// A5
export async function refresh(req: Request, res: Response) {
  const token = req.cookies?.[REFRESH_COOKIE_NAME];
  if (!token) throw new UnauthorizedError("Missing refresh token");

  const { accessToken, refreshToken, refreshLifeMs } = await authService.refresh(token);
  setRefreshCookie(res, refreshToken, refreshLifeMs);
  res.status(200).json({ accessToken });
}

// A6
export async function logout(req: Request, res: Response) {
  // No access token needed: the refresh cookie is what is being ended, and one that has expired must not stop that.
  const token = req.cookies?.[REFRESH_COOKIE_NAME];
  await authService.logout(token, req.ip);
  clearRefreshCookie(res);
  res.status(204).send();
}

// A7
export async function forgotPassword(req: Request, res: Response) {
  await authService.forgotPassword(req.body, req.ip);
  res.status(200).json({ message: "If that email is registered, a reset code has been sent" });
}

// A8
export async function resetPassword(req: Request, res: Response) {
  await authService.resetPassword(req.body, req.ip);
  res.status(200).json({ message: "Password has been reset" });
}

// A9
export async function changePassword(req: Request, res: Response) {
  const currentRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
  const kept = await authService.changePassword(req.user!.sub, currentRefreshToken, req.body, req.ip);
  if (kept) setRefreshCookie(res, kept.refreshToken);
  res.status(200).json({ message: "Password changed", ...(kept ? { accessToken: kept.accessToken } : {}) });
}

// A10
export async function me(req: Request, res: Response) {
  const result = await authService.getMe(req.user!.sub);
  res.status(200).json(result);
}
