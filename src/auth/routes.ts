import { Router } from "express";
import { authGuard, enrollmentGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody } from "../middleware/validate";
import { MFA_ROLES } from "../config/constants";
import {
  forgotPasswordByAccount,
  forgotPasswordByIp,
  loginByAccount,
  loginByIp,
  mfaMoveCodeByIp,
  mfaMoveCodeByUser,
  mfaMoveConfirmByIp,
  mfaMoveConfirmByUser,
  mfaMoveStartByIp,
  mfaMoveStartByUser,
  logoutByIp,
  mfaVerifyByIp,
  refreshByIp,
  registerByAccount,
  registerByIp,
  resendOtpByAccount,
  resendOtpByIp,
  resetPasswordByIp,
  setPasswordByIp,
  verifyEmailByIp,
} from "../security/rateLimits";
import { requireAllowedOrigin } from "../security/origin";
import * as controller from "./controller";
import * as mobileController from "./mobileController";
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  mfaEnrollConfirmSchema,
  mobileLoginSchema,
  mobileLogoutSchema,
  mobileMfaVerifySchema,
  mobileRefreshSchema,
  mfaEnrollStartSchema,
  mfaMoveConfirmSchema,
  mfaMoveStartSchema,
  mfaVerifySchema,
  registerSchema,
  resendOtpSchema,
  recoveryCodesRegenerateSchema,
  resetPasswordSchema,
  setPasswordSchema,
  verifyEmailSchema,
} from "./schema";

export const authRouter = Router();

// Every route that needs no access token has two kinds of limit: a per-address one first (before the body is even parsed
// for meaning) and, where the body names an account, a per-account one after validation has normalised the email.
// Exact per-code and per-challenge attempt counts, and the repeated-failure lockout, live in the service
// (security/otpStore.ts, security/mfaChallenge.ts, security/lockout.ts).
authRouter.post("/register", registerByIp, validateBody(registerSchema), registerByAccount, controller.register);
authRouter.post("/verify-email", verifyEmailByIp, validateBody(verifyEmailSchema), controller.verifyEmail);
authRouter.post("/resend-otp", resendOtpByIp, validateBody(resendOtpSchema), resendOtpByAccount, controller.resendOtp);
authRouter.post("/login", loginByIp, validateBody(loginSchema), loginByAccount, controller.login);
authRouter.post("/mfa/verify", mfaVerifyByIp, validateBody(mfaVerifySchema), controller.mfaVerify);
// A4c/A4d — first-time enrollment. Gated to admin roles (same set login() gates MFA on) since no other account type is ever
// asked for a TOTP code. The token is the password-only enrolment token, so these routes also re-read the account
// (liveAdminGuard): a deactivated admin, or one whose MFA was just reset, cannot carry on with an old token. Opening an
// enrolment needs the code emailed by request-code as well as the token.
authRouter.post("/mfa/enroll/request-code", enrollmentGuard, liveAdminGuard, roleGuard([...MFA_ROLES]), controller.mfaEnrollRequestCode);
authRouter.post("/mfa/enroll/start", enrollmentGuard, liveAdminGuard, roleGuard([...MFA_ROLES]), validateBody(mfaEnrollStartSchema), controller.mfaEnrollStart);
authRouter.post("/mfa/enroll/confirm", enrollmentGuard, liveAdminGuard, roleGuard([...MFA_ROLES]), validateBody(mfaEnrollConfirmSchema), controller.mfaEnrollConfirm);
// A new set of recovery codes, for an enrolled admin with a normal session; needs a current authenticator code.
authRouter.post("/mfa/recovery-codes/regenerate", authGuard, liveAdminGuard, roleGuard([...MFA_ROLES]), validateBody(recoveryCodesRegenerateSchema), controller.regenerateRecoveryCodes);
// Moving an enrolled admin's authenticator to a new phone (auth/mfaMove.ts), with a normal session. Under /auth so the refresh cookie (path /auth)
// reaches confirm, which hands this device a new one. Limited per account and per address; the lockout and exact attempt counts are in the service.
const mfaSelf = [authGuard, liveAdminGuard, roleGuard([...MFA_ROLES])];
authRouter.get("/mfa", ...mfaSelf, controller.mfaStatus);
authRouter.post("/mfa/move/request-code", ...mfaSelf, mfaMoveCodeByIp, mfaMoveCodeByUser, controller.mfaMoveRequestCode);
authRouter.post("/mfa/move/start", ...mfaSelf, mfaMoveStartByIp, mfaMoveStartByUser, validateBody(mfaMoveStartSchema), controller.mfaMoveStart);
authRouter.post("/mfa/move/confirm", ...mfaSelf, mfaMoveConfirmByIp, mfaMoveConfirmByUser, validateBody(mfaMoveConfirmSchema), controller.mfaMoveConfirm);
authRouter.delete("/mfa/move", ...mfaSelf, controller.mfaMoveCancel);
// refresh and logout act on a cookie the browser attaches by itself, so they also refuse a request that names a site
// outside the allowed origins (security/origin.ts).
authRouter.post("/refresh", refreshByIp, requireAllowedOrigin(), controller.refresh);
authRouter.post("/logout", logoutByIp, requireAllowedOrigin(), controller.logout);
// The investor app's sign-in: the same steps, the same limiters (so the same counters as the web routes) and the same lockout, with
// the refresh token in the JSON body instead of a cookie. No Origin check - a native app sends none, and nothing here reads a cookie.
authRouter.post("/mobile/login", loginByIp, validateBody(mobileLoginSchema), loginByAccount, mobileController.login);
authRouter.post("/mobile/mfa/verify", mfaVerifyByIp, validateBody(mobileMfaVerifySchema), mobileController.mfaVerify);
authRouter.post("/mobile/refresh", refreshByIp, validateBody(mobileRefreshSchema), mobileController.refresh);
authRouter.post("/mobile/logout", logoutByIp, validateBody(mobileLogoutSchema), mobileController.logout);
authRouter.post("/forgot-password", forgotPasswordByIp, validateBody(forgotPasswordSchema), forgotPasswordByAccount, controller.forgotPassword);
authRouter.post("/reset-password", resetPasswordByIp, validateBody(resetPasswordSchema), controller.resetPassword);
// An invited admin's first password, from the emailed link (a random single-use token, not a code).
authRouter.post("/set-password", setPasswordByIp, validateBody(setPasswordSchema), controller.setPassword);
authRouter.post(
  "/change-password",
  authGuard,
  validateBody(changePasswordSchema),
  controller.changePassword,
);
authRouter.get("/me", authGuard, controller.me);
