/**
 * OpenAPI 3.1 document derived from the existing route zod schemas (Phase 0 §1.4 — contract
 * pipeline). Every request schema referenced here is the SAME schema object each route's
 * `validateBody`/`validateQuery`/`validateParams` actually validates against — nothing is
 * rewritten or duplicated, so this document can't drift from what the API really accepts.
 * Response shapes live in openapi/entities.ts and each module's schema.ts (new exports,
 * additive only — see the "Response shapes" section at the bottom of each schema.ts file).
 *
 * Served at GET /openapi.json (src/index.ts) — point openapi-typescript/orval at that URL.
 */
import { z } from "zod";
import { createDocument, type ZodOpenApiOperationObject } from "zod-openapi";
import { adminsPaths } from "./adminsPaths";
import { payoutsAdminPaths } from "./payoutsPaths";
import { portfolioPaths } from "./portfolioPaths";
import { slice7Paths } from "./slice7Paths";
import { poolsPaths } from "./poolsPaths";
import { agentsPaths } from "./agentsPaths";
import { ledgerCorrectionsPaths } from "./ledgerCorrectionsPaths";
import { deletionPaths, withDeletionPaths } from "./deletionPaths";
import { esignBuilderPaths } from "./esignBuilderPaths";
import { generalLedgerPaths } from "./generalLedgerPaths";
import { packageDataRoomPaths } from "./packageDataRoomPaths";
import { categoryProjectsPaths } from "./categoryProjectsPaths";
import { packagePerformancePaths } from "./packagePerformancePaths";
import { statementsPaths } from "./statementsPaths";
import { maturityPaths as maturityPathsFor } from "./maturityPaths";
import { statsPaths } from "./statsPaths";
import {
  adminDocumentRequestListSchema,
  adminDocumentRequestResponseSchema,
  cancelDocumentRequestSchema,
  createDocumentRequestSchema,
  documentRequestParamSchema,
  investorDocumentRequestListSchema,
} from "../kyc/documentRequestSchema";
import {
  changePasswordResponseSchema,
  changePasswordSchema,
  forgotPasswordResponseSchema,
  forgotPasswordSchema,
  loginResponseSchema,
  loginSchema,
  meResponseSchema,
  mfaEnrollConfirmResponseSchema,
  mfaEnrollConfirmSchema,
  mfaEnrollRequestCodeResponseSchema,
  mfaEnrollStartResponseSchema,
  mfaEnrollStartSchema,
  recoveryCodesRegenerateResponseSchema,
  recoveryCodesRegenerateSchema,
  mfaStatusResponseSchema,
  mfaMoveRequestCodeResponseSchema,
  mfaMoveStartSchema,
  mfaMoveStartResponseSchema,
  mfaMoveConfirmSchema,
  mfaMoveConfirmResponseSchema,
  setPasswordResponseSchema,
  setPasswordSchema,
  mfaVerifyResponseSchema,
  mfaVerifySchema,
  refreshResponseSchema,
  registerResponseSchema,
  registerSchema,
  resendOtpResponseSchema,
  resendOtpSchema,
  resetPasswordResponseSchema,
  resetPasswordSchema,
  verifyEmailResponseSchema,
  verifyEmailSchema,
} from "../auth/schema";
import {
  basicInfoSchema,
  companyResponseSchema,
  companySchema,
  individualDetailsResponseSchema,
  individualDetailsSchema,
  investorTypeSchema,
  kycMeResponseSchema,
  kycProfileEnvelopeResponseSchema,
  sourceOfFundsResponseSchema,
  sourceOfFundsSchema,
  submitResponseSchema,
  submitSchema,
} from "../kyc/schema";
// B11's response reuses kycProfileEnvelopeResponseSchema above (already imported) — same
// byte-identical `{kycProfile}` shape B2/B3 already use, not a separate export.
import {
  caseResponseSchema,
  changeScreeningResultResponseSchema,
  changeScreeningResultSchema,
  decisionResponseSchema,
  decisionSchema,
  documentIdParamSchema,
  documentStatusResponseSchema,
  kycIdParamSchema,
  queueQuerySchema,
  queueResponseSchema,
  riskLevelOverrideResponseSchema,
  riskLevelOverrideSchema,
  screeningResponseSchema,
  screeningResultIdParamSchema,
  screeningSchema,
  updateDocumentStatusSchema,
} from "../kyc/adminSchema";
import {
  deleteDocumentResponseSchema,
  downloadResponseSchema,
  presignResponseSchema,
  presignSchema,
  registerDocumentResponseSchema,
  registerDocumentSchema,
} from "../documents/schema";
import {
  categoryDetailResponseSchema,
  categoryIdParamSchema,
  categoryResponseSchema,
  createCategorySchema,
  listCategoriesResponseSchema,
  updateCategorySchema,
} from "../categories/schema";
import {
  createSpvSchema,
  listSpvsResponseSchema,
  spvIdParamSchema,
  spvResponseSchema,
  updateSpvSchema,
} from "../spvs/schema";
import {
  allocationsResponseSchema,
  adminPackageDetailResponseSchema,
  contentResponseSchema,
  createPackageSchema,
  listPackagesQuerySchema,
  listPackagesResponseSchema,
  listPublishedPackagesResponseSchema,
  packageIdParamSchema,
  packageOptionsResponseSchema,
  packagePresignResponseSchema,
  packagePresignSchema,
  packageResponseSchema,
  packageStatusResponseSchema,
  publishedPackageResponseSchema,
  publishPackageSchema,
  setAllocationsSchema,
  updatePackageSchema,
  upsertContentSchema,
} from "../packages/schema";
import { agreementProfileResponseSchema, updateAgreementProfileSchema } from "../investors/schema";
import {
  adminBankAccountResponseSchema,
  bankChangeIdParamSchema,
  bankRequirementsQuerySchema,
  bankRequirementsResponseSchema,
  confirmBankChangeResponseSchema,
  confirmBankChangeSchema,
  investorIdParamSchema,
  ownBankAccountResponseSchema,
  cancelBankChangeResponseSchema,
  resendBankChangeResponseSchema,
  submitBankAccountChangeSchema,
  submitBankChangeResponseSchema,
} from "../investors/bank/schema";
import {
  agreementTermsResponseSchema,
  correctAgreementTermsResponseSchema,
  correctAgreementTermsSchema,
  correctPartyDetailsResponseSchema,
  correctPartyDetailsSchema,
  downloadResponseSchema as esignDownloadResponseSchema,
  envelopeIdParamSchema,
  investmentIdParamSchema as esignInvestmentIdParamSchema,
  signaturePresignResponseSchema,
  signaturePresignSchema,
  signEnvelopeResponseSchema,
  partyDetailsResponseSchema,
  signEnvelopeSchema,
  startEnvelopeResponseSchema,
} from "../esign/schema";
import {
  countersignaturePresignResponseSchema,
  countersignaturePresignSchema,
  countersignatureResponseSchema,
  countersignatureViewResponseSchema,
  createFieldSchema,
  createTemplateRoleSchema,
  dataBindingsResponseSchema,
  deleteFieldResponseSchema,
  fieldIdParamSchema,
  fieldResponseSchema,
  investmentIdParamSchema as esignAdminInvestmentIdParamSchema,
  listTemplatesResponseSchema,
  registerCountersignatureSchema,
  registerTemplateSchema,
  templateDetailResponseSchema,
  templateIdParamSchema,
  templatePresignResponseSchema,
  templatePresignSchema,
  templateResponseSchema,
  templateRoleResponseSchema,
  updateFieldSchema,
} from "../esign/adminSchema";
import {
  commitInvestmentSchema,
  fundingInstructionsResponseSchema,
  investmentIdParamSchema,
  investmentResponseSchema,
  listInvestmentsResponseSchema,
  updateDraftInvestmentSchema,
} from "../investments/schema";
import {
  adminInvestmentDetailResponseSchema,
  adminInvestmentIdParamSchema,
  listInvestmentsAdminQuerySchema,
  listInvestmentsAdminResponseSchema,
  signedAgreementDownloadResponseSchema,
  adminInvestmentDocumentsResponseSchema,
  adminInvestmentDocumentDownloadResponseSchema,
  adminInvestmentDocumentParamSchema,
} from "../investments/adminSchema";
import {
  cancelRefundSchema,
  createRefundSchema,
  listRefundsQuerySchema,
  listRefundsResponseSchema,
  previewRefundQuerySchema,
  raiseRefundResponseSchema,
  refundIdParamSchema,
  refundPreviewResponseSchema,
  refundResponseSchema,
} from "../refunds/schema";
import {
  approvalRequestDetailResponseSchema,
  approvalRequestIdParamSchema,
  approvalRequestResponseSchema,
  approveApprovalRequestSchema,
  listApprovalActionsResponseSchema,
  listApprovalsQuerySchema,
  listApprovalsResponseSchema,
  listDecidedApprovalsQuerySchema,
  listDecidedApprovalsResponseSchema,
  listMyApprovalsQuerySchema,
  listMyApprovalsResponseSchema,
  raiseApprovalRequestSchema,
  rejectApprovalRequestSchema,
  withdrawApprovalRequestSchema,
} from "../approvals/schema";
import {
  listReconciliationsQuerySchema,
  listReconciliationsResponseSchema,
  listReverseFindingsQuerySchema,
  reconciliationIdParamSchema,
  reconciliationResponseSchema,
  resolveReconciliationSchema,
  reverseFindingsResponseSchema,
  stuckPaymentRecordsResponseSchema,
  unmatchReconciliationSchema,
} from "../payments/schema";
import { listLedgerTransactionsQuerySchema, listLedgerTransactionsResponseSchema } from "../ledger/adminSchema";
import { adminDashboardResponseSchema } from "../dashboard/adminSchema";
import { investorSummaryResponseSchema, listInvestorsAdminQuerySchema, listInvestorsAdminResponseSchema } from "../investors/adminSchema";
import { errorEnvelopeEntity } from "./entities";
import { STEP_UP_OPERATIONS } from "./stepUpOperations";
import { EMAIL_VERIFIED_OPERATIONS } from "./emailVerifiedOperations";
import { manualPaymentPaths } from "./manualPaymentPaths";

function errorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: errorEnvelopeEntity } },
  };
}

import {
  balancesCheckResponseSchema,
  createPeriodSchema,
  investmentReturnsResponseSchema,
  listPeriodsQuerySchema,
  nextPeriodQuerySchema,
  nextPeriodResponseSchema,
  periodsDueResponseSchema,
  periodDetailResponseSchema,
  periodIdParamSchema,
  periodListResponseSchema,
  periodPreviewResponseSchema,
  periodResponseSchema,
  raisePeriodResponseSchema,
  raisePeriodSchema,
  reversePeriodSchema,
  roiRangeResponseSchema,
  setRoiRangeSchema,
  updatePeriodSchema,
} from "../returns/adminSchema";
import { BRAND } from "../config/brand";

const notAuthenticated = errorResponse("Missing or invalid access token");
const forbidden = errorResponse("Caller does not have the required role");
const validationFailed = errorResponse("Request failed zod validation");
const badRequest = errorResponse("Request violates a business rule (e.g. wrong KYC status for this action)");
const notFound = errorResponse("Resource not found");

const bearerAuth = { bearerAuth: [] as string[] };
const tooManyRequests = errorResponse("Too many attempts (rate limit or account lock). A Retry-After header says how long to wait.");

function op(partial: ZodOpenApiOperationObject): ZodOpenApiOperationObject {
  return partial;
}

// ==========================================================
// A. AUTH
// ==========================================================

const authPaths = {
  "/auth/register": {
    post: op({
      tags: ["Auth"],
      summary: "A1 — Register a new investor",
      description:
        "Answers identically whether or not the address already has an account, so it cannot be used to find out who is registered: a new address gets an account and an emailed 6-digit code; an existing one gets an email saying so (or, if that account never finished verifying, a fresh code). The email is trimmed and lower-cased. The response carries no user id - verify-email and resend-otp are keyed by the email.",
      requestBody: { content: { "application/json": { schema: registerSchema } } },
      responses: {
        "201": {
          description: "Accepted. A code (or an \"already registered\" notice) is on its way to the address.",
          content: { "application/json": { schema: registerResponseSchema } },
        },
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/verify-email": {
    post: op({
      tags: ["Auth"],
      summary: "A2 — Verify the email OTP",
      description: "Body is { email, otp } (it was { userId, otp }).",
      requestBody: { content: { "application/json": { schema: verifyEmailSchema } } },
      responses: {
        "200": {
          description: "Email verified",
          content: { "application/json": { schema: verifyEmailResponseSchema } },
        },
        "400": errorResponse("Code invalid or expired (also returned for an address with no account)"),
        "422": validationFailed,
        "429": errorResponse("Five wrong guesses used this code up (exact, even for simultaneous requests), or the address's rate limit tripped. A new code is not issued until the old one would have expired."),
      },
    }),
  },
  "/auth/resend-otp": {
    post: op({
      tags: ["Auth"],
      summary: "A3 — Resend the email OTP",
      description: "Body is { email } (it was { userId }). The same 200 for any address; at most one per cooldown period per address. A resend keeps the live code's attempt count.",
      requestBody: { content: { "application/json": { schema: resendOtpSchema } } },
      responses: {
        "200": {
          description: "OTP resent",
          content: { "application/json": { schema: resendOtpResponseSchema } },
        },
        "422": validationFailed,
        "429": errorResponse("Resend cooldown still active, or the rate limit tripped"),
      },
    }),
  },
  "/auth/login": {
    post: op({
      tags: ["Auth"],
      summary: "A4 — Login",
      requestBody: { content: { "application/json": { schema: loginSchema } } },
      responses: {
        "200": {
          description:
            "Either tokens (an investor or an agent — never asked for a code, even an agent who set up two-factor sign-in before agents stopped using it), mfaRequired:true plus a single-use mfaToken (an admin role with TOTP enrolled — call A4b next with that token), or mfaEnrollmentRequired:true (any admin role — admin, finance_admin, compliance_admin or super_admin — that has not enrolled TOTP, since two-factor sign-in is mandatory for every admin: the accessToken returned is restricted to POST /auth/mfa/enroll/start and /confirm — every other endpoint refuses it — and no refresh cookie is set; enroll, then sign in again). Sets `refreshToken` as an httpOnly cookie when tokens are returned.",
          content: { "application/json": { schema: loginResponseSchema } },
        },
        "401": errorResponse("Invalid email or password"),
        "403": errorResponse("Account suspended"),
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/mfa/verify": {
    post: op({
      tags: ["Auth"],
      summary: "A4b — Verify admin TOTP and receive tokens",
      description:
        "Body is { mfaToken, totp } or { mfaToken, recoveryCode } - exactly one of totp / recoveryCode. mfaToken is the single-use value A4 returned: bound to that sign-in, valid 5 minutes, dead after success or 5 attempts. A code works once per account per 30-second step. A recovery code (XXXXX-XXXXX, from enrolment or regeneration) works once, in place of an authenticator code; when one is used the response also says how many remain, and the admin and the super admin are emailed. Wrong codes of either kind also count toward the account lockout.",
      requestBody: { content: { "application/json": { schema: mfaVerifySchema } } },
      responses: {
        "200": {
          description: "MFA verified, tokens issued. Sets `refreshToken` as an httpOnly cookie.",
          content: { "application/json": { schema: mfaVerifyResponseSchema } },
        },
        "400": errorResponse("MFA not configured for this account"),
        "401": errorResponse("The token is unknown, expired or used up, or the code is wrong or was already used"),
        "422": validationFailed,
        "429": errorResponse("Too many wrong codes for this sign-in, the account is locked, or the rate limit tripped - sign in again later"),
      },
    }),
  },
  "/auth/mfa/enroll/request-code": {
    post: op({
      tags: ["Auth"],
      summary: "A4c-0 — Email the code that opens an MFA enrolment",
      description:
        "Takes the restricted enrolment token (login's mfaEnrollmentRequired). Emails a 6-digit code to the admin's own mailbox (valid for the OTP lifetime, 5 wrong tries, at most one request per 60 seconds). The code is needed by A4c in addition to the token, so a stolen password alone cannot attach an attacker's authenticator.",
      security: [bearerAuth],
      responses: {
        "200": { description: "The code is on its way", content: { "application/json": { schema: mfaEnrollRequestCodeResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "409": errorResponse("MFA is already enabled for this account"),
        "429": errorResponse("Asked again too soon, or the earlier code's attempts are used up"),
      },
    }),
  },
  "/auth/mfa/enroll/start": {
    post: op({
      tags: ["Auth"],
      summary: "A4c — Start (or restart) admin MFA enrollment",
      description:
        "Needs the 6-digit code emailed by A4c-0 (each start uses a fresh one). Generates a fresh TOTP secret and returns an otpauth:// URI for admin-web to render as a QR code — the secret is stored but NOT yet active (twoFactorEnabled stays false) until A4d confirms it with a real code. Opens a confirmation window of 5 attempts (A4d). 409s once MFA is already enabled; an admin's MFA is cleared only by the super admin (POST /admin/admins/{id}/reset-mfa).",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: mfaEnrollStartSchema } } },
      responses: {
        "200": {
          description: "Fresh secret + otpauth:// URI, not yet active",
          content: { "application/json": { schema: mfaEnrollStartResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "400": errorResponse("The emailed code is wrong or expired"),
        "409": errorResponse("MFA is already enabled for this account"),
        "422": validationFailed,
        "429": errorResponse("Too many wrong codes - wait and request a new one"),
      },
    }),
  },
  "/auth/mfa/enroll/confirm": {
    post: op({
      tags: ["Auth"],
      summary: "A4d — Confirm enrollment with one code from the scanned app",
      description:
        "Only this call flips twoFactorEnabled to true. Requires A4c to have been called first. 5 attempts per enrolment; after that the pending secret is discarded (429) and the admin requests a new emailed code and starts again. On success the response carries the admin's ten one-time recovery codes - shown once, only a hash is kept. The admin and the super admin are emailed. The session is not upgraded: sign in again.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: mfaEnrollConfirmSchema } } },
      responses: {
        "200": {
          description: "MFA is now enabled for this account",
          content: { "application/json": { schema: mfaEnrollConfirmResponseSchema } },
        },
        "400": errorResponse("Enrollment was never started (call A4c first)"),
        "401": errorResponse("Missing/invalid access token, or the submitted code is wrong"),
        "403": forbidden,
        "409": errorResponse("MFA is already enabled for this account"),
        "422": validationFailed,
      },
    }),
  },
  "/auth/mfa/recovery-codes/regenerate": {
    post: op({
      tags: ["Auth"],
      summary: "A4e — Get a new set of ten recovery codes",
      description:
        "For an enrolled admin with a normal session. Needs a current authenticator code (spent like any other: once per 30-second step; wrong ones count toward the lockout). All earlier codes, used or not, stop working. The new codes are shown once.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: recoveryCodesRegenerateSchema } } },
      responses: {
        "200": { description: "The new codes", content: { "application/json": { schema: recoveryCodesRegenerateResponseSchema } } },
        "401": errorResponse("Missing/invalid access token, or the code is wrong or was already used"),
        "403": forbidden,
        "409": errorResponse("Two-factor sign-in is not set up"),
        "422": validationFailed,
        "429": errorResponse("The account is locked"),
      },
    }),
  },
  "/auth/mfa": {
    get: op({
      tags: ["Auth"],
      summary: "The signed-in admin's own two-factor state (Account -> Security)",
      description: "Whether two-factor sign-in is set up, how many recovery codes are unused, and an authenticator change waiting to be confirmed (or null). Admin roles only.",
      security: [bearerAuth],
      responses: {
        "200": { description: "Two-factor state", content: { "application/json": { schema: mfaStatusResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/auth/mfa/move/request-code": {
    post: op({
      tags: ["Auth"],
      summary: "Email the code needed to move the authenticator with a recovery code",
      description:
        "Only for the old-phone-gone path: POST /auth/mfa/move/start with a recoveryCode also needs this emailed 6-digit code (valid for the OTP lifetime, 5 wrong tries, at most one request per 60 seconds and 5 an hour). Sent to the admin's own mailbox.",
      security: [bearerAuth],
      responses: {
        "200": { description: "The code is on its way", content: { "application/json": { schema: mfaMoveRequestCodeResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "409": errorResponse("MFA_NOT_ENROLLED: two-factor sign-in is not set up"),
        "429": errorResponse("Asked again too soon, or the earlier code's attempts are used up. A Retry-After header says how long to wait."),
      },
    }),
  },
  "/auth/mfa/move/start": {
    post: op({
      tags: ["Auth"],
      summary: "Start moving the authenticator to a new phone",
      description:
        "Body is { password, totp } (a code from the OLD authenticator) or { password, recoveryCode, emailCode } (old phone gone: a recovery code, which is spent, plus the code from POST /auth/mfa/move/request-code). Returns a NEW secret and otpauth:// URI for the new phone; it is stored encrypted and NOT active - the current authenticator keeps working until POST /auth/mfa/move/confirm. Valid 15 minutes; starting again replaces it. A wrong password or code counts toward the account lockout. Using a recovery code emails the admin and the super admin.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: mfaMoveStartSchema } } },
      responses: {
        "200": { description: "The new authenticator's secret, not yet active", content: { "application/json": { schema: mfaMoveStartResponseSchema } } },
        "400": errorResponse("EMAIL_CODE_INVALID: the emailed code is wrong or expired"),
        "401": errorResponse("MFA_MOVE_CREDENTIALS_INVALID: the password or code is wrong (one message for both); TOTP_ALREADY_USED: that authenticator code was already used; or the access token is missing/invalid"),
        "403": forbidden,
        "409": errorResponse("MFA_NOT_ENROLLED: two-factor sign-in is not set up"),
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/mfa/move/confirm": {
    post: op({
      tags: ["Auth"],
      summary: "Confirm the new phone and switch to it",
      description:
        "A code from the NEW authenticator. 5 attempts per change; the fifth wrong one cancels it (429 MFA_MOVE_ATTEMPTS_EXHAUSTED; the current authenticator still works). On success, at once and together: the new authenticator replaces the old one, a new set of ten recovery codes replaces the old set (shown once), and every session of the account ends - this one is handed a new access token (in the body) and refresh cookie. Audited; the admin, the super admin and the security alert list are emailed.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: mfaMoveConfirmSchema } } },
      responses: {
        "200": { description: "Switched. Sets a new `refreshToken` httpOnly cookie.", content: { "application/json": { schema: mfaMoveConfirmResponseSchema } } },
        "401": errorResponse("MFA_CODE_INVALID: the code is wrong; TOTP_ALREADY_USED: that code was already used; or the access token is missing/invalid"),
        "403": forbidden,
        "409": errorResponse("MFA_MOVE_NOT_STARTED: no change is waiting (never started, cancelled, expired, or two-factor sign-in was reset)"),
        "422": validationFailed,
        "429": errorResponse("MFA_MOVE_ATTEMPTS_EXHAUSTED: too many wrong codes, the change was cancelled - start again; or the account is locked or the rate limit tripped. A Retry-After header says how long to wait."),
      },
    }),
  },
  "/auth/mfa/move": {
    delete: op({
      tags: ["Auth"],
      summary: "Cancel an authenticator change that has not been confirmed",
      description: "Drops the waiting new secret; the current authenticator was never touched. 204 whether or not one was waiting.",
      security: [bearerAuth],
      responses: {
        "204": { description: "Nothing is waiting any more" },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/auth/set-password": {
    post: op({
      tags: ["Auth"],
      summary: "A8b — Set the first password from an admin or agent invitation link",
      description:
        "Public. Body is { token, password } - the token from the emailed link (single use, 72 hours; a re-invite kills the old link) and a password meeting the usual rules. Sets the password and marks the email verified; returns no session. The person signs in next: an admin is taken through MFA enrolment before they get a real token; an agent gets a session from the password alone. Every failure is the same message.",
      requestBody: { content: { "application/json": { schema: setPasswordSchema } } },
      responses: {
        "200": { description: "Password set", content: { "application/json": { schema: setPasswordResponseSchema } } },
        "400": errorResponse("The link is invalid, used, replaced or expired"),
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/refresh": {
    post: op({
      tags: ["Auth"],
      summary: "A5 — Rotate the refresh token",
      requestParams: {
        cookie: z.object({
          refreshToken: z.string().meta({ description: "httpOnly cookie set by A4/A4b" }),
        }),
      },
      responses: {
        "200": {
          description: "Refresh rotated (old token spent). Sets a new `refreshToken` cookie. Presenting the SAME token again within 30 seconds (a double reload, two tabs) returns the same new session: the same new cookie value, an access token with the same expiry, and the cookie's remaining life - nothing is extended. After 30 seconds a spent token ends the whole session family.",
          content: { "application/json": { schema: refreshResponseSchema } },
        },
        "401": errorResponse("Missing, revoked, or expired refresh token"),
        "403": errorResponse("The request names a site (Origin/Referer) that is not an allowed origin"),
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/logout": {
    post: op({
      tags: ["Auth"],
      summary: "A6 — Logout",
      description: "Needs no access token - only the refresh cookie - so a person whose access token has expired can still end their session. Always 204 (an unknown cookie is simply nothing to revoke).",
      responses: {
        "204": { description: "Refresh token revoked, cookie cleared" },
        "403": errorResponse("The request names a site (Origin/Referer) that is not an allowed origin"),
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/forgot-password": {
    post: op({
      tags: ["Auth"],
      summary: "A7 — Request a password reset code",
      description:
        "Emails a 6-digit OTP code (not a link/token) — same UX pattern as A2 email verification. Redesigned post-spec from the original opaque-token flow.",
      requestBody: { content: { "application/json": { schema: forgotPasswordSchema } } },
      responses: {
        "200": {
          description: "Generic success — does not reveal whether the email is registered",
          content: { "application/json": { schema: forgotPasswordResponseSchema } },
        },
        "422": validationFailed,
        "429": errorResponse("One request a minute and three an hour per address (whether or not it has an account). While a code is live its attempt count carries over; once used up no new code goes out until it expires."),
      },
    }),
  },
  "/auth/reset-password": {
    post: op({
      tags: ["Auth"],
      summary: "A8 — Reset password using the emailed OTP code",
      description:
        "Every failure (no such flow, wrong code, too many attempts, expired) returns the same generic error — never distinguishes \"no account\" from \"wrong code\", preserving A7's non-enumeration property. Revokes every refresh token for the account (all sessions; A9 change-password instead hands the caller's own session a new pair).",
      requestBody: { content: { "application/json": { schema: resetPasswordSchema } } },
      responses: {
        "200": {
          description: "Password reset, all refresh tokens revoked",
          content: { "application/json": { schema: resetPasswordResponseSchema } },
        },
        "400": errorResponse("Invalid or expired code"),
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/change-password": {
    post: op({
      tags: ["Auth"],
      summary: "A9 — Change password while logged in",
      description:
        "Distinct from A7/A8's logged-out forgot/reset flow. Ends every session of the account at once (earlier access tokens stop working on admin routes, every refresh token is revoked). If this browser's refresh cookie came with the request, this session is handed a new pair: `accessToken` in the body and a new refresh cookie; otherwise (the investor app) every session ends. A wrong currentPassword counts toward the account lockout.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: changePasswordSchema } } },
      responses: {
        "200": {
          description: "Password changed, every other session ended",
          content: { "application/json": { schema: changePasswordResponseSchema } },
        },
        "401": errorResponse("Missing/invalid access token, or currentPassword is incorrect"),
        "422": validationFailed,
        "429": tooManyRequests,
      },
    }),
  },
  "/auth/me": {
    get: op({
      tags: ["Auth"],
      summary: "A10 — Get the caller's own identity",
      description:
        "Post-spec addition: neither the MFA-verify response nor the refresh response ever carried user identity (both return only accessToken), so a page reload or any MFA-gated login (mandatory for admin-web) left the frontend with no user data. fullName is set at registration (A1) and is null for admin-only accounts with no investor_profile. investorRfid is the investor's own RFID (BX-RFID-xxxxxx), generated once at their first activation and never changed; null before that and for admin accounts.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "The caller's own id/email/roles/fullName",
          content: { "application/json": { schema: meResponseSchema } },
        },
        "401": notAuthenticated,
      },
    }),
  },
};

// ==========================================================
// A2. INVESTORS — invest-flow data (Slice 3, 6.2). The "current" carry-forward profile fields
// (identity document, next of kin, bank account) 6.3's commit reads from and the future
// e-sign step (6.4) will snapshot from at signing. See CLAUDE.md's invest-flow-data entry.
// ==========================================================

const investorsPaths = {
  "/investors/me/agreement-profile": {
    get: op({
      tags: ["Investors"],
      summary: "Get the caller's own agreement-profile data (identity doc, next of kin, bank details)",
      description:
        "Identity document number is the investor's own record only — never returned for any other investor. `investingAccount` is the payout bank account, MASKED (the account number or IBAN shows only its last four characters). `requirements` says which details the agreement requires of THIS investor (`required`) and which are still missing (`missing`, each with a message written for the investor) — use it for required markers and a checklist instead of keeping a list of your own; the bank-account items follow the bank's country (see GET /investors/me/bank-account/requirements). `pendingBankChange` is a bank-details change waiting for its emailed code, if any. The account's currency is always USD.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "Current values — null where nothing has been saved yet",
          content: { "application/json": { schema: agreementProfileResponseSchema } },
        },
        "401": notAuthenticated,
      },
    }),
    patch: op({
      tags: ["Investors"],
      summary: "Update the caller's own agreement-profile data",
      description:
        "Every field is independently optional. The identity document and next of kin apply at once (omitted = untouched, explicit null = cleared). The payout bank account — accountHolder (an individual's first and last name; a company's name is its registered name), accountAddress (structured) and bankDetails — each present part replaces the stored one. A save with a required bank detail empty (bank country, bank name, holder first and last name, account number or IBAN, SWIFT/BIC) is 422 BANK_DETAILS_INVALID with details.fieldErrors per field, nothing saved; no value is checked for its format. Details that do not exist yet (no account, or none with bank details) apply AT ONCE with no code (`bankAccountChange.status` applied, with the saved account); a CHANGE to existing details applies only when the investor confirms the 6-digit code emailed to them (pending_confirmation, POST /investors/me/bank-account/changes/{changeId}/confirm); identical details are `unchanged` and do nothing. Airwallex's check runs in the background, never blocks a save and is not shown to the investor (admins see its result). `legalName` is refused with 422 — the account holder is entered as accountHolder. `bankDetails.currency` is refused with 422 — every payout is USD. Editing these never changes a past investment's own frozen snapshot (investments.agreementPartySnapshot) — only what a FUTURE investment would pre-fill from. Signing is refused (409) while a bank change to existing details is waiting for its code.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: updateAgreementProfileSchema } } },
      responses: {
        "200": {
          description: "Updated values",
          content: { "application/json": { schema: agreementProfileResponseSchema } },
        },
        "401": notAuthenticated,
        "422": validationFailed,
      },
    }),
  },
};

// ==========================================================
// A3. INVESTMENTS — commit (Slice 3, 6.3). An approved investor commits to a published
// package; the investment is created in draft, no ledger postings yet (money only moves once
// funding/activation exist). See CLAUDE.md's commit entry for the full validation/resume/
// multiple-draft design.
// ==========================================================

const investmentsPaths = {
  "/investments": {
    post: op({
      tags: ["Investments"],
      summary: "6.3 — Commit to a published package (creates a draft investment)",
      description:
        "Idempotent per (investor, package) while the existing one stays in draft: calling this again for a package the caller already has an unsigned draft investment in returns that same draft (200) instead of creating a second one — this is how the invest flow resumes after the investor abandons it partway through. The submitted body is ignored on a resume; use PATCH /investments/:id to change an existing draft's fields. A brand-new draft is 201. Every validation failure names the specific field/reason — see the 422/403/404/409 responses below.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: commitInvestmentSchema } } },
      responses: {
        "201": {
          description: "New draft investment created",
          content: { "application/json": { schema: investmentResponseSchema } },
        },
        "200": {
          description: "An existing draft for this package was found and returned instead (resume)",
          content: { "application/json": { schema: investmentResponseSchema } },
        },
        "401": notAuthenticated,
        "403": errorResponse("KYC is not approved yet"),
        "404": errorResponse("Package doesn't exist or isn't published — the two are indistinguishable on purpose"),
        "409": errorResponse("Package has no disclaimer text configured yet"),
        "422": validationFailed,
      },
    }),
    get: op({
      tags: ["Investments"],
      summary: "List the caller's own investments",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "Every investment belonging to the caller, most recent first",
          content: { "application/json": { schema: listInvestmentsResponseSchema } },
        },
        "401": notAuthenticated,
      },
    }),
  },
  "/investments/{id}": {
    get: op({
      tags: ["Investments"],
      summary: "Get one of the caller's own investments",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: {
        "200": {
          description: "The investment",
          content: { "application/json": { schema: investmentResponseSchema } },
        },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
      },
    }),
    patch: op({
      tags: ["Investments"],
      summary: "Edit a draft investment's amount, payout frequency, or MAF tenure",
      description:
        "Only allowed while status is draft — once signing happens these are fixed because they're printed on the agreement (409 otherwise). Every field re-validated against the same rules as commit, against the merged existing+incoming state.",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      requestBody: { content: { "application/json": { schema: updateDraftInvestmentSchema } } },
      responses: {
        "200": {
          description: "Updated investment",
          content: { "application/json": { schema: investmentResponseSchema } },
        },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
        "409": errorResponse("Investment has moved past draft and can no longer be edited"),
        "422": validationFailed,
      },
    }),
  },
  "/investments/{id}/funding-instructions": {
    get: op({
      tags: ["Investments"],
      summary: `6.5 — Get ${BRAND.company}'s bank details and this investment's payment reference`,
      description:
        "Only available once the investment has been signed (docs_signed or later) — a draft investment 409s, since there's nothing to fund yet. The first read after signing moves the investment from docs_signed to pending_funding; later reads (including once funds have actually arrived) change nothing about its status. The bank details are always the package's current ones, so a later read can show a different account than an earlier one. The reference must be included with the wire transfer so it can be matched automatically; bank charges along the way may mean a slightly smaller amount is received than was sent.",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: {
        "200": {
          description: "Bank details, the payment reference, and factual notes about the transfer",
          content: { "application/json": { schema: fundingInstructionsResponseSchema } },
        },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
        "409": errorResponse("Investment hasn't been signed yet"),
      },
    }),
  },
  "/investments/{id}/cancel": {
    post: op({
      tags: ["Investments"],
      summary: "Cancel your own draft investment",
      description:
        "No request body. Cancels an investment that is still a draft: not signed, no payment declared or received, no deposit tied to it, not in a pool and not a reinvestment. The investment is kept with status cancelled (it is never deleted) and leaves the investor free to start again on the same package. No money has moved, so nothing is booked and nobody is notified. Cancelling again returns 200 with the same investment. Any other state 409s with error.code INVESTMENT_NOT_CANCELLABLE and a message written for the investor (signed, a reinvestment, in a pool, a payment on record, or cancelled some other way, for example by a refund).",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: {
        "200": { description: "The investment, with status cancelled", content: { "application/json": { schema: investmentResponseSchema } } },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
        "409": errorResponse("Not a draft this investor can cancel — error.code INVESTMENT_NOT_CANCELLABLE"),
      },
    }),
  },
  "/investments/{id}/payment-sent": {
    post: op({
      tags: ["Investments"],
      summary: `Tell ${BRAND.company} you have sent your payment`,
      description:
        "No request body. INFORMATION ONLY — records that the investor says they have sent their transfer, and when (investment.paymentSentAt), and emails the finance/admin team so they know one is on its way. It posts nothing to the ledger, moves no money and does not change the investment's status; the payment only counts once it actually arrives (bank deposit matched automatically or by an admin). Allowed while status is pending_funding (with the payment instructions shown) or funding_shortfall (the investor sends the difference); a draft/docs_signed investment, or one whose funds are all in, 409s. In pending_funding it records paymentSentAt; in funding_shortfall it records topUpSentAt instead, leaving the original paymentSentAt as history, and emails admins again because a top-up is new information. Declaring again in the same stage is harmless: it returns 200 with the ORIGINAL time and notifies nobody again. There is no undo. Returns the investment, so the UI can read paymentSentAt straight off the response.",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: {
        "200": { description: "The investment, with paymentSentAt set", content: { "application/json": { schema: investmentResponseSchema } } },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
        "409": errorResponse("Not at the payment step yet, or funds have already been received"),
      },
    }),
  },
  "/investments/{id}/payment-instructions": {
    get: op({
      tags: ["Investments"],
      summary: "Download the payment instructions as a PDF",
      description:
        `A one-page document titled "Payment Instructions" (deliberately not an invoice) with ${BRAND.company}'s letterhead, the investor's name (the company name for a business investor), the package, the amount, the payment reference and the package's current bank details — the same account GET .../funding-instructions shows — plus the note that bank charges may reduce the amount received. Generated fresh on every call, never stored. Bearer auth is required, so a plain link or window.open will not work: fetch it as a blob with the Authorization header and save it (Content-Disposition suggests the filename). Same availability as funding-instructions: a draft investment 409s, and the first call after signing moves docs_signed to pending_funding exactly like that endpoint does.`,
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: {
        "200": { description: "application/pdf body (Content-Disposition: attachment)" },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or belongs to a different investor — indistinguishable on purpose"),
        "409": errorResponse("Investment hasn't been signed yet"),
        "422": errorResponse(`The payment reference, amount or ${BRAND.company}'s bank details contain characters the document can't print — error.code UNSUPPORTED_CHARACTERS. The on-screen funding-instructions are unaffected. (A name or package name it can't print does NOT cause this: that line is left as "Shown in your ${BRAND.name} account".)`),
      },
    }),
  },
};

// ==========================================================
// B. KYC (investor-facing) + DOCUMENTS
// ==========================================================

const kycPaths = {
  "/kyc/me": {
    get: op({
      tags: ["KYC"],
      summary: "B1 — Get or lazily create the caller's KYC profile",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "Full KYC case as it stands (wizard resume state)",
          content: { "application/json": { schema: kycMeResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/kyc/me/document-requests": {
    get: op({
      tags: ["KYC"],
      summary: "The documents compliance has asked the caller for",
      description:
        "When a document on an approved case expires or must be replaced, compliance asks for a new one here; the KYC stays approved. Open and submitted requests first, each group newest first; then fulfilled and cancelled ones. Upload the document with POST /kyc/documents/presign and POST /kyc/documents, sending the request's id as `requestId` and the same owner and category. `rejectionReason` says why the last upload was not accepted while the request is open again. Never names the admin who asked.",
      security: [bearerAuth],
      responses: {
        "200": { description: "The caller's document requests (empty before a KYC case exists)", content: { "application/json": { schema: investorDocumentRequestListSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/kyc/me/basic-info": {
    patch: op({
      tags: ["KYC"],
      summary: "B2 — Save Step 1 basic info",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: basicInfoSchema } } },
      responses: {
        "200": {
          description: "current_step advances to investor_type",
          content: { "application/json": { schema: kycProfileEnvelopeResponseSchema } },
        },
        "400": badRequest,
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/kyc/me/investor-type": {
    patch: op({
      tags: ["KYC"],
      summary: "B3 — Choose individual vs business branch",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: investorTypeSchema } } },
      responses: {
        "200": {
          description: "current_step advances to identity",
          content: { "application/json": { schema: kycProfileEnvelopeResponseSchema } },
        },
        "400": badRequest,
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/kyc/me/individual-details": {
    put: op({
      tags: ["KYC"],
      summary: "B4a — Upsert individual identity details",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: individualDetailsSchema } } },
      responses: {
        "200": {
          description: "Individual details saved",
          content: { "application/json": { schema: individualDetailsResponseSchema } },
        },
        "400": badRequest,
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/kyc/me/company": {
    put: op({
      tags: ["KYC"],
      summary: "B4b — Upsert company KYB (directors, UBOs, beneficial owners)",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: companySchema } } },
      responses: {
        "200": {
          description:
            "Company details saved. Directors/UBOs/beneficial owners are id-reconciled — pass an existing row's `id` back to update it in place, omit it to create a new row, drop it to remove it (blocked with 400 if a document is still attached to that row).",
          content: { "application/json": { schema: companyResponseSchema } },
        },
        "400": badRequest,
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/kyc/me/source-of-funds": {
    put: op({
      tags: ["KYC"],
      summary: "B8 — Upsert source of funds",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: sourceOfFundsSchema } } },
      responses: {
        "200": {
          description: "current_step advances to review",
          content: { "application/json": { schema: sourceOfFundsResponseSchema } },
        },
        "400": badRequest,
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/kyc/me/submit": {
    post: op({
      tags: ["KYC"],
      summary: "B9 — Accept declaration and submit for review",
      description:
        "Post-spec revision (reverted an earlier auto-transition, see CLAUDE.md): status stops at submitted and stays there — it no longer auto-advances to under_review in the same operation. under_review is now set separately, as a side effect of an admin first opening the case (see C2).",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: submitSchema } } },
      responses: {
        "200": {
          description: "status → submitted",
          content: { "application/json": { schema: submitResponseSchema } },
        },
        "400": errorResponse("Declaration not accepted, or status not editable"),
        "401": notAuthenticated,
        "403": forbidden,
        "422": errorResponse("Incomplete — `details.missing` lists what's outstanding"),
      },
    }),
  },
  "/kyc/me/restart": {
    post: op({
      tags: ["KYC"],
      summary: "B11 — Restart after a rejection",
      description:
        "Post-spec addition. Only allowed when status=\"rejected\" — resets status to draft, clears declarationAccepted (a fresh declaration is required on resubmit), and moves current_step to \"review\" (not back to basic_info) since every existing field/document/child record is kept intact as an editable starting point, not wiped. kyc_reviews history (the rejection decision) is untouched — this is a fresh attempt, not an erasure of what happened.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "status → draft, current_step → review, all prior data intact",
          content: { "application/json": { schema: kycProfileEnvelopeResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "409": errorResponse('Only allowed when status is "rejected"'),
      },
    }),
  },
};

const documentsPaths = {
  "/kyc/documents/presign": {
    post: op({
      tags: ["Documents"],
      summary: "B5 — Get a pre-signed S3 PUT url",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: presignSchema } } },
      responses: {
        "200": {
          description: "Upload the file directly to `uploadUrl` (browser → S3), not through the API",
          content: { "application/json": { schema: presignResponseSchema } },
        },
        "400": errorResponse("File too large, unsupported mime type, or ownerId doesn't belong to caller"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("ownerId not found"),
        "409": errorResponse("The caller's KYC is approved and no `requestId` was sent, or `requestId` is not an open document request of the caller's for this category (error.code KYC_DOCUMENTS_LOCKED, with a message for the investor)"),
        "422": validationFailed,
      },
    }),
  },
  "/kyc/documents": {
    post: op({
      tags: ["Documents"],
      summary: "B6 — Register an uploaded document",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: registerDocumentSchema } } },
      responses: {
        "201": {
          description:
            "Document registered. current_step may auto-advance (identity→address→source_of_funds) if this category satisfies the current step.",
          content: { "application/json": { schema: registerDocumentResponseSchema } },
        },
        "400": errorResponse("Invalid objectKey (must be under caller's own kyc/{investorId}/ prefix), or ownerId doesn't belong to caller"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("ownerId not found"),
        "409": errorResponse("The caller's KYC is approved and no `requestId` was sent, or `requestId` is not an open document request of the caller's for this category (error.code KYC_DOCUMENTS_LOCKED, with a message for the investor). The uploaded file is deleted. On success with a `requestId` the request becomes submitted and compliance is told."),
        "422": validationFailed,
      },
    }),
  },
  "/kyc/documents/{id}/download": {
    get: op({
      tags: ["Documents"],
      summary: "B7 — Get a pre-signed S3 GET url for one of the caller's own documents",
      security: [bearerAuth],
      requestParams: { path: z.object({ id: z.string().uuid() }) },
      responses: {
        "200": {
          description: "Ownership-checked — 404s if the document belongs to a different investor",
          content: { "application/json": { schema: downloadResponseSchema } },
        },
        "401": notAuthenticated,
        "404": notFound,
      },
    }),
  },
  "/kyc/documents/{id}": {
    delete: op({
      tags: ["Documents"],
      summary: "B10 — Delete one of the caller's own documents (for a replace flow)",
      description:
        "Post-spec addition. Clears the slot so the frontend can follow with a normal B5/B6 presign+register to upload a replacement — this endpoint doesn't handle the re-upload itself, and doesn't delete the underlying S3 object. Only allowed while the caller's KYC status is draft or more_info_requested (same editable-statuses gate as B2-B9) — 409 otherwise (submitted/under_review/approved/rejected all block it, since documents shouldn't be touchable mid-review or after a final decision via this path).",
      security: [bearerAuth],
      requestParams: { path: z.object({ id: z.string().uuid() }) },
      responses: {
        "200": {
          description: "Document deleted",
          content: { "application/json": { schema: deleteDocumentResponseSchema } },
        },
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("KYC status doesn't allow document edits right now"),
      },
    }),
  },
};

// ==========================================================
// C. ADMIN COMPLIANCE
// ==========================================================

const adminPaths = {
  "/admin/compliance/queue": {
    get: op({
      tags: ["Admin Compliance"],
      summary: "C1 — Compliance queue",
      description:
        "role: compliance_admin | admin | super_admin. Post-spec revision, reverted (see CLAUDE.md): briefly expanded to every registered investor (LEFT JOIN kyc_profiles); reverted per updated product direction back to kyc_profiles-based — investors who never touched the KYC wizard don't appear here at all. `draft` stays excluded (never submitted). `status` values: pending | under_review | more_info_requested | approved | rejected — `pending` is a display rename of the real `submitted` status (distinct from `under_review`, which now specifically means an admin has opened the case, see C2). `email` added, pulled from the linked user. Sorted descending by each case's most recent activity date (GREATEST of submitted_at / last_reviewed_at). `riskLevel` is the case's EFFECTIVE level (`?riskLevel=` filters on it); `hasPendingReview`/`hasBlock` flag whether any subject's effective screening result is potential_match/confirmed_match — screening safety net addition, see CLAUDE.md. `awaitingReview=true` keeps only pending and under_review cases (what still needs a compliance decision; the admin dashboard's count links here). `screeningCount` is the count of effective screening results on file for the case — riskLevel/hasPendingReview/hasBlock can't tell \"never screened\" apart from \"screened, all clear\" (both read false/false), screeningCount is what does: 0 means nothing has been screened yet, >0 with both flags false means it's clear. `documentsExpiring=true` keeps only cases with an identity or company document (not rejected) whose expiry date is within 30 days or has passed: the same window as the daily document expiry alerts; combines with the other filters. `awaiting_second_approval` lists High-risk cases one person approved, waiting for a different person to confirm (not part of awaitingReview: they are decided in the Approval Center). `rescreenRequired` = someone on the case must be screened again and has no newer sanctions and PEP screening (`rescreenRequired=true` keeps only those cases; combines with the other filters); `nameNotLatin` = a name stored before the Latin-script rule is not in Latin script (see the case's nameScriptIssues).",
      security: [bearerAuth],
      requestParams: { query: queueQuerySchema },
      responses: {
        "200": {
          description: "Paginated queue",
          content: { "application/json": { schema: queueResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/compliance/{kycId}": {
    get: op({
      tags: ["Admin Compliance"],
      summary: "C2 — Full case detail",
      description:
        "role: compliance_admin | admin | super_admin. Post-spec addition: if the case is currently `submitted`, opening it here transitions it to `under_review` as a side effect — the first time any admin opens it. Any other status (including an already `under_review` case) is left untouched, so repeat opens are naturally idempotent. Screening safety net addition: `requiredSubjects` lists every subject this case must screen (applicant, directors/UBOs if business, beneficial owners if acting on behalf); each `screeningResults[]` row carries `subjectLabel` (whose result it is), `isEffective` (the most-recent row for that subject+screeningType), and its full `changes[]` history; `riskLevelOverrides[]` is the full history of admin risk-level overrides. `kycProfile.riskLevel` is the effective level, `suggestedRiskLevel` the system's own computed suggestion, `riskLevelOverridden` whether the two currently differ. Also returns `approvalBlockers` (what refuses an approval right now, the same list the approve decision uses), `rescreenFlags` (every re-screen flag, `pending` while it still waits for a sanctions and a PEP screening of that person recorded after it), `pendingSecondApproval` (while the case is awaiting_second_approval: the request, who approved first and what they wrote) and `nameScriptIssues` (names not in Latin script, which name only). `reviews[].confirmedBy` names the second person of a two-person approval.",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      responses: {
        "200": {
          description: "Documents include a fresh pre-signed viewUrl per doc",
          content: { "application/json": { schema: caseResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case not found"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/compliance/{kycId}/screening": {
    post: op({
      tags: ["Admin Compliance"],
      summary: "C3 — Record a manual screening result",
      description:
        "role: compliance_admin | admin | super_admin. provider is always \"manual\" for this MVP endpoint. subjectType now includes beneficial_owner (screening safety net addition) — its subjectId is ownership-checked against this case, same as director/UBO. Recomputes the case's suggested (and, unless overridden, effective) risk level; both are returned. Runs under the case lock and is audited (screening_recorded). A case awaiting its second approval goes back to under_review (the pending request is withdrawn). A confirmed_match recorded on an APPROVED case flags that person for re-screening (the case is not reopened; compliance is told; the investor's new commits and activations wait until a newer sanctions and PEP screening of that person exists). A confirmed match ever recorded keeps the case High risk.",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      requestBody: { content: { "application/json": { schema: screeningSchema } } },
      responses: {
        "201": {
          description: "Screening result recorded",
          content: { "application/json": { schema: screeningResponseSchema } },
        },
        "400": errorResponse("subjectId doesn't belong to a director/UBO/beneficial owner on this case"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case not found"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/compliance/{kycId}/screening/{screeningResultId}": {
    patch: op({
      tags: ["Admin Compliance"],
      summary: "C3b — Change an existing screening result",
      description:
        "role: compliance_admin | admin | super_admin (enforced in the service, not just by the route's roleGuard). Only potential_match→clear, potential_match→confirmed_match, and confirmed_match→clear are allowed — checked against the row's CURRENT value; any other transition (including from clear, which has none) is a 400. `reason` is mandatory. The previous value, new value, who, when, and why are recorded in a permanent change-history row before the screening result itself is updated in place — nothing is ever lost. Writes an audit_logs row. Recomputes the case's suggested (and, unless overridden, effective) risk level; both are returned. Same follow-ups as recording one: a case awaiting its second approval goes back to under_review, and a change to confirmed_match on an APPROVED case flags the person for re-screening. Clearing a confirmed match does not lower the risk: the case stays High (two people to approve).",
      security: [bearerAuth],
      requestParams: { path: screeningResultIdParamSchema },
      requestBody: { content: { "application/json": { schema: changeScreeningResultSchema } } },
      responses: {
        "200": {
          description: "Screening result changed",
          content: { "application/json": { schema: changeScreeningResultResponseSchema } },
        },
        "400": errorResponse("Transition not allowed from the result's current value"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case or screening result not found"),
        "422": errorResponse("Validation failed, or reason missing/empty"),
      },
    }),
  },
  "/admin/compliance/{kycId}/decision": {
    post: op({
      tags: ["Admin Compliance"],
      summary: "C4 — Approve, reject, or request more info",
      description:
        "role: compliance_admin | admin | super_admin. Runs under the case lock and only from a status that can take the decision (409 otherwise, with a sentence saying why): approve from pending/under_review; reject and request_more_info also from awaiting_second_approval (which withdraws the pending second approval). approve → refused (422, `details.blockers`) by the safety net: any subject with an effective sanctions confirmed_match, an effective potential_match on any screening type, a missing required sanctions/PEP result, a pending re-screen (`rescreen_required`), or an identity or company document that has reached its expiry date (`document_expired`, with `documentId` and a `message` naming the document and whose it is). The risk level is recomputed first. If it is High (a declared PEP, or a confirmed match now or ever), `highRiskJustification` is required (400) and two different people from compliance_admin | admin | super_admin are needed: this decision leaves the case `awaiting_second_approval` (the investor still reads under_review and is told nothing) and raises a kyc:approve_high_risk request (`approvalRequestId`), confirmed or rejected by someone else at POST /admin/approvals/{id}/approve or /reject; the first approver can never confirm. Confirming re-runs the safety net and approves the case (review records reviewer = first approver, confirmedBy = second). Rejecting or withdrawing it returns the case to under_review. The super admin approving a High-risk case alone is approved at once and must send a fresh authenticator code in X-Step-Up-Code (no second person; the review records no confirmer). Otherwise approve → kyc_profiles.status=approved, users.status=active, investor notified, and every still-pending document auto-verified (rejected ones untouched). reject → status=rejected. request_more_info → status=more_info_requested, each flagged requestedDocs[] row set to rejected. Every decision is audited (kyc_decision).",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      requestBody: { content: { "application/json": { schema: decisionSchema } } },
      responses: {
        "200": {
          description: "Decision recorded",
          content: { "application/json": { schema: decisionResponseSchema } },
        },
        "400": errorResponse("requestedDocs contains a document id not on this KYC case, or a High-risk approve is missing highRiskJustification"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case not found"),
        "422": errorResponse("Validation failed, or (approve only) blocked by the screening safety net — details.blockers lists the specific subjects/screeningTypes/reasons"),
      },
    }),
  },
  "/admin/compliance/{kycId}/documents/{documentId}": {
    patch: op({
      tags: ["Admin Compliance"],
      summary: "C5 — Manually update a single document's status and/or expiry date",
      description:
        "role: compliance_admin | admin | super_admin. Ownership-checked — the document must actually belong to kycId, same discipline as C3/C4's id checks. Send a status, an expiryDate, or both. verified → kyc_documents.status=verified, verifiedAt=now. rejected → status=rejected, rejectionReason required (no expiryDate with it: 422). expiryDate (YYYY-MM-DD, or null to clear) is recorded when verifying or later to correct it; only on a verified document (409 otherwise). A status writes an audit_logs row (action=document_status_update) with the old and new status; a changed expiry date writes one (action=kyc_document_expiry_date_changed) with the old and new date; sending the date already stored changes nothing. A changed date is alerted again by the daily document expiry alerts. The returned document carries `expired` and `daysUntilExpiry`; when this verify or date leaves the verified document already expired (the expiry day counts), it is still saved and `warnings` holds DOCUMENT_ALREADY_EXPIRED (an expired identity or company document also blocks approval). Runs under the case lock; a status change on a case awaiting its second approval returns it to under_review. On the document a SUBMITTED document request is waiting on: verified fulfils the request and supersedes the document it replaces (`supersededById`, same transaction; a superseded document no longer counts for expiry); rejected sends the request back to open with this rejectionReason and tells the investor. A document that already fulfilled a request can't be rejected (409).",
      security: [bearerAuth],
      requestParams: { path: documentIdParamSchema },
      requestBody: { content: { "application/json": { schema: updateDocumentStatusSchema } } },
      responses: {
        "200": {
          description: "Document updated",
          content: { "application/json": { schema: documentStatusResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Document not found on this KYC case"),
        "409": errorResponse("An expiry date was sent for a document that is not verified and is not being verified by this request, or a rejection of a document that fulfilled a document request"),
        "422": errorResponse("Validation failed: neither status nor expiryDate sent, rejectionReason missing when status is \"rejected\", an expiryDate with status \"rejected\", or not a real date"),
      },
    }),
  },
  "/admin/compliance/{kycId}/document-requests": {
    post: op({
      tags: ["Admin Compliance"],
      summary: "Ask the investor for a new document (approved case)",
      description:
        "role: compliance_admin | admin | super_admin. Only on an APPROVED case (409 KYC_CASE_NOT_APPROVED); the case stays approved and nothing else (investments, payouts, withdrawals) is blocked. ownerType investor (no ownerId), director or ubo (ownerId required: a company's UBO record or an individual's beneficial owner), company (ownerId optional: the case's company record). replacesDocumentId: a document of this case with the same owner and category (422 REPLACED_DOCUMENT_MISMATCH), not already replaced, without another open or submitted request (409). The reason is shown to the investor as written. Audited (kyc_document_requested, ids only); the investor gets a bell item and an update email with no detail, linking to their KYC page. Verify or reject the uploaded document with PATCH /admin/compliance/{kycId}/documents/{documentId}: verified fulfils the request and supersedes the replaced document; rejected (reason required) reopens it with `rejectionReason` and tells the investor.",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      requestBody: { content: { "application/json": { schema: createDocumentRequestSchema } } },
      responses: {
        "201": { description: "Request raised (status open)", content: { "application/json": { schema: adminDocumentRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case, owner or replaced document not found on this case"),
        "409": errorResponse("The case is not approved (KYC_CASE_NOT_APPROVED), the document was already replaced, or a request to replace it is already open"),
        "422": errorResponse("Validation failed, an owner the case can't have (DOCUMENT_REQUEST_OWNER_INVALID), or the replaced document is another owner's or category's (REPLACED_DOCUMENT_MISMATCH)"),
      },
    }),
    get: op({
      tags: ["Admin Compliance"],
      summary: "The case's document requests, newest first",
      description: "role: compliance_admin | admin | super_admin.",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      responses: {
        "200": { description: "Every request on the case", content: { "application/json": { schema: adminDocumentRequestListSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case not found"),
      },
    }),
  },
  "/admin/compliance/{kycId}/document-requests/{requestId}/cancel": {
    post: op({
      tags: ["Admin Compliance"],
      summary: "Cancel an open or submitted document request",
      description:
        "role: compliance_admin | admin | super_admin. A submitted request's uploaded document, still pending, is rejected with the reason \"Request cancelled by compliance\" in the same transaction (audited as document_status_update). The note is kept for admins only. Audited (kyc_document_request_cancelled). The investor is not notified.",
      security: [bearerAuth],
      requestParams: { path: documentRequestParamSchema },
      requestBody: { content: { "application/json": { schema: cancelDocumentRequestSchema } } },
      responses: {
        "200": { description: "Request cancelled", content: { "application/json": { schema: adminDocumentRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Request not found on this KYC case"),
        "409": errorResponse("Already fulfilled or cancelled (DOCUMENT_REQUEST_NOT_OPEN)"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/compliance/{kycId}/risk-level": {
    patch: op({
      tags: ["Admin Compliance"],
      summary: "Override the case's effective risk level",
      description:
        "role: compliance_admin | admin | super_admin (enforced in the service). Raising the level (>= the system's current suggestion) needs no reason; lowering it below the suggestion requires one (400 otherwise). Every override is recorded with the suggestion at the time, the previous effective level, the new level, who, when, and why — full history. Writes an audit_logs row. A suggested High (a declared PEP, or a confirmed match now or ever) is a floor: setting anything below High is refused (409). An override on a case awaiting its second approval returns it to under_review.",
      security: [bearerAuth],
      requestParams: { path: kycIdParamSchema },
      requestBody: { content: { "application/json": { schema: riskLevelOverrideSchema } } },
      responses: {
        "200": {
          description: "Risk level overridden",
          content: { "application/json": { schema: riskLevelOverrideResponseSchema } },
        },
        "400": errorResponse("Lowering below the suggested level without a reason"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("KYC case not found"),
        "422": validationFailed,
      },
    }),
  },
};

// ==========================================================
// D. CATALOG — Slice 2: categories + packages (admin only, this pass)
// ==========================================================

const categoriesPaths = {
  "/admin/categories": {
    get: op({
      tags: ["Categories"],
      summary: "A1 — List all categories",
      description: "role: admin | super_admin. All categories (active and inactive) — small reference list, no pagination.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "All categories with their SPV",
          content: { "application/json": { schema: listCategoriesResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
    post: op({
      tags: ["Categories"],
      summary: "A2 — Create a category",
      description:
        "role: admin | super_admin. `payoutCadence` (required — restored here after a brief post-spec detour where it lived on Package instead, see CLAUDE.md) is a single fixed cadence per category, matching the original reference data (e.g. Gold Trading -> half_yearly, Gold Mining -> yearly).",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: createCategorySchema } } },
      responses: {
        "201": {
          description: "Category created",
          content: { "application/json": { schema: categoryResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("spvId not found"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/categories/{id}": {
    get: op({
      tags: ["Categories"],
      summary: "Get a category with its profile",
      description: "role: admin | super_admin. The category, its profile (description and a fresh cover link) and how many projects it has (shown or hidden).",
      security: [bearerAuth],
      requestParams: { path: categoryIdParamSchema },
      responses: {
        "200": { description: "The category", content: { "application/json": { schema: categoryDetailResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Category not found"),
        "422": validationFailed,
      },
    }),
    patch: op({
      tags: ["Categories"],
      summary: "A3 — Update a category",
      description:
        "role: admin | super_admin. Audited. A category in use is deactivated with active:false (only one never used can be deleted). Also edits the category's profile, which every signed-in investor reads on package pages: `descriptionHtml` (sanitised on write, no images, video or embedded content; null or an empty editor clears it) and `coverImageKey` (an objectKey from POST /admin/categories/{id}/presign with kind cover_image, read back and checked; null removes the cover, and a replaced or removed cover file is deleted).",
      security: [bearerAuth],
      requestParams: { path: categoryIdParamSchema },
      requestBody: { content: { "application/json": { schema: updateCategorySchema } } },
      responses: {
        "200": {
          description: "Category updated",
          content: { "application/json": { schema: categoryResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Category not found"),
        "422": validationFailed,
      },
    }),
  },
};

// Post-spec addition — SPVs were originally fixed reference data (seeded once, no admin
// endpoint), same pattern as categories A1-A3 now that the business needs a real path to add
// a new SPV without a manual DB/seed-script edit.
const spvsPaths = {
  "/admin/spvs": {
    get: op({
      tags: ["SPVs"],
      summary: "A4 — List all SPVs",
      description: "role: admin | super_admin. All SPVs (active and inactive) — small reference list, no pagination.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "All SPVs",
          content: { "application/json": { schema: listSpvsResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
    post: op({
      tags: ["SPVs"],
      summary: "A5 — Create an SPV",
      description: "role: admin | super_admin.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: createSpvSchema } } },
      responses: {
        "201": {
          description: "SPV created",
          content: { "application/json": { schema: spvResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/spvs/{id}": {
    patch: op({
      tags: ["SPVs"],
      summary: "A6 — Update an SPV",
      description:
        "role: admin | super_admin. name/active only — jurisdiction isn't editable once created (it's the SPV's legal identity, not a display attribute). No delete endpoint — SPVs are referenced by categories/packages, deactivate via active:false instead.",
      security: [bearerAuth],
      requestParams: { path: spvIdParamSchema },
      requestBody: { content: { "application/json": { schema: updateSpvSchema } } },
      responses: {
        "200": {
          description: "SPV updated",
          content: { "application/json": { schema: spvResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("SPV not found"),
        "422": validationFailed,
      },
    }),
  },
};

const packagesPaths = {
  "/admin/packages": {
    get: op({
      tags: ["Packages"],
      summary: "B1 — List all packages (admin catalog view)",
      description: "role: admin | super_admin. All statuses visible (draft/published/archived).",
      security: [bearerAuth],
      requestParams: { query: listPackagesQuerySchema },
      responses: {
        "200": {
          description: "Paginated package list",
          content: { "application/json": { schema: listPackagesResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
    post: op({
      tags: ["Packages"],
      summary: "B3 — Create a package",
      description:
        "role: admin | super_admin. Always created as status=draft. `payoutOptions` in the response is COMPUTED (not a request field here) — the distinct payoutCadence values across whichever categories this package's allocations (B5) point at; a brand-new package has no allocations yet so it starts as []. May carry `bankDetails` (the receiving account investors send their money to, sent whole — see packageBankDetailsSchema); saving one emails every admin that this package's account changed (never the account itself) and writes an audit entry.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: createPackageSchema } } },
      responses: {
        "201": {
          description: "Package created (draft)",
          content: { "application/json": { schema: packageResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/packages/options": {
    get: op({
      tags: ["Packages"],
      summary: "Packages to choose from (a package picker)",
      description:
        "role: finance_admin | admin | super_admin. Every package, draft, published or archived, sorted by name, with only its id, name, status and whether the investor chooses its tenure (isDynamic). For a picker such as drafting a profit period; nothing else of the package is here.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "Every package, by name",
          content: { "application/json": { schema: packageOptionsResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/admin/packages/{id}": {
    get: op({
      tags: ["Packages"],
      summary: "B2 — Full package detail (data-room content)",
      description:
        "role: admin | super_admin. content arrays (galleries/keyInfo/resources/documents/sections) are always empty until B6 (content write endpoint, a later pass) exists.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      responses: {
        "200": {
          description: "Package (including its receiving bank account) + allocations + data-room content",
          content: { "application/json": { schema: adminPackageDetailResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found"),
      },
    }),
    patch: op({
      tags: ["Packages"],
      summary: "B4 — Update a package (base fields, and optionally its status)",
      description:
        "role: admin | super_admin. Always editable regardless of current status — no draft/published/archived workflow restriction (post-spec reversal, see CLAUDE.md). Optional `status` field doubles this endpoint as the general-purpose status-change capability: any status is settable from any other status. Targeting `status:\"published\"` still runs the completeness check (see B8) — a data-integrity guard, not a workflow one. Optional `bankDetails` REPLACES the package's receiving bank account whole (omit it to leave the account alone). Any catalog admin may change it, immediately and with no approval; saving a different account writes an audit entry (who, when, IP, full before and after) and emails every admin (admin, finance_admin, super_admin) that this package's account changed and by whom, without any account details. Investments that were already shown payment instructions keep the account they were shown. Saving exactly what is already stored does nothing.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      requestBody: { content: { "application/json": { schema: updatePackageSchema } } },
      responses: {
        "200": {
          description: "Package updated",
          content: { "application/json": { schema: packageResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found"),
        "422": errorResponse("Validation failed, or (when status:\"published\" is targeted) details.missing lists what's outstanding"),
      },
    }),
  },
  "/admin/packages/{id}/allocations": {
    put: op({
      tags: ["Packages"],
      summary: "B5 — Set a package's category allocations",
      description:
        "role: admin | super_admin. Full replace. Weights must be positive and sum to 1.0 (±0.001 tolerance); every categoryId must reference a real category. Always editable regardless of current status (post-spec reversal — previously blocked while published, see CLAUDE.md).",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      requestBody: { content: { "application/json": { schema: setAllocationsSchema } } },
      responses: {
        "200": {
          description: "Allocations replaced",
          content: { "application/json": { schema: allocationsResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found, or a categoryId doesn't exist"),
        "422": errorResponse("Weights don't sum to 1.0, or a categoryId repeats"),
      },
    }),
  },
  "/admin/packages/{id}/content": {
    put: op({
      tags: ["Packages"],
      summary: "B6 — Upsert data-room content (galleries, media, keyInfo, resources, documents, sections)",
      description:
        "role: admin | super_admin. Each of the 7 top-level arrays (galleries, media, keyInfo, resources, documents, sections, faqs) is independently optional — an omitted key leaves that collection untouched, an explicit [] clears it. Every item is upserted by id: an id belonging to this package updates that row; an id not found anywhere is created using that (client-generated) id — this is what lets a new gallery and new media pointing at it be created in the same request, since media.galleryId can reference a gallery id minted in the same call; an id belonging to a DIFFERENT package is rejected. Any existing row for a collection whose id isn't in the incoming array is deleted. media.url/documents.fileUrl come from B7's upload flow — this endpoint only registers already-uploaded object keys/urls. Always editable regardless of current status (post-spec reversal — previously blocked while published, see CLAUDE.md). sections[].content shape depends on blockType: for richtext/table it's a free string (unchanged); for callout it must be {variant: info|warning|success, title?, body} and for metrics {metrics: [{label, value, caption?}]} (max 12) — a mismatched shape for the given blockType is rejected (422), never coerced. Changing a section's blockType clears whichever of content/blockData that new blockType doesn't use. faqs[] is a full replace like the rest: {id?, question (max 300), answerHtml (sanitised HTML, no images/video/embeds, max 3000 characters of text), displayOrder? (defaults to the item's position)}, at most 50. A save of a published package's content records a new version in its history (GET .../versions) when anything investors see changed.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      requestBody: { content: { "application/json": { schema: upsertContentSchema } } },
      responses: {
        "200": {
          description: "Full package content, same shape as B2",
          content: { "application/json": { schema: contentResponseSchema } },
        },
        "400": errorResponse("An id belongs to a different package, or media references an unknown/removed galleryId"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found, or a categoryId doesn't exist"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/packages/{id}/presign": {
    post: op({
      tags: ["Packages"],
      summary: "B7 — Get a pre-signed S3 PUT url for gallery media or a data-room document",
      description:
        "role: admin | super_admin. Separate from /kyc/documents/presign — its own mime allowlist (includes video for kind=gallery_video) and size limits, no KYC-specific owner fields. Reuses lib/s3.ts, doesn't duplicate the S3 client. kind=update_image (for a package update's pictures) follows gallery_image's rules.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      requestBody: { content: { "application/json": { schema: packagePresignSchema } } },
      responses: {
        "200": {
          description: "Upload the file directly to `uploadUrl` (browser → S3), not through the API",
          content: { "application/json": { schema: packagePresignResponseSchema } },
        },
        "400": errorResponse("File too large or unsupported mime type for this kind"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/packages/{id}/publish": {
    post: op({
      tags: ["Packages"],
      summary: "B8 — Publish a package",
      description:
        "role: admin | super_admin. Settable from any current status (post-spec reversal — previously draft-only, see CLAUDE.md), including when already published (harmless re-affirm). Requires at least one allocation (weights already enforced to sum to 1.0 by B5), at least one gallery or section, a disclaimer, and the receiving bank account — 422 with `details.missing` listing exactly what's outstanding (`allocations`, `gallery_or_section`, `disclaimer`, `bank_details`) if not, same pattern as KYC's B9. This completeness check is a data-integrity guard and is the one thing that still applies — B4's optional `status` field runs the identical check when targeting \"published\".",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      requestBody: { content: { "application/json": { schema: publishPackageSchema } } },
      responses: {
        "200": {
          description: "status → published",
          content: { "application/json": { schema: packageStatusResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found"),
        "422": errorResponse("Incomplete — details.missing lists what's outstanding"),
      },
    }),
  },
  "/admin/packages/{id}/archive": {
    post: op({
      tags: ["Packages"],
      summary: "B9 — Archive a package",
      description:
        "role: admin | super_admin. Settable from any current status (post-spec reversal — previously published-only, see CLAUDE.md). No completeness check — archiving has no data-integrity requirement.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      responses: {
        "200": {
          description: "status → archived",
          content: { "application/json": { schema: packageStatusResponseSchema } },
        },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Package not found"),
      },
    }),
  },
};

// ==========================================================
// F. E-SIGN (Slice 3, 6.4) — investor-facing signing flow. See CLAUDE.md's e-sign entry for
// the full field/data-binding/signing/audit-trail design.
// ==========================================================

const esignPaths = {
  "/esign/investments/{investmentId}/envelope": {
    post: op({
      tags: ["E-Sign"],
      summary: "Start (or resume) signing the agreement for one of the caller's own draft investments",
      description:
        "Idempotent per investment while it stays draft and an envelope is still pending — a repeat call returns the SAME envelope, not a new one (same resume idiom as investments' commit()). Picks the currently-active version of the master_investment_agreement template; the chosen envelope keeps that exact template version for its whole lifetime even if a newer version is later activated. `fields[]` describes every field on the template (id, type, fillMode, label, page, position, required, templateRoleKey) so the frontend knows what to render/collect — auto fields need nothing from the investor. `requirements` lists the investor details the agreement still needs (identity document, bank account for payouts): opening the document is allowed with some missing, but signing is refused until `requirements.complete` — show what is missing before the investor tries to sign.",
      security: [bearerAuth],
      requestParams: { path: esignInvestmentIdParamSchema },
      responses: {
        "200": { description: "Envelope + its template's fields", content: { "application/json": { schema: startEnvelopeResponseSchema } } },
        "401": notAuthenticated,
        "404": errorResponse("Investment doesn't exist, or belongs to a different investor"),
        "409": errorResponse("Investment isn't in draft status, or no active agreement template is configured"),
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/preview": {
    get: op({
      tags: ["E-Sign"],
      summary: "Stream the real filled (but unsigned) agreement PDF",
      description:
        "The exact same stamping mechanism used for the final signed document — auto fields only, populated from CURRENT data, recomputed fresh on every call (never cached). A required auto field with no data yet renders as \"[Not yet provided]\" rather than blocking the preview. Latin letters beyond Latin-1 (ş, İ, ł, ...) print correctly; other scripts (Arabic, Urdu, ...) can't be printed yet, and the preview is refused with 422 UNSUPPORTED_CHARACTERS — never printed as question marks.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      responses: {
        "200": { description: "application/pdf body" },
        "401": notAuthenticated,
        "404": notFound,
        "422": errorResponse("Some text uses characters the document can't print (Arabic, Urdu and other non-Latin scripts) — error.code is UNSUPPORTED_CHARACTERS, error.details.fields names each offending field, and error.message is written to show the investor as-is"),
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/party-details": {
    get: op({
      tags: ["E-Sign"],
      summary: "The party details the agreement will print, for the investor to review or correct",
      description:
        "Exactly what the agreement prints for the investor (name, email, phone, nationality or jurisdiction, address, tax id, identity or registration number, next of kin, bank account for distributions), resolved the same way the preview PDF and the signed document are. `editable` is true only while the agreement is unsigned. `readOnlyFields` lists what can't be corrected here, each with a reason written for the investor — email always, and for a company its registered details. The commercial terms are not here: see GET/PATCH /esign/envelopes/{envelopeId}/terms.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      responses: {
        "200": { description: "The details as they will appear on the agreement", content: { "application/json": { schema: partyDetailsResponseSchema } } },
        "401": notAuthenticated,
        "404": notFound,
      },
    }),
    patch: op({
      tags: ["E-Sign"],
      summary: "Correct the party details on the agreement while signing",
      description:
        "Partial update — send only what changed. The correction is written to the investor's OWN record (one value: the agreement and the record can never disagree) and the document re-merges from it, so re-fetch the preview PDF afterwards. Never touches the KYC records. Allowed only while the agreement is unsigned (409 once signed). Ownership-scoped (404 for another investor's envelope). Correctable: fullName, phone, nationality, address, taxId, identityDocumentType, identityDocumentNumber, nextOfKin, legalName + bankDetails (same shape and null handling as PATCH /investors/me/agreement-profile). NOT correctable, and rejected with 422 rather than ignored: email (it is the sign-in identity), the commercial terms (principal, payoutFrequency, chosenTenureYears — see PATCH /esign/envelopes/{envelopeId}/terms) and anything derived (package, reference). A company's signatory can only correct fullName, phone, nextOfKin and the bank account; sending its registered details (nationality, address, taxId, identityDocumentType/Number) is refused with 400 and details.fields naming them. Every actual change is written to the audit log (who, when, IP, each field's before and after). `changed` lists the fields whose printed value actually changed.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      requestBody: { content: { "application/json": { schema: correctPartyDetailsSchema } } },
      responses: {
        "200": { description: "The updated details and which fields changed", content: { "application/json": { schema: correctPartyDetailsResponseSchema } } },
        "400": errorResponse("A company's registered detail was sent (error.message is written to show the investor; details.fields names them)"),
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("The agreement is already signed or no longer open for changes"),
        "422": validationFailed,
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/terms": {
    get: op({
      tags: ["E-Sign"],
      summary: "The commercial terms the agreement will print, for the investor to review or correct",
      description:
        "What the agreement prints for the investment's commercial terms, resolved the same way the preview PDF and the signed document are. `editable` is true only while the agreement is unsigned. Correctable here: `payoutFrequency` (one of `payoutOptions`) and, when `tenureEditable`, `chosenTenureYears` (within `tenureRange`). `readOnlyFields` lists what is shown but can't be changed here, each with a reason written for the investor to show as-is: the amount (change it in the terms step before signing — PATCH /investments/{id}), the package name and, for a fixed-tenure package, its lock-in period.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      responses: {
        "200": { description: "The terms as they will appear on the agreement", content: { "application/json": { schema: agreementTermsResponseSchema } } },
        "401": notAuthenticated,
        "404": notFound,
      },
    }),
    patch: op({
      tags: ["E-Sign"],
      summary: "Correct the payout frequency or lock-in period on the agreement while signing",
      description:
        "Partial update — send only what changed. It updates the investment itself through the same code the terms step uses, with the same rules: `payoutFrequency` must be one the package offers; `chosenTenureYears` (1-5) is required-and-valid for a dynamic package and refused (422) for a fixed-tenure one. The document re-merges from the investment, so re-fetch the preview PDF afterwards. Allowed only while the agreement is unsigned (409 once signed). Ownership-scoped (404 for another investor's envelope). NOT correctable, rejected with 422 (error.details.formErrors carries a message written for the investor, including where to change the amount instead): principal/amount, the package, the agreement reference, and anything derived. Every actual change is written to the audit log (who, when, IP, each term's before and after). `changed` lists the terms that actually changed. Signing is refused (409, nothing signed) if the terms change between building the document and signing.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      requestBody: { content: { "application/json": { schema: correctAgreementTermsSchema } } },
      responses: {
        "200": { description: "The updated terms and which of them changed", content: { "application/json": { schema: correctAgreementTermsResponseSchema } } },
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("The agreement is already signed or no longer open for changes"),
        "422": validationFailed,
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/signature-uploads/presign": {
    post: op({
      tags: ["E-Sign"],
      summary: "Get a pre-signed S3 PUT url for a DRAWN signature image",
      description: "Only for method=drawn signatures (image/png, canvas export) — a typed signature needs no upload, the server renders it. Reused for both the investor's own signature and, in the same session, a witness's.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      requestBody: { content: { "application/json": { schema: signaturePresignSchema } } },
      responses: {
        "200": { description: "Upload the PNG directly to uploadUrl", content: { "application/json": { schema: signaturePresignResponseSchema } } },
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("Envelope is not pending"),
        "422": validationFailed,
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/sign": {
    post: op({
      tags: ["E-Sign"],
      summary: "Sign the agreement — the core e-sign operation",
      description:
        "One flat `values[]` array covers every field kind: a signer_entered field submits `value`, a signature/initials field submits `signature` ({method:\"drawn\",objectKey} from the presign endpoint above, or {method:\"typed\",text}). Who signs besides the investor is `presentRoles`: the keys of the envelope's `signers[]` signing now, in person on this device after the investor (every one with required:true must be listed). A signer left out is skipped entirely: their boxes are left blank on the document, whatever their required flag, and no recipient is made for them. `witnessPresent` is deprecated (true = presentRoles [\"witness\"]) and still accepted until every app has switched. Each signer present gets their own recipient row (their typed name as displayName, their typed email if their boxes ask for one; no account, never emailed). A typed box is checked by its `format`: email and phone by the registration rules (a phone's spaces, brackets, dashes and dots are ignored), a name box in Latin letters (422 NAME_NOT_LATIN, details.fieldId). A required field (auto with no data, or signer_entered/signature not submitted) refuses signing with 422 `details.missing` — nothing is generated or persisted. On success: the final PDF is stamped, hashed, stored privately; both signers' audit rows (ip, user agent, document hash, display name) are written; investments.agreement_party_snapshot is frozen from CURRENT data (not from commit time); the investment moves to docs_signed. Refused (409) if the envelope isn't pending (already signed) or the investment has left draft. Refused (422, code UNSUPPORTED_CHARACTERS) if any text going onto the agreement — the investor's name, address, bank account holder, a typed signature, a witness name — uses characters the document can't print (Arabic, Urdu and other non-Latin scripts; Latin letters like ş or ł are fine): nothing is signed, stored or hashed, so a corrected profile, or a drawn instead of typed signature, can be submitted on the same envelope.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      requestBody: { content: { "application/json": { schema: signEnvelopeSchema } } },
      responses: {
        "200": { description: "Envelope completed", content: { "application/json": { schema: signEnvelopeResponseSchema } } },
        "400": errorResponse("Unknown fieldId, invalid signature objectKey, or witnessPresent:true on an agreement with no witness"),
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("Already signed, or the investment is no longer signable"),
        "422": errorResponse("A required investor detail is missing (error.code AGREEMENT_DETAILS_INCOMPLETE, details.missing lists each with a message for the investor, error.message names them), OR a required field has no value (details.missing lists which), OR some text can't be printed on the agreement (error.code UNSUPPORTED_CHARACTERS, details.fields names them), OR a typed box fails its format (VALIDATION_ERROR or NAME_NOT_LATIN, details.fieldId and details.message), OR a required signer isn't in presentRoles (ROLE_REQUIRED, details.roles lists their keys), OR presentRoles names a key that isn't one of this agreement's signers (ROLE_UNKNOWN, details.roles), OR presentRoles and witnessPresent disagree about the witness (PRESENT_ROLES_CONFLICT). Nothing is signed or stored in any case"),
      },
    }),
  },
  "/esign/envelopes/{envelopeId}/download": {
    get: op({
      tags: ["E-Sign"],
      summary: "Get a pre-signed S3 GET url for the caller's own signed agreement",
      description: "Only once the envelope is completed. Ownership-scoped — 404s for another investor's envelope.",
      security: [bearerAuth],
      requestParams: { path: envelopeIdParamSchema },
      responses: {
        "200": { description: "Short-lived download url", content: { "application/json": { schema: esignDownloadResponseSchema } } },
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("Not signed yet"),
      },
    }),
  },
};

// ==========================================================
// G. E-SIGN ADMIN — template/field configuration and the optional countersignature record.
// role: admin | super_admin throughout (same CATALOG_ROLES gate as categories/SPVs/packages).
// ==========================================================

const esignAdminPaths = {
  "/admin/esign/data-bindings": {
    get: op({
      tags: ["E-Sign Admin"],
      summary: "List every known dataBinding key a fillMode=auto field can use",
      security: [bearerAuth],
      responses: {
        "200": { description: "key + human label per binding", content: { "application/json": { schema: dataBindingsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/admin/esign/templates/presign": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Get a pre-signed S3 PUT url for a new template PDF",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: templatePresignSchema } } },
      responses: {
        "200": { description: "Upload the PDF directly to uploadUrl", content: { "application/json": { schema: templatePresignResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/esign/templates": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Register an uploaded PDF as a new template version",
      description: "Confirms the object is a real, parseable PDF before creating the row. `name` groups versions together — an existing name gets the next version number automatically; status starts as draft. A name has one draft at a time: 409 TEMPLATE_DRAFT_EXISTS (error.details: draftTemplateId, version) while one is open. A draft goes live through POST /admin/esign/templates/{id}/publish (an approval).",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: registerTemplateSchema } } },
      responses: {
        "201": { description: "Template version created (draft)", content: { "application/json": { schema: templateResponseSchema } } },
        "400": errorResponse("Uploaded object is not a valid PDF"),
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
    get: op({
      tags: ["E-Sign Admin"],
      summary: "List every template version",
      security: [bearerAuth],
      responses: {
        "200": { description: "All versions of all templates", content: { "application/json": { schema: listTemplatesResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/admin/esign/templates/{id}": {
    get: op({
      tags: ["E-Sign Admin"],
      summary: "Get one template version's roles, fields and publish rules",
      description: "Also whether it can change (`editable`: a draft with no publish waiting), the publish waiting for it, and its rules: `blockers` (what stops it being published; the publish refuses with exactly this list) and `warnings`. Reads the PDF's page sizes the first time if they were never read.",
      security: [bearerAuth],
      requestParams: { path: templateIdParamSchema },
      responses: {
        "200": { description: "Template + roles + fields", content: { "application/json": { schema: templateDetailResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
      },
    }),
  },
  "/admin/esign/templates/{id}/file": {
    get: op({
      tags: ["E-Sign Admin"],
      summary: "Stream this template version's PDF, as uploaded",
      description:
        "The blank agreement this version was registered with, for the builder to draw its pages and place fields on. Works for every status (draft, active, archived). Bearer auth is required, so fetch it as a blob with the Authorization header (a plain link or window.open will not work). Cache-Control: private, no-store.",
      security: [bearerAuth],
      requestParams: { path: templateIdParamSchema },
      responses: {
        "200": { description: "application/pdf body (Content-Disposition: inline)" },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
      },
    }),
  },
  "/admin/esign/templates/{id}/roles": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Add a signer to a draft (a witness, guarantor, spouse, joint holder...), or set the investor's details",
      description:
        "Every new version is made with the investor, who always signs and can't be removed. `roleKey: investor` updates the investor's label and order. A `key` (or `roleKey: witness`, the same as key witness) adds a signer besides the investor: they sign in person on the investor's device, after the investor, with no account and no email. Optional unless `required`: the investor is asked `prompt` (else \"Do you have a {label}?\"). Each needs a required signature box and a required name box of their own before the version can be published. At most six besides the investor.",
      security: [bearerAuth],
      requestParams: { path: templateIdParamSchema },
      requestBody: { content: { "application/json": { schema: createTemplateRoleSchema } } },
      responses: {
        "201": { description: "Role added", content: { "application/json": { schema: templateRoleResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("ROLE_KEY_TAKEN or ROLE_LABEL_TAKEN (a signer with that key or name is already on it), TOO_MANY_SIGNERS, or the version can't change (TEMPLATE_NOT_EDITABLE: published, archived, or a publish of it is waiting)"),
        "422": errorResponse("Validation failed, or INVESTOR_ALWAYS_SIGNS (required:false on the investor)"),
      },
    }),
  },
  "/admin/esign/templates/{id}/fields": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Add a field to a template — how a developer configures fields today (Slice 7's drag-and-drop builder will call this same endpoint)",
      description:
        "Either a quick field (`preset`, GET /admin/esign/field-presets: it sets type, fillMode, dataBinding and format) or a base type. type/fillMode/dataBinding together decide the field's behavior: fillMode=auto requires dataBinding (validated against GET .../data-bindings); fillMode=signature is required for (and only for) type signature/initials; fillMode=signer_entered covers everything typed by whichever recipient owns the field (templateRoleId). position is {xFrac,yFrac,widthFrac,heightFrac} — normalized 0-1, top-left anchored, survives any page size/zoom (see CLAUDE.md).",
      security: [bearerAuth],
      requestParams: { path: templateIdParamSchema },
      requestBody: { content: { "application/json": { schema: createFieldSchema } } },
      responses: {
        "201": { description: "Field created", content: { "application/json": { schema: fieldResponseSchema } } },
        "400": errorResponse("Unknown dataBinding key"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Template not found, or templateRoleId doesn't belong to it"),
        "422": errorResponse("Validation failed — e.g. fillMode/type mismatch, dataBinding required/forbidden for this fillMode, a format the type doesn't take, or PRESET_NEEDS_OTHER_SIGNER (a quick field typed by another signer placed on the investor, or on no signer)"),
      },
    }),
  },
  "/admin/esign/templates/{id}/fields/{fieldId}": {
    patch: op({
      tags: ["E-Sign Admin"],
      summary: "Move/resize/relabel/retarget an existing field",
      description: "type, fillMode and dataBinding are not editable here — delete and recreate the field to change what it fundamentally is.",
      security: [bearerAuth],
      requestParams: { path: fieldIdParamSchema },
      requestBody: { content: { "application/json": { schema: updateFieldSchema } } },
      responses: {
        "200": { description: "Field updated", content: { "application/json": { schema: fieldResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "422": validationFailed,
      },
    }),
    delete: op({
      tags: ["E-Sign Admin"],
      summary: "Remove a field",
      security: [bearerAuth],
      requestParams: { path: fieldIdParamSchema },
      responses: {
        "200": { description: "Field deleted", content: { "application/json": { schema: deleteFieldResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
      },
    }),
  },
  "/admin/esign/investments/{investmentId}/countersignature/presign": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Get a pre-signed S3 PUT url for the physically countersigned scan",
      security: [bearerAuth],
      requestParams: { path: esignAdminInvestmentIdParamSchema },
      requestBody: { content: { "application/json": { schema: countersignaturePresignSchema } } },
      responses: {
        "200": { description: "Upload directly to uploadUrl", content: { "application/json": { schema: countersignaturePresignResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Investment not found"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/esign/investments/{investmentId}/countersignature": {
    post: op({
      tags: ["E-Sign Admin"],
      summary: "Record the countersigned scan against an investment and mark it countersigned",
      description: "Optional — never required for activation (Slice 3 decision). Create-or-replace: a repeat call updates the same documents (type=agreement) row rather than accumulating duplicates.",
      security: [bearerAuth],
      requestParams: { path: esignAdminInvestmentIdParamSchema },
      requestBody: { content: { "application/json": { schema: registerCountersignatureSchema } } },
      responses: {
        "201": { description: "Recorded", content: { "application/json": { schema: countersignatureResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Investment not found"),
        "422": validationFailed,
      },
    }),
    get: op({
      tags: ["E-Sign Admin"],
      summary: "Get the recorded countersignature, if any",
      security: [bearerAuth],
      requestParams: { path: esignAdminInvestmentIdParamSchema },
      responses: {
        "200": { description: "Record + a fresh pre-signed view url", content: { "application/json": { schema: countersignatureViewResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("No countersignature recorded for this investment"),
      },
    }),
  },
};

// ==========================================================
// F. APPROVALS — Slice 3, 6.8 "Maker-checker". Generic framework — no real action type is
// registered by the running app yet (investment activation / refunds are a later task built
// against this). See CLAUDE.md's approvals entry.
// ==========================================================

const approvalsPaths = {
  "/admin/approvals": {
    post: op({
      tags: ["Approvals"],
      summary: "Raise an approval request (the maker) — executed at once when the maker is the super admin",
      description:
        "role: any admin role passes the router gate — which roles may actually raise THIS action type is a per-action-type rule (registry.ts's raiserRoles), enforced in the service and returned as 403 if the caller's roles don't include one. requestedAmount (if given) is compared against the action's configured threshold to resolve how many approvals are needed and by which roles, snapshotted onto the request at this moment. When the maker holds super_admin there is no second person: the request is raised AND executed in this same transaction (every precondition, staleness check and lock the action takes still runs, and a failure refuses the raise like any other), recorded with status 'approved', directBySuperAdmin true and the super admin as both maker and checker; everyone who would have decided it is emailed as information. 201 either way.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: raiseApprovalRequestSchema } } },
      responses: {
        "201": { description: "Request created, pending", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "400": errorResponse("No approval action is registered for this entityType/action"),
        "401": notAuthenticated,
        "403": errorResponse("Caller's roles are not permitted to raise this action type"),
        "422": validationFailed,
      },
    }),
    get: op({
      tags: ["Approvals"],
      summary: "List pending requests the caller is eligible to decide on right now",
      description:
        "Never includes the caller's own requests (maker != checker for every role but the super admin — see GET /admin/approvals/mine for a maker's own), nor a request they've already decided on (relevant once an action type's threshold requires more than one approval). A request an admin is not eligible to approve simply doesn't appear here. `rfid` filters to requests about one investor, exact match, with or without the BX-RFID- prefix (only requests the caller may read the contents of are matched).",
      security: [bearerAuth],
      requestParams: { query: listApprovalsQuerySchema },
      responses: {
        "200": { description: "Eligible pending requests", content: { "application/json": { schema: listApprovalsResponseSchema } } },
        "401": notAuthenticated,
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/actions": {
    get: op({
      tags: ["Approvals"],
      summary: "Item 4 — describe every registered approval action type",
      description:
        "role: any admin role. Static, registry-level metadata for every action currently registered by the running app (today: investment:activate, reconciliation:manual_match) — what it does (summary), who may raise it, who may approve it (base tier), and its threshold tier if it has one (a higher requestedAmount switches to a different, usually stricter, approverRoles/requiredApprovals). Lets a frontend render what an approval type means without hardcoding it. This is action-TYPE metadata, not one specific request's payload — see GET /admin/approvals/{id}'s own `description` field for that (an action's optional describe() callback).",
      security: [bearerAuth],
      responses: {
        "200": { description: "Every registered action", content: { "application/json": { schema: listApprovalActionsResponseSchema } } },
        "401": notAuthenticated,
      },
    }),
  },
  "/admin/approvals/history": {
    get: op({
      tags: ["Approvals"],
      summary: "Item 5 — decided approvals history (audit trail)",
      description:
        "role: any admin role. Every approval request already decided (approved or rejected), most recently decided first, with its full per-decision trail (who, when, from what IP, their remarks) — unlike GET /admin/approvals (pending-only, scoped to what the caller is personally eligible to act on), this is a system-wide audit view: any admin who reaches this route sees every decided request, not just ones they could have acted on. Filterable by entityType and status (approved|rejected), paginated. `rfid` filters to requests about one investor, exact match, with or without the BX-RFID- prefix (only requests the caller may read the contents of are matched).",
      security: [bearerAuth],
      requestParams: { query: listDecidedApprovalsQuerySchema },
      responses: {
        "200": { description: "Page of decided requests", content: { "application/json": { schema: listDecidedApprovalsResponseSchema } } },
        "401": notAuthenticated,
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/mine": {
    get: op({
      tags: ["Approvals"],
      summary: "Raised by me — the caller's own pending requests and recently decided ones",
      description:
        "role: any admin role. The caller's own requests: every one still pending (newest first), then the ones decided — approved, rejected or withdrawn — in the last recentDays (default 30), most recently decided first, each with its decision trail. This is the only list a maker's own pending request appears in (GET /admin/approvals leaves it out by design). viewerCanWithdraw says whether POST /admin/approvals/{id}/withdraw will work on a row.",
      security: [bearerAuth],
      requestParams: { query: listMyApprovalsQuerySchema },
      responses: {
        "200": { description: "The caller's requests", content: { "application/json": { schema: listMyApprovalsResponseSchema } } },
        "401": notAuthenticated,
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/{id}": {
    get: op({
      tags: ["Approvals"],
      summary: "Get one request's full detail",
      description:
        "Visible to: the maker (to track their own request), anyone currently eligible to decide on it, or a super_admin. Anyone else gets a 404, not a 403 — same anti-enumeration convention as every other ownership-scoped read in this codebase. Includes the full per-decision trail (who, when, from what IP, their remarks) and, if the action type provides one, a human-readable description of what it does. A refund to an account an admin typed in (an unidentified deposit) shows that account's whole number, IBAN and clearing code in `payload.destination` and `description.destination` here — and only here — to someone who can decide the request (`viewerCanDecide`) or raised it; everyone else, every list and history, and every investor-account refund show it masked to the last four characters.",
      security: [bearerAuth],
      requestParams: { path: approvalRequestIdParamSchema },
      responses: {
        "200": { description: "Full detail", content: { "application/json": { schema: approvalRequestDetailResponseSchema } } },
        "401": notAuthenticated,
        "404": errorResponse("Doesn't exist, or the caller has no visibility into it — indistinguishable on purpose"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/{id}/approve": {
    post: op({
      tags: ["Approvals"],
      summary: "Approve (the checker)",
      description:
        "The maker of a request can never approve it, whatever their role — enforced here regardless of the router's broad admin gate — with ONE exception: the super admin may decide any pending request, their own included and whatever its approverRoles say, and their single approval is terminal. If this is the request's terminal (threshold-crossing) approval, the registered action's execute() runs in the SAME database transaction as this decision — both commit together or neither does. A request already approved, rejected, or already decided on by this same caller is refused (409/403).",
      security: [bearerAuth],
      requestParams: { path: approvalRequestIdParamSchema },
      requestBody: { content: { "application/json": { schema: approveApprovalRequestSchema } } },
      responses: {
        "200": { description: "Approved (and executed, if this was the terminal approval)", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": errorResponse("Caller is the maker, already decided, or lacks an eligible role"),
        "404": notFound,
        "409": errorResponse("Already approved or rejected, or the underlying record changed since this request was raised"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/{id}/withdraw": {
    post: op({
      tags: ["Approvals"],
      summary: "Withdraw your own pending request (the maker)",
      description:
        "Maker only, pending only, and only for an action type that can be withdrawn (GET /admin/approvals/actions says which: canBeWithdrawn). The request becomes 'withdrawn' — never 'rejected' — the action's own undo runs in the same transaction (a manual match or unmatch needs none; a refund is cancelled), an audit entry is written, and everyone who could have decided it is emailed. A withdrawal and a decision racing on one request are serialised: exactly one wins. Body is optional: { reason }.",
      security: [bearerAuth],
      requestParams: { path: approvalRequestIdParamSchema },
      requestBody: { content: { "application/json": { schema: withdrawApprovalRequestSchema } } },
      responses: {
        "200": { description: "Withdrawn", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": errorResponse("The caller can see this request but did not raise it"),
        "404": notFound,
        "409": errorResponse("Already decided or withdrawn, or this kind of request cannot be withdrawn"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/approvals/{id}/reject": {
    post: op({
      tags: ["Approvals"],
      summary: "Reject (the checker) — a single rejection ends the request",
      description: "remarks (a reason) is required. Same maker != checker and role rules as approve.",
      security: [bearerAuth],
      requestParams: { path: approvalRequestIdParamSchema },
      requestBody: { content: { "application/json": { schema: rejectApprovalRequestSchema } } },
      responses: {
        "200": { description: "Rejected", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": errorResponse("Caller is the maker, already decided, or lacks an eligible role"),
        "404": notFound,
        "409": errorResponse("Already approved or rejected"),
        "422": errorResponse("Validation failed, or remarks missing/empty"),
      },
    }),
  },
};

// ==========================================================
// E. INVESTOR-FACING PACKAGES (read-only) — Slice 2 Section C
// ==========================================================

const publicPackagesPaths = {
  "/packages": {
    get: op({
      tags: ["Investor Packages"],
      summary: "C1 — List published packages",
      description:
        "Any authenticated caller (not ownership-scoped — packages aren't owned by any one investor — but still requires auth, not fully public). Only status=published packages, ever. Lighter shape than B1's admin list: no status/active/draft fields.",
      security: [bearerAuth],
      responses: {
        "200": {
          description: "Published packages",
          content: { "application/json": { schema: listPublishedPackagesResponseSchema } },
        },
        "401": notAuthenticated,
      },
    }),
  },
  "/packages/{id}": {
    get: op({
      tags: ["Investor Packages"],
      summary: "C2 — Full data-room detail for a published package",
      description:
        "Same shape as B2/B6. 404s on anything that isn't status=published — a draft or archived package's id is genuinely inaccessible here, not just omitted from C1's list, even to a caller who already knows/guesses the id.",
      security: [bearerAuth],
      requestParams: { path: packageIdParamSchema },
      responses: {
        "200": {
          description: "Package + allocations + full data-room content",
          content: { "application/json": { schema: publishedPackageResponseSchema } },
        },
        "401": notAuthenticated,
        "404": errorResponse("Package not found, not published, or archived"),
      },
    }),
  },
};

// ==========================================================
// G. PAYMENTS ADMIN — Slice 3, 6.7 "Airwallex inbound". The webhook itself
// (POST /aw-webhook) is deliberately NOT documented here — same precedent as the dev/funds-
// received route: it's a server-to-server delivery, not part of the public HTTP contract
// investor-web/admin-web consume, and it isn't authenticated the way every other route in this
// document is (HMAC signature verification instead of a bearer token). See CLAUDE.md's
// payments-webhook entry.
// ==========================================================

const paymentsAdminPaths = {
  "/admin/payments/stuck-records": {
    get: op({
      tags: ["Payments Admin"],
      summary: "Payment records that did not finish processing",
      description:
        "role: finance_admin | admin | super_admin. Read-only; repairs nothing. Four checks, each a list. webhookEvents: bank notifications logged but never finished (outcome received) or rolled back (outcome failed, with errorClass/errorMessage), unfinished for more than webhookEventMinimumAgeMinutes. paymentsWithoutReconciliation: payments that arrived with no reconciliation at all, so they are on no screen. appliedWithoutPosting: matched or resolved reconciliations with no funds-received entry in the ledger for their deposit. unmatchedWithoutHold: unmatched reconciliations (exception/mismatched) with no suspense entry holding the money. reversalsBeforeDeposit: bank reversals that arrived before their deposit was recorded (logged as unknown_deposit, never retried) whose deposit now exists and is not reversed - the bank took money back that the ledger still shows as received. Every payments admin is also emailed, once per newly found record kind per 15-minute check, never twice for the same record. Expected to be empty: a delivery's work commits as one transaction, so anything listed is a failing event or a row from before that was true. Every record carries `links` - its payment, reconciliation, refund and investment (id and reference) where one exists - so a screen can link straight to it.",
      security: [bearerAuth],
      responses: {
        "200": { description: "The stuck records, by check, with counts", content: { "application/json": { schema: stuckPaymentRecordsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
  "/admin/payments/reverse-reconciliation": {
    get: op({
      tags: ["Payments Admin"],
      summary: "Where our records disagree with Airwallex's",
      description:
        "role: finance_admin | admin | super_admin. Read only; repairs nothing, and does not call Airwallex - it reads what the daily comparison (02:30 UTC) stored. Inbound: Airwallex's deposits for the last three whole UTC days against our own (deposit_missing_here, deposit_differs, deposit_missing_there). Outbound: transfers we recorded as unsent for an hour, sent for six hours, or completed/failed within the last 30 days, looked up at Airwallex (transfer_differs - including 'the bank says delivered, we say waiting' and a delivered transfer the bank has since failed - transfer_missing_there, transfer_slow after a week in flight). status=open (default) lists what still disagrees; a finding closes on its own once a later run sees agreement. Every payments admin is emailed once per finding. Expected to be empty: in the Airwallex sandbox, transfers are not settled on their own, so an old sandbox refund appears here as transfer_slow until settled with `npm run dev:simulate-transfer`. Every finding carries `links` - the reconciliation, refund and investment (id and reference) it concerns, where one exists; a deposit the bank has and we do not has none.",
      security: [bearerAuth],
      requestParams: { query: listReverseFindingsQuerySchema },
      responses: {
        "200": { description: "Findings, newest first", content: { "application/json": { schema: reverseFindingsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/payments/reconciliations": {
    get: op({
      tags: ["Payments Admin"],
      summary: "List reconciliations, optionally filtered by status",
      description:
        "role: finance_admin | admin | super_admin. status=exception (no candidate investment identified at all) and status=mismatched (a candidate was found by reference but couldn't be auto-applied — wrong status, already funded, amount implausible, or wrong currency) are what the reconciliation dashboard shows for attention; status=matched/resolved are already-settled deposits, kept for the full picture. status=reversed means the bank reversed this deposit before the investment it funded ever activated (already unwound — deposit_received or the suspense hold, whichever applied, has been mirrored back out); status=reversed_after_activation means a deposit was reversed AFTER its investment already activated — deliberately NOT ledger-unwound, needs manual review (every finance_admin/admin/super_admin is also notified by email when this happens). Every row's `pendingApprovalRequestId` is non-null while a manual match has been proposed but not yet confirmed/rejected by a different admin. `needsReview=true` keeps only exception and mismatched deposits (held aside, matched to no investment); the admin dashboard's count links here.",
      security: [bearerAuth],
      requestParams: { query: listReconciliationsQuerySchema },
      responses: {
        "200": { description: "Page of reconciliations", content: { "application/json": { schema: listReconciliationsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/payments/reconciliations/{id}": {
    get: op({
      tags: ["Payments Admin"],
      summary: "Get one reconciliation's full detail, including its payment transaction",
      security: [bearerAuth],
      requestParams: { path: reconciliationIdParamSchema },
      responses: {
        "200": { description: "Full detail", content: { "application/json": { schema: reconciliationResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "422": validationFailed,
      },
    }),
  },
  "/admin/payments/reconciliations/{id}/unmatch": {
    post: op({
      tags: ["Payments Admin"],
      summary: "Propose taking a matched deposit back off its investment (before activation)",
      description:
        "Raises a 'reconciliation:unmatch' approval request (role: finance_admin | admin | super_admin to raise; admin | super_admin, not the requester, to approve — executes at once when the super admin raises) and returns it (201). Allowed only while the matched investment is still funded-but-not-activated; on approval, in one transaction, the payment recorded for the deposit is reversed, any pending activation request is cancelled, the investment's received amount is recomputed from the deposits that stay applied and its status re-evaluated (back to waiting for payment if none do), the money is held in suspense again, and the reconciliation becomes mismatched with unmatchedReason 'unmatched_by_admin' and the note — free to be matched again or refunded. An active (or closed) investment is refused with 409 and a plain message. Body: { note } (required).",
      security: [bearerAuth],
      requestParams: { path: reconciliationIdParamSchema },
      requestBody: { content: { "application/json": { schema: unmatchReconciliationSchema } } },
      responses: {
        "201": { description: "Proposed (or, for the super admin, done)", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("Not matched, the investment has already activated, or an unmatch is already pending"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/payments/reconciliations/{id}/resolve": {
    post: op({
      tags: ["Payments Admin"],
      summary: "Propose a manual match for a mismatched/exception reconciliation — no longer immediate",
      description:
        "Post-task-revision: this no longer applies the match. It raises a 'reconciliation:manual_match' approval request (role: same as this screen — finance_admin | admin | super_admin) and returns it as-created (201) — the deposit does NOT post yet, and this reconciliation's own status/investmentId are unchanged. A DIFFERENT admin (role: admin | super_admin, same as investment activation) must confirm it via the generic POST /admin/approvals/{id}/approve before the exact same matching/funds-received path an automatic match uses runs (release the suspense hold, post deposit_received, raise the activation approval) — see GET /admin/approvals/{id} for that request's status/decisions. Rejecting it (POST /admin/approvals/{id}/reject) leaves the deposit exactly as it was, still held in suspense, free to be proposed again. Refused (409) if already matched/resolved or if a proposal for this reconciliation is already pending, or (400) if the chosen investment isn't currently awaiting funds.",
      security: [bearerAuth],
      requestParams: { path: reconciliationIdParamSchema },
      requestBody: { content: { "application/json": { schema: resolveReconciliationSchema } } },
      responses: {
        "201": { description: "Proposed — a pending approval request awaiting a different admin's confirmation", content: { "application/json": { schema: approvalRequestResponseSchema } } },
        "400": errorResponse("The chosen investment is not currently awaiting funds"),
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("Already matched/resolved, or a manual-match proposal is already pending for this reconciliation"),
        "422": validationFailed,
      },
    }),
  },
};

// ==========================================================
// H. ADMIN INVESTMENTS — read-only admin-facing investment list/detail (see CLAUDE.md's
// admin-investments entry). No POST/PATCH/DELETE exist on this router at all.
// ==========================================================

const investmentsAdminPaths = {
  "/admin/investments": {
    get: op({
      tags: ["Admin Investments"],
      summary: "Item 1 — list every investment, regardless of owner",
      description:
        "role: finance_admin | admin | super_admin. Filterable by status, or `overpaymentToRefund=true` for activated investments whose overpaid excess is still set aside with no refund raised, paginated the same way every other admin list in this API is. Each row carries the investor, the package, the committed principal, the amount actually received (null until funds are recorded), the status, and when it was committed — for the full terms/agreement/allocations, see GET /admin/investments/{id}. `rfid` filters to one investor's investments, exact match, with or without the BX-RFID- prefix. Each investor is shown with their `rfid` (null until their first investment is activated). `waitingOverDays=N` keeps pending_funding investments signed more than N days ago; `bankNotValidated=true` keeps investments whose investor has no payout account the bank has accepted (none linked, or not_validated/refused). The admin dashboard's counts link here with these.",
      security: [bearerAuth],
      requestParams: { query: listInvestmentsAdminQuerySchema },
      responses: {
        "200": { description: "Page of investments", content: { "application/json": { schema: listInvestmentsAdminResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/investments/{id}": {
    get: op({
      tags: ["Admin Investments"],
      summary: "Item 2 — one investment's full detail",
      description:
        "role: finance_admin | admin | super_admin. Everything the list has, plus the terms (payoutFrequency, chosenTenureYears, currency), the accepted disclaimer text, the funding reference (internalRef), the dates once active (startDate/maturityDate/lockInEnd), the category allocation snapshot, and the e-sign agreement's signing record (the most relevant envelope — completed if signing finished, otherwise pending, otherwise null — with each recipient's status/signedDate, and `countersignature`: whether a countersigned copy is on record, when and by whom, for admin | super_admin only, null for finance_admin; reading it is not an audited open). For this investment's ledger postings, call GET /admin/ledger/transactions?sourceType=investment&sourceId={id} separately (see that route's own description for why it's a separate, generic route). Not ownership-scoped (any admin may look up any investment by id) — a genuine 404 when the id simply doesn't exist, not the anti-enumeration 404 the investor-facing GET /investments/{id} uses.",
      security: [bearerAuth],
      requestParams: { path: adminInvestmentIdParamSchema },
      responses: {
        "200": { description: "Full detail", content: { "application/json": { schema: adminInvestmentDetailResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "422": validationFailed,
      },
    }),
  },
  "/admin/investments/{id}/agreement/download": {
    get: op({
      tags: ["Admin Investments"],
      summary: "Open the signed agreement PDF for an investment (for a dispute)",
      description:
        "role: finance_admin | admin | super_admin - the same roles that can already read the agreement's party details on the investment detail; compliance_admin gets 403. Returns a short-lived (about five minutes) pre-signed link to the exact PDF the investor signed, plus the SHA-256 recorded at signing so the downloaded file can be checked against it. The document holds identity numbers and bank details, so every call is written to the audit log (who, when, from where). 404 when signing never finished - there is no signed agreement to open.",
      security: [bearerAuth],
      requestParams: { path: adminInvestmentIdParamSchema },
      responses: {
        "200": { description: "Link to the signed PDF", content: { "application/json": { schema: signedAgreementDownloadResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("No such investment, or it has no signed agreement"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/investments/{id}/documents": {
    get: op({
      tags: ["Admin Investments"],
      summary: "The documents written for one investment",
      description:
        "role: each kind its own - finance_admin | admin | super_admin open every kind (payout advices, the maturity statement, the investment confirmation, withdrawal confirmations, the signing certificate, and the quarterly and annual statements once their batch is published); compliance_admin opens the signing certificate only. The list holds only the kinds the viewer may open, newest first. These are the same files the investor downloads. A withdrawal confirmation whose payment the bank returned is still listed here, with `visibleToInvestor: false` (its investor no longer sees it), as is a quarterly or annual statement a published correction replaced. 404 when there is no such investment.",
      security: [bearerAuth],
      requestParams: { path: adminInvestmentIdParamSchema },
      responses: {
        "200": { description: "The documents", content: { "application/json": { schema: adminInvestmentDocumentsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("No such investment"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/investments/{id}/documents/{documentId}/download": {
    get: op({
      tags: ["Admin Investments"],
      summary: "A short-lived download link for one of an investment's documents",
      description:
        "role: as the list - a kind outside the viewer's roles is 403 (compliance_admin may open only a signing certificate). The link works for about a minute: ask again rather than storing it. `contentHash` is the SHA-256 of the stored file. Every call is written to the audit log (who, which document, from where). 404 when the document is not one of this investment's.",
      security: [bearerAuth],
      requestParams: { path: adminInvestmentDocumentParamSchema },
      responses: {
        "200": { description: "The link", content: { "application/json": { schema: adminInvestmentDocumentDownloadResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": errorResponse("Not one of this investment's documents"),
        "422": validationFailed,
      },
    }),
  },
};


// ==========================================================
// A2b. INVESTORS — payout bank account (6.2). Only the investor changes it, with a code emailed to
// them; admins read it, masked, and never write it. See CLAUDE.md's bank-details entry.
// ==========================================================

const bankAccountPaths = {
  "/investors/me/bank-account": {
    get: op({
      tags: ["Investor Bank Account"],
      summary: "The caller's payout bank account, masked, and whether it is ready for a payout",
      description:
        "`bankAccount` is null until the investor has set one. The account number and IBAN are never returned whole — `bankDetails.accountReference` shows only the last four characters. `readiness.complete` says every required detail is given; `readiness.missing` lists the ones still empty, each with a message written for the investor. Nothing in this response says whether the bank network has accepted the details: that check runs in the background and only admins see its answer. `detailsChangedAt` is when the details last changed (null when it was not recorded). `pendingChange` is a change waiting for its emailed code.",
      security: [bearerAuth],
      responses: { "200": { description: "The account", content: { "application/json": { schema: ownBankAccountResponseSchema } } }, "401": notAuthenticated },
    }),
  },
  "/investors/me/bank-account/requirements": {
    get: op({
      tags: ["Investor Bank Account"],
      summary: "The fields the bank-details form needs for a bank in a chosen country",
      description:
        `The same list for every country, kept by ${BRAND.company} (nothing is asked of Airwallex): render the form from \`fields\` — each has the request-body path to send it in (\`name\`), a label for the investor and whether it is required. Required: the bank's country and name, a SWIFT/BIC, an account number or an IBAN (\`oneOf\`: neither is required on its own, one of the two is) and, for an individual, the account holder's first and last name (a company's holder is its registered name). The holder's address is optional. No field has a format rule: a save is refused only for an empty required field.`,
      security: [bearerAuth],
      requestParams: { query: bankRequirementsQuerySchema },
      responses: {
        "200": { description: "The requirements", content: { "application/json": { schema: bankRequirementsResponseSchema } } },
        "401": notAuthenticated,
        "422": errorResponse("Not a country code"),
      },
    }),
  },
  "/investors/me/bank-account/changes": {
    post: op({
      tags: ["Investor Bank Account"],
      summary: "Submit a payout bank account — first entry applies at once, a change to existing details needs the emailed code",
      description:
        `Send accountHolder, accountAddress and/or bankDetails (each present part replaces the stored one). ${BRAND.Company} checks that every required detail of the whole result is given: bank country, bank name, the holder's first and last name (an individual), an account number or an IBAN, and a SWIFT/BIC; the holder's address is optional. A save with anything required empty is refused with 422 BANK_DETAILS_INVALID — details.fieldErrors holds the request-body path of EACH empty required field -> its messages, so a form can mark every one at once, and details.issues carries the same findings as field, label, kind, message. Nothing is saved. No value is checked for its format; the IBAN and account number are stored trimmed, upper-cased and without spaces. Airwallex checks the details too, in the background, but NEVER blocks the save and nothing it says is in any investor response (admins see the result). Details that do not exist yet (no account, or none with bank details) apply AT ONCE with no code: 200, status \`applied\`, with the saved \`bankAccount\` and \`readiness\`, and the investor is emailed. A CHANGE to existing details sends a 6-digit code and returns 202 \`pending_confirmation\` with the pending change; it applies only on confirm; a new submission replaces an earlier pending change, and the investor can withdraw it with POST /investors/me/bank-account/changes/{changeId}/cancel. 200 with status \`unchanged\` when nothing differs from what is saved: no pending change, no code, no history, no email. At most 5 submissions per investor per hour (429). Refunds and payouts go only to details Airwallex has accepted; otherwise they are held and an admin follows up.`,
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: submitBankAccountChangeSchema } } },
      responses: {
        "200": { description: "status unchanged (nothing differed) or applied (first entry, saved at once with no code)", content: { "application/json": { schema: submitBankChangeResponseSchema } } },
        "202": { description: "status pending_confirmation: a change to existing details; a code was emailed and it applies only when confirmed", content: { "application/json": { schema: submitBankChangeResponseSchema } } },
        "401": notAuthenticated,
        "422": errorResponse("A required detail is empty (BANK_DETAILS_INVALID, details.fieldErrors per field), or a masked value (••••1234) was sent back as the account number, IBAN or clearing code (VALIDATION_ERROR: leave the part out to keep what is saved). Airwallex never causes a 422 and its answer is not in this response"),
        "429": errorResponse("Too many submissions in the last hour"),
      },
    }),
  },
  "/investors/me/bank-account/changes/{changeId}/confirm": {
    post: op({
      tags: ["Investor Bank Account"],
      summary: "Confirm a pending bank-details change with the emailed code",
      description:
        "On the right code the change applies at once: the account is saved, a history row with masked values is written, and the investor is emailed that the details changed. Airwallex is asked afterwards, in the background, and its answer is recorded for admins only; it never stops the change. 400 BANK_CHANGE_CODE_INVALID (details.attemptsLeft) on a wrong code — 5 wrong codes lock the change (429); 400 BANK_CHANGE_EXPIRED after 10 minutes — nothing changed, submit again; 409 when it was already confirmed or replaced. Another investor's change is a 404.",
      security: [bearerAuth],
      requestParams: { path: bankChangeIdParamSchema },
      requestBody: { content: { "application/json": { schema: confirmBankChangeSchema } } },
      responses: {
        "200": { description: "Applied", content: { "application/json": { schema: confirmBankChangeResponseSchema } } },
        "400": errorResponse("Wrong code, or the change expired"),
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("Already confirmed, or replaced by a newer change"),
        "429": errorResponse("Too many wrong codes"),
      },
    }),
  },
  "/investors/me/bank-account/changes/{changeId}/cancel": {
    post: op({
      tags: ["Investor Bank Account"],
      summary: "Cancel a pending bank-details change",
      description:
        "role: investor, and only their own waiting change (anyone else's id is a 404). The change is closed as cancelled, nothing is applied, and signing is no longer held up by it. 409 when the change is not waiting any more (already confirmed, replaced, cancelled or expired).",
      security: [bearerAuth],
      requestParams: { path: bankChangeIdParamSchema },
      responses: {
        "200": { description: "Cancelled", content: { "application/json": { schema: cancelBankChangeResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("Not waiting any more: already confirmed, replaced, cancelled or expired"),
      },
    }),
  },
  "/investors/me/bank-account/changes/{changeId}/resend": {
    post: op({
      tags: ["Investor Bank Account"],
      summary: "Email a new confirmation code for a pending change",
      description: "A new code replaces the old one and the attempt count starts again. At least 60 seconds between codes, and at most 3 resends per change (429 says how long to wait, or to submit again). 400 BANK_CHANGE_EXPIRED once the change has expired.",
      security: [bearerAuth],
      requestParams: { path: bankChangeIdParamSchema },
      responses: {
        "200": { description: "A new code was emailed", content: { "application/json": { schema: resendBankChangeResponseSchema } } },
        "400": errorResponse("The change expired"),
        "401": notAuthenticated,
        "404": notFound,
        "409": errorResponse("Already confirmed, or replaced by a newer change"),
        "429": errorResponse("Too soon, or no resends left"),
      },
    }),
  },
};

const dashboardAdminPaths = {
  "/admin/dashboard": {
    get: op({
      tags: ["Admin Dashboard"],
      summary: "The admin dashboard: what needs doing, then what the platform holds",
      description:
        "role: any admin role; the content is chosen from the caller's roles. Read-only. `workQueue` comes first and holds only items the caller can act on: compliance_admin, admin and super_admin see kyc_awaiting_review; every admin sees approvals_pending_decision (exactly the Approval Center's pending list for them); finance_admin, admin and super_admin see the payments items - deposits_needing_review, funding_shortfalls, awaiting_funds_over_threshold (more than 7 days after signing), payments_declared_not_received, refunds_needing_attention, stuck_records, reverse_reconciliation_open, active_investments_bank_not_validated, payout_batches_awaiting_approval, payout_lines_held, payouts_failed_or_returned and investments_waiting_for_profit_period (plus payout_sending_paused while the super admin has switched payout sending off). Each item's `count` is the `total` of the list its `link` names (a GET with those query parameters), built from the same filter. `aum` is for finance_admin, admin and super_admin (null otherwise) and comes from ledger balances only: capitalLocked = sum of every investor's locked_principal account; capitalDeployed = sum of every category's category_allocation account (the pool; `reconciled` tests the identity capitalDeployed + payoutAdvance = capitalLocked + profitAccrued + profitPayable + profitBuffer + bricketxShare + bricketxFunding, shown term by term in `identity`, true unless something has gone wrong, with the gap in `difference`); byCategory = each category's own category_allocation account (its ledger account id is returned); byPackage = locked_principal postings made by investment transactions, grouped by the investment's package, which with `unattributed` adds up to capitalLocked; moneyInSuspense = the platform's suspense account. Every figure names its source. activeInvestors and activeInvestments count active investments. No per-period returns or payout figures (those are on /admin/profit-periods).",
      security: [bearerAuth],
      responses: {
        "200": { description: "The dashboard", content: { "application/json": { schema: adminDashboardResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
      },
    }),
  },
};

const investorsAdminPaths = {
  "/admin/investors": {
    get: op({
      tags: ["Admin Investors"],
      summary: "The investor directory",
      description:
        "role: finance_admin | admin | super_admin. One row per investor: name, email, RFID, KYC status, premium flag, number of investments, total committed, active (deployed) capital, packages, payout frequencies, bank status and joined date. `search` matches part of a name, an email address or an RFID. Filters: `kycStatus`, `premium`, `bankStatus`. `sort` is capital (the ledger's locked_principal balance) or joined, with `order`. Paginated. Investments counted are those signed and still standing (see each field); active capital is read from the ledger, never summed from investment rows. No account number or IBAN is ever returned. No returns, profit or payout figures.",
      security: [bearerAuth],
      requestParams: { query: listInvestorsAdminQuerySchema },
      responses: {
        "200": { description: "Page of investors", content: { "application/json": { schema: listInvestorsAdminResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/investors/{investorId}": {
    get: op({
      tags: ["Admin Investors"],
      summary: "One investor: profile, KYC, payout account and investments",
      description:
        "role: finance_admin | admin | super_admin. Profile basics, RFID, KYC status (with a link to the compliance case), the payout account's status in the same masked view as GET /admin/investors/{investorId}/bank-account (without the history, which that route has), their totals, and every investment past draft with its status, principal and links to its detail and its ledger entries. 404 when no such investor exists.",
      security: [bearerAuth],
      requestParams: { path: investorIdParamSchema },
      responses: {
        "200": { description: "The investor's summary", content: { "application/json": { schema: investorSummaryResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
      },
    }),
  },
  "/admin/investors/{investorId}/bank-account": {
    get: op({
      tags: ["Admin Investors"],
      summary: "An investor's payout bank account — masked, read-only",
      description:
        "role: any admin role. Read-only on purpose: only the investor changes their details, with a code sent to their own email. The account number and IBAN are masked to their last four characters. Carries the validation status (validated / not_validated / refused), when the details last changed (`detailsChangedAt`, null when it was not recorded), whether the investor has a change waiting for its code (nothing of it is shown), and the history of confirmed changes with masked before/after values.",
      security: [bearerAuth],
      requestParams: { path: investorIdParamSchema },
      responses: {
        "200": { description: "The account and its history", content: { "application/json": { schema: adminBankAccountResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
      },
    }),
  },
};

// ==========================================================
// Refunds - money sent back out through Airwallex (Slice 3, 6.8a). See CLAUDE.md's refunds entry.
// Approving is NOT here: it is the generic POST /admin/approvals/{id}/approve.
// ==========================================================

const refundsAdminPaths = {
  "/admin/refunds/preview": {
    get: op({
      tags: ["Admin Refunds"],
      summary: "What a refund would look like, before raising it",
      description:
        "role: finance_admin | admin | super_admin. For a deposit held aside (sourceType=reconciliation, the reconciliation id), an investment funded but not yet activated (sourceType=investment, the investment id), or the excess an investor paid over an investment that has since been activated (sourceType=overpayment, the investment id; `amount` is only the excess). Returns whether a refund can be raised now (`canRaise`) and, when not, why in words for an admin (`blockedReason`); the amount; who the money is going back to. `destination.mode` says what to send when raising: investor_account - the deposit belongs to a known investor, so it goes to their own payout account on file (shown masked; do NOT send bankAccount), with `missing` listing anything the investor still has to add; admin_supplied - no investor can be identified, so bankAccount must be supplied and its holder name must match `payerName`. An investor's refund reads the address, names and bank details from their own payout account, so no address is sent (beneficiaryAddress is only for an unidentified deposit, and is refused for an investor's money). `destination.investorAccount` carries the account's `validationStatus` and `bankDetailsChange` (when its details last changed).",
      security: [bearerAuth],
      requestParams: { query: previewRefundQuerySchema },
      responses: {
        "200": { description: "Preview", content: { "application/json": { schema: refundPreviewResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "422": validationFailed,
      },
    }),
  },
  "/admin/refunds": {
    post: op({
      tags: ["Admin Refunds"],
      summary: "Raise a refund - nothing is sent until it is approved",
      description:
        `role: finance_admin | admin | super_admin. For a deposit no investor can be identified for, \`bankAccount\` is typed in by the requester: an individual's name as separate \`firstName\` and \`lastName\` (a company's as \`accountHolderName\`), and it is checked BEFORE the refund is raised — ${BRAND.company}'s own rules for the bank's country (422 REFUND_ACCOUNT_INVALID, details.issues) then the bank network (422 REFUND_ACCOUNT_REFUSED, details.errors; 503 REFUND_ACCOUNT_NOT_CHECKED when it cannot be asked). Creates the refund (status pending_approval) and its approval request, and emails every admin and super_admin who could approve it. An admin or super_admin who is NOT the requester approves or rejects it through the generic POST /admin/approvals/{approvalRequestId}/approve or /reject (a finance_admin can never approve one; the requester can never approve their own). Approving does not send in the same instant: the transfer is created in the background within about fifteen seconds, then follows the states on GET /admin/refunds/{id}. sourceType=overpayment returns only the excess that activation set aside, to the investor's own account on file; it never changes the investment, and the investment's admin detail shows its \`overpayment\` state. Refused: 409 when the money is not refundable (already matched, reversed, active, not overpaid, or a refund is already in progress) - \`message\` says which; 422 REFUND_DESTINATION_INCOMPLETE (details.missing) when the investor has not finished adding their payout account; 422 REFUND_DESTINATION_NOT_VALIDATED when Airwallex has not yet accepted their details (they are rechecked every few minutes); 422 REFUND_DESTINATION_REFUSED when Airwallex refused them; 422 REFUND_ADDRESS_NOT_ALLOWED when beneficiaryAddress is sent for an investor's money; 422 REFUND_ACCOUNT_NOT_ALLOWED when bankAccount is sent for an investor's money; 422 REFUND_DESTINATION_REQUIRED when it is missing for an unidentified deposit; 422 REFUND_PAYER_MISMATCH when the supplied account holder's name is not the sender's. The bank fee Airwallex charges is ${BRAND.company}'s cost and is never taken from the amount returned.`,
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: createRefundSchema } } },
      responses: {
        "201": { description: "Raised - pending approval", content: { "application/json": { schema: raiseRefundResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("The money cannot be refunded right now, or a refund for it is already in progress"),
        "422": validationFailed,
        "503": errorResponse("An account typed in for an unidentified deposit could not be checked with the bank network right now (REFUND_ACCOUNT_NOT_CHECKED) — nothing was raised, try again shortly"),
      },
    }),
    get: op({
      tags: ["Admin Refunds"],
      summary: "List refunds, filterable by status, source, investment, deposit or investor RFID",
      description: "role: finance_admin | admin | super_admin. Newest first. `needsAttention=true` keeps failed refunds and returned ones (the bank sent the money back) that have no newer refund in force; the admin dashboard's count links here. `rfid` filters to one investor's refunds (exact match, with or without the BX-RFID- prefix); each row carries `investorRfid`. Every row carries what the screen needs: `status` and a ready-to-show `statusText`, the approval's state, the destination (account masked), the transfer's state and the bank fee once known, `failure` (reason) while it is failed or a send is being retried, and `actions.canRetry` / `actions.canCancel`.",
      security: [bearerAuth],
      requestParams: { query: listRefundsQuerySchema },
      responses: {
        "200": { description: "Page of refunds", content: { "application/json": { schema: listRefundsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
  "/admin/refunds/{id}": {
    get: op({
      tags: ["Admin Refunds"],
      summary: "One refund, with its approval, destination and transfer",
      description:
        "role: finance_admin | admin | super_admin. Status meanings: pending_approval (nothing sent; waiting for an admin or super_admin), rejected (money untouched), queued (approved; being sent, or a send that could not be confirmed is being retried - see `failure`), failed (needs a person - retry or cancel), sent (the bank accepted it; the ledger is written), completed (settled), cancelled (abandoned after failing), returned (the bank reported it delivered and then took it back: the ledger entry is reversed, the investment and deposit are restored as a cancelled refund restores them, `failure.reason` carries the bank's words, and a new refund may be raised). The whole account number is returned only in `destination.fullAccount`, for a refund whose account an admin typed in (an unidentified deposit) and only to someone who can decide its approval request or raised it; everyone else, every list and every investor-account refund get the account masked (`accountReference`, last four). For the ledger entries: GET /admin/ledger/transactions?sourceType=refund&sourceId={id}.",
      security: [bearerAuth],
      requestParams: { path: refundIdParamSchema },
      responses: {
        "200": { description: "Refund", content: { "application/json": { schema: refundResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "422": validationFailed,
      },
    }),
  },
  "/admin/refunds/{id}/retry": {
    post: op({
      tags: ["Admin Refunds"],
      summary: "Retry a failed refund",
      description:
        "role: finance_admin | admin | super_admin. Only for status=failed. Sends the same approved transfer again to the same account; it can never send twice (the transfer carries a fixed request id, and Airwallex refuses a second create with it - the earlier one is looked up first). Returns the refund after the attempt: `sent` if the bank accepted it, `failed` again with a new `failure.reason` if not. To change where it goes, cancel it and raise a new one - a different destination needs a new approval.",
      security: [bearerAuth],
      requestParams: { path: refundIdParamSchema },
      responses: {
        "200": { description: "The refund after the retry", content: { "application/json": { schema: refundResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("Only a failed refund can be retried"),
        "422": validationFailed,
      },
    }),
  },
  "/admin/refunds/{id}/cancel": {
    post: op({
      tags: ["Admin Refunds"],
      summary: "Abandon a failed refund",
      description:
        "role: finance_admin | admin | super_admin. Only for status=failed (nothing was sent). The investment or deposit goes back to how it was before the refund was approved, so the money can be refunded properly with a corrected destination, or matched. A reason is required and audited.",
      security: [bearerAuth],
      requestParams: { path: refundIdParamSchema },
      requestBody: { content: { "application/json": { schema: cancelRefundSchema } } },
      responses: {
        "200": { description: "The cancelled refund", content: { "application/json": { schema: refundResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "404": notFound,
        "409": errorResponse("Only a failed refund can be cancelled"),
        "422": validationFailed,
      },
    }),
  },
};

// ==========================================================
// I. ADMIN LEDGER — item 3, a generic read of a source's ledger transactions/postings. See
// src/ledger/adminSchema.ts's header comment for why this is its own route (sourceType +
// sourceId) rather than nested under /admin/investments — payouts and withdrawals will reuse it
// unchanged once they exist. Read-only: no POST/PATCH/DELETE exist on this router.
// ==========================================================

const ledgerAdminPaths = {
  "/admin/ledger/transactions": {
    get: op({
      tags: ["Admin Ledger"],
      summary: "Item 3 — a source's ledger transactions and their postings",
      description:
        "role: finance_admin | admin | super_admin. Every ledger transaction posted against (sourceType, sourceId) — e.g. sourceType=investment&sourceId=<investment id> — oldest first, each with its full posting set (which account it hit: ownerType/ownerId/accountType/currency, direction, amount). Read-only: this route, and everything behind it, never writes a posting — ledger.service.postTransaction remains the only writer anywhere in this codebase. The same route works unchanged for payouts/withdrawals/commissions/distributions once those exist, since ledger_transactions.sourceType is already polymorphic over all of them.",
      security: [bearerAuth],
      requestParams: { query: listLedgerTransactionsQuerySchema },
      responses: {
        "200": { description: "Every transaction for this source", content: { "application/json": { schema: listLedgerTransactionsResponseSchema } } },
        "401": notAuthenticated,
        "403": forbidden,
        "422": validationFailed,
      },
    }),
  },
};

// ==========================================================
// J. ADMIN RETURNS: profit periods (the returns engine) and the returns history of an investment. ADMIN ONLY:
// nothing here, and nothing derived from it, appears in any investor-facing response.
// ==========================================================

const periodApproval =
  "Publishing is approved through the generic approvals endpoints (maker != checker: another admin or the super admin decides; a super admin's own raise is executed at once). On approval the accrual job writes every investment's distribution and its ledger postings.";

const returnsAdminPaths = {
  "/admin/profit-periods": {
    get: op({
      tags: ["Admin Returns"],
      summary: "List profit periods",
      description: "role: finance_admin | admin | super_admin. Newest window first; filter by package and status. `distributionCount` is how many investments' distributions the period has written.",
      security: [bearerAuth],
      requestParams: { query: listPeriodsQuerySchema },
      responses: { "200": { description: "A page of periods", content: { "application/json": { schema: periodListResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "422": validationFailed },
    }),
    post: op({
      tags: ["Admin Returns"],
      summary: "Draft a profit period for a package",
      description:
        "role: finance_admin | admin | super_admin. The dates (both ends count), the package's ANNUAL profit rate in percent (may be negative, never below -100) and the investor's share. Omit the share for the package's default; any other share needs `splitReason`. Two live periods of one package cannot overlap by a day (409). Creates no postings. Audited.",
      security: [bearerAuth],
      requestBody: { content: { "application/json": { schema: createPeriodSchema } } },
      responses: { "201": { description: "The draft", content: { "application/json": { schema: periodResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The dates overlap another period of this package"), "422": validationFailed },
    }),
  },
  "/admin/profit-periods/next": {
    get: op({
      tags: ["Admin Returns"],
      summary: "The suggested next profit period of a package",
      description:
        "role: finance_admin | admin | super_admin. Read-only; drafts nothing. firstDay = the day after the package's latest published or waiting period, or, with none, the earliest start date of an active or matured investment; lastDay = the latest calendar quarter end before today on or after firstDay; `label` names the quarters (\"Q3 2026\"). Judged by the same date rules as the raise's `blockers`: `ready` is true only when the window has ended, overlaps no live period and some investment earned in it. Otherwise `reason` (code + plain message) says why, and `nextQuarterEnd` says when to look again (period_not_ended, no_active_investment). Other blockers (an earlier period still waiting or being applied, a missing ROI range) show in the draft's preview.",
      security: [bearerAuth],
      requestParams: { query: nextPeriodQuerySchema },
      responses: { "200": { description: "The suggestion", content: { "application/json": { schema: nextPeriodResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
    }),
  },
  "/admin/profit-periods/due": {
    get: op({
      tags: ["Admin Returns"],
      summary: "The packages with a profit period due",
      description:
        "role: finance_admin | admin | super_admin. Read-only. Every published or archived package whose suggested next period (GET /admin/profit-periods/next) is `ready`: a quarter has ended and no draft, waiting or published period covers it. By package name, with the suggested window. `total` is the dashboard's profit_periods_due count. The payments admins are told of a newly due package once, and reminded once seven days later if it is still due.",
      security: [bearerAuth],
      responses: { "200": { description: "The packages", content: { "application/json": { schema: periodsDueResponseSchema } } }, "401": notAuthenticated, "403": forbidden },
    }),
  },
  "/admin/profit-periods/{id}": {
    get: op({
      tags: ["Admin Returns"],
      summary: "One profit period, with a read-only summary of the package's terms",
      description: "role: finance_admin | admin | super_admin. A period whose publishing request was rejected is shown as a draft again. `terms` lets a finance admin, who cannot open the package screens, see what applies.",
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      responses: { "200": { description: "The period", content: { "application/json": { schema: periodDetailResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound },
    }),
    patch: op({
      tags: ["Admin Returns"],
      summary: "Change a draft profit period",
      description: "role: finance_admin | admin | super_admin. Drafts only: a period waiting for approval must be withdrawn first, a published one is reversed. The share's reason is judged against the package's CURRENT default. Audited with what changed.",
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      requestBody: { content: { "application/json": { schema: updatePeriodSchema } } },
      responses: { "200": { description: "The updated draft", content: { "application/json": { schema: periodResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not a draft, or the dates overlap another period"), "422": validationFailed },
    }),
    delete: op({
      tags: ["Admin Returns"],
      summary: "Delete a draft profit period",
      description: "role: finance_admin | admin | super_admin. Drafts only. Audited.",
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      responses: { "204": { description: "Deleted" }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Only a draft can be deleted") },
    }),
  },
  "/admin/profit-periods/{id}/preview": {
    get: op({
      tags: ["Admin Returns"],
      summary: "What the period does to every investment",
      description:
        `role: finance_admin | admin | super_admin. For a draft or a period waiting for approval: calculated now, by the same function the accrual job posts from. Per investment: the days earned (actual/365; the start date counts, the maturity date does not), gross, the investor's actual share, ${BRAND.company}'s share, floor, cap, what is credited, the buffer and advance movements (the advance in its floor and loss parts) and the resulting balances; plus totals including what ${BRAND.company} would advance of its own money. \`unresolved\` lists investments with no ROI range, which block publishing. \`blockers\` (code + plain message) are every reason raising is refused, \`canRaise\` is true when there are none, and \`warnings\` are only what does not stop anything (a gap). For a published or reversed period: the stored distributions (\`source: stored\`).`,
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      responses: { "200": { description: "The preview", content: { "application/json": { schema: periodPreviewResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound },
    }),
  },
  "/admin/profit-periods/{id}/raise": {
    post: op({
      tags: ["Admin Returns"],
      summary: "Raise a draft period for publishing",
      description:
        "role: finance_admin | admin | super_admin. Refused (409 PERIOD_NOT_READY; `error.details.blockers` lists exactly the preview's `blockers`, each a code and a plain message) until the period has ended, every earlier period of the package is published and fully applied, no investment is without an ROI range, and at least one investment was active. The approval's fingerprint covers the whole preview, so a change between raise and approval invalidates it. The period is locked as pending_approval meanwhile; the maker may withdraw the request. " +
        periodApproval,
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      requestBody: { content: { "application/json": { schema: raisePeriodSchema } } },
      responses: { "201": { description: "The period and its approval request", content: { "application/json": { schema: raisePeriodResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not a draft, or not ready (PERIOD_NOT_READY)"), "422": validationFailed },
    }),
  },
  "/admin/profit-periods/{id}/reverse": {
    post: op({
      tags: ["Admin Returns"],
      summary: "Raise the reversal of a published period",
      description:
        "role: finance_admin | admin | super_admin to raise; approved like a publication. Only a published, fully applied period no payout has used, and only the LAST one of its package (last in, first out: a later live period blocks it). Approval mirrors every entry exactly, so the investor's balances, the buffer and the advance are as they were; a corrected period is then entered afresh. A reason is required. 409 PERIOD_NOT_REVERSIBLE explains why not.",
      security: [bearerAuth],
      requestParams: { path: periodIdParamSchema },
      requestBody: { content: { "application/json": { schema: reversePeriodSchema } } },
      responses: { "201": { description: "The period and its approval request", content: { "application/json": { schema: raisePeriodResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not reversible (PERIOD_NOT_REVERSIBLE), or a reversal is already waiting"), "422": validationFailed },
    }),
  },
  "/admin/returns/balances-check": {
    get: op({
      tags: ["Admin Returns"],
      summary: "Do the per-investment balances equal the ledger?",
      description: "role: finance_admin | admin | super_admin. For every investor, whether the current buffer and advance of their investments (from each one's latest live distribution) add up to their profit_buffer and payout_advance ledger accounts. Read-only.",
      security: [bearerAuth],
      responses: { "200": { description: "The check", content: { "application/json": { schema: balancesCheckResponseSchema } } }, "401": notAuthenticated, "403": forbidden },
    }),
  },
  "/admin/investments/{id}/returns": {
    get: op({
      tags: ["Admin Returns"],
      summary: "An investment's returns history, with its buffer and advance",
      description: "role: finance_admin | admin | super_admin. The frozen ROI range, the running buffer and advance, and every period's figures newest first (reversed ones marked). Admin only: an investor never sees any of it.",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      responses: { "200": { description: "The history", content: { "application/json": { schema: investmentReturnsResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound },
    }),
  },
  "/admin/investments/{id}/roi-range": {
    post: op({
      tags: ["Admin Returns"],
      summary: "Supply a missing ROI range on a signed investment",
      description:
        "role: super_admin ONLY. For a signed investment that has no frozen range (it predates the range being frozen at signing and its package had no terms). A written reason is required and audited. An investment that already has a range can never be changed (409, and the database refuses it). Until it is supplied, a period that reaches the investment cannot be raised.",
      security: [bearerAuth],
      requestParams: { path: investmentIdParamSchema },
      requestBody: { content: { "application/json": { schema: setRoiRangeSchema } } },
      responses: { "200": { description: "The investment's range", content: { "application/json": { schema: roiRangeResponseSchema } } }, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Not signed yet, or it already has a range"), "422": validationFailed },
    }),
  },
};

const investorPortfolioPaths = portfolioPaths({ op, bearerAuth, notAuthenticated, validationFailed, errorResponse });
const adminManagementPaths = adminsPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const slice7 = slice7Paths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, tooManyRequests, errorResponse });
const pools = poolsPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const agents = agentsPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const ledgerCorrections = ledgerCorrectionsPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const generalLedger = generalLedgerPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed });
const packageDataRoom = packageDataRoomPaths({ op, bearerAuth, notAuthenticated, forbidden, validationFailed, tooManyRequests, errorResponse });
const categoryProjects = categoryProjectsPaths({ op, bearerAuth, notAuthenticated, forbidden, validationFailed, errorResponse });
const packagePerformance = packagePerformancePaths({ op, bearerAuth, notAuthenticated, forbidden, validationFailed, errorResponse });
const statements = statementsPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const statsOps = statsPaths({ op, bearerAuth, notAuthenticated, forbidden });
const maturityOps = maturityPathsFor({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const payoutsPaths = payoutsAdminPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const deletionOps = deletionPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const esignBuilderOps = esignBuilderPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });
const manualPaymentOps = manualPaymentPaths({ op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse });

const baseDocument = createDocument({
  openapi: "3.1.0",
  info: {
    title: `${BRAND.name} API`,
    version: "1.0.0",
    description:
      "Slice 1 (Identity & Onboarding): auth, KYC/KYB onboarding, document upload, and admin compliance review. Slice 2 (Catalog, in progress): category + package admin CRUD and allocations (content/media/publish and investor-facing read routes are a later pass). Generated from the same zod schemas the routes validate against — see src/openapi/document.ts.",
  },
  servers: [{ url: "/", description: "Same origin as this document" }],
  tags: [
    { name: "Auth" },
    { name: "Investors" },
    { name: "Investments" },
    { name: "Investor Portfolio" },
    { name: "Investor Documents" },
    { name: "KYC" },
    { name: "Documents" },
    { name: "Admin Compliance" },
    { name: "Categories" },
    { name: "SPVs" },
    { name: "Packages" },
    { name: "Investor Packages" },
    { name: "Investor Projects" },
    { name: "E-Sign" },
    { name: "E-Sign Admin" },
    { name: "Approvals" },
    { name: "Payments Admin" },
    { name: "Admin Investments" },
    { name: "Admin Refunds" },
    { name: "Admin Ledger" },
    { name: "Admin Returns" },
    { name: "Admin Payouts" },
    { name: "Admin Management" },
    { name: "Notifications" },
    { name: "Dashboard Overview" },
    { name: "Auth Mobile" },
    { name: "Account Closure" },
    { name: "Support Tickets" },
    { name: "Admin Maturity" },
    { name: "Admin Withdrawals" },
    { name: "Admin Early Exits" },
    { name: "Maturity" },
    { name: "Admin Audit Log" },
    { name: "Admin Pools" },
    { name: "Admin Agents" },
    { name: "Admin Commissions" },
    { name: "Agent Portal" },
    { name: "Admin Statements" },
    { name: "Admin Reports" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Access token from A4/A4b/A5, sent as `Authorization: Bearer <token>`",
      },
    },
  },
  paths: withDeletionPaths(withDeletionPaths({
    ...authPaths,
    ...investorsPaths,
    ...investmentsPaths,
    ...kycPaths,
    ...documentsPaths,
    ...adminPaths,
    ...categoriesPaths,
    ...categoryProjects,
    ...spvsPaths,
    ...packagesPaths,
    ...publicPackagesPaths,
    ...packageDataRoom,
    ...packagePerformance,
    ...esignPaths,
    ...esignAdminPaths,
    ...approvalsPaths,
    ...paymentsAdminPaths,
    ...investmentsAdminPaths,
    ...refundsAdminPaths,
    ...bankAccountPaths,
    ...investorsAdminPaths,
    ...dashboardAdminPaths,
    ...ledgerAdminPaths,
    ...generalLedger,
    ...ledgerCorrections,
    ...returnsAdminPaths,
    ...payoutsPaths,
    ...adminManagementPaths,
    ...investorPortfolioPaths,
    ...slice7,
    ...pools,
    ...agents,
    ...statements,
    ...maturityOps,
    ...statsOps,
    ...manualPaymentOps,
  }, esignBuilderOps), deletionOps),
});

// The requests on which the super admin acting alone must carry a fresh authenticator code (approvals/directAction.ts): the list is
// openapi/stepUpOperations.ts, held to the registered approval actions by tests/openapi/step-up.test.ts. For anyone else the header is ignored.
const stepUpHeader = {
  name: "X-Step-Up-Code",
  in: "header" as const,
  required: false,
  description:
    "Only for the SUPER ADMIN, and only where this request raises or approves an action that moves money (the request is then carried out at once, with no second person), or approves a High-risk KYC case alone (POST /admin/compliance/{kycId}/decision, or approving its kyc:approve_high_risk request; no money moves, but it is held to the same protection), or writes off what an agent owes (which only the super admin can do), or asks to see the whole destination account of a payment to be paid by hand (POST /admin/payments/outbound/{paymentId}/reveal-destination: EVERY role needs the code there, not only the super admin), or creates an ADMIN account with a password (POST /admin/accounts with kind admin; ignored for an investor or agent account), or deletes a record permanently (the DELETE routes of packages, SPVs, categories, draft investments, investors, agents and admins). Send the current 6-digit code from the authenticator app. Missing: 403 with error.code STEP_UP_REQUIRED. Wrong or already used (a code works once per 30-second step): 403 STEP_UP_INVALID. Ask the person for the code, then repeat the whole request with the header. Ignored for every other role. On the approve route, an approval request says whether it needs the code: send it only when the request's `viewerNeedsStepUp` is true (a request that moves no money, such as a statement batch, never does).",
  schema: { type: "string" as const, pattern: "^[0-9]{6}$" },
};

for (const [path, method] of STEP_UP_OPERATIONS) {
  const operation = baseDocument.paths?.[path]?.[method];
  // A listed route that is not in the document is a mistake to fix, never one to skip: the header would silently be missing from the contract.
  if (!operation) throw new Error(`The step-up list names ${method.toUpperCase()} ${path}, which is not in the OpenAPI document.`);
  operation.parameters = [...(operation.parameters ?? []), stepUpHeader];
}

// An investor whose email address is not confirmed is refused with its own code (openapi/emailVerifiedOperations.ts): added to each such
// request's 403, beside what it already says. A new response object each time: the shared ones are used by other operations.
for (const [path, method] of EMAIL_VERIFIED_OPERATIONS) {
  const operation = baseDocument.paths?.[path]?.[method];
  if (!operation?.responses) throw new Error(`The email-verification list names ${method.toUpperCase()} ${path}, which is not in the OpenAPI document.`);
  const existing = (operation.responses["403"] as { description?: string } | undefined)?.description;
  const unverified = "The investor's email address is not verified yet (error.code EMAIL_NOT_VERIFIED).";
  operation.responses["403"] = errorResponse(existing ? `${existing.replace(/.$/, "")}. ${unverified}` : unverified);
}

export const openApiDocument = baseDocument;
