import { z } from "zod";
import { emailAddress, optionalString } from "../lib/zod";
import { countrySchema } from "../lib/bankFields";
import { latinName } from "../lib/latinName";
import { PHONE_NUMBER_PATTERN } from "../lib/phone";

const password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .regex(/[a-z]/, "Password must contain a lowercase letter")
  .regex(/[A-Z]/, "Password must contain an uppercase letter")
  .regex(/[0-9]/, "Password must contain a digit");

const phone = z
  .string()
  .regex(PHONE_NUMBER_PATTERN, "Invalid phone number");

// Also used for a phone number corrected on the agreement (investors/schema.ts), so a number is
// held to the same rule whether it was typed at sign-up or corrected later.
export { phone as phoneNumberSchema };
// Also used for the password the super admin gives an account they create (accounts/schema.ts): one rule, never a copy.
export { password as passwordSchema };

export const registerSchema = z.object({
  fullName: latinName(z.string().min(1).max(200)),
  email: emailAddress,
  phone,
  password,
  // Optional: an ISO 3166-1 alpha-2 code ("GB"). Left out, the account has no country until the KYC form gives one.
  country: optionalString(countrySchema),
  referralCode: optionalString(z.string().min(1)),
});
export type RegisterInput = z.infer<typeof registerSchema>;

// Keyed by the email address the code was sent to, never a user id: nothing an unauthenticated caller sends or
// receives here identifies an account, and register answers the same whether or not the address was already in use.
export const verifyEmailSchema = z.object({
  email: emailAddress,
  otp: z.string().length(6),
});
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;

export const resendOtpSchema = z.object({
  email: emailAddress,
});
export type ResendOtpInput = z.infer<typeof resendOtpSchema>;

export const loginSchema = z.object({
  email: emailAddress,
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginSchema>;

// The code is sent with the single-use token login returned, which is bound to the account that passed the password
// step — not with a user id, which would let anyone who knows an id guess codes for it. The second factor is an
// authenticator code (`totp`) OR, in its place, one of the admin's one-time recovery codes (`recoveryCode`, e.g.
// "7GK2M-9QX4T"): exactly one of the two.
export const mfaVerifySchema = z
  .object({
    mfaToken: z.string().length(64).regex(/^[0-9a-f]+$/, "Not a valid MFA token"),
    totp: z.string().length(6).optional(),
    recoveryCode: z.string().min(8).max(24).optional(),
  })
  .refine((v) => (v.totp === undefined) !== (v.recoveryCode === undefined), { message: "Send either totp or recoveryCode, not both and not neither" });
export type MfaVerifyInput = z.infer<typeof mfaVerifySchema>;

// A4c - starting an enrolment needs the 6-digit code emailed by POST /auth/mfa/enroll/request-code.
export const mfaEnrollStartSchema = z.object({
  emailCode: z.string().length(6),
});
export type MfaEnrollStartInput = z.infer<typeof mfaEnrollStartSchema>;

// A4d — confirms the secret A4c just generated. `userId` is never taken from the body — the
// caller is resolved from the (already authenticated) access token, unlike A4b which is a
// public/pre-token endpoint and has no other way to identify the account mid-login.
export const mfaEnrollConfirmSchema = z.object({
  totp: z.string().length(6),
});
export type MfaEnrollConfirmInput = z.infer<typeof mfaEnrollConfirmSchema>;

// A4e - a current authenticator code is needed to get a new set of recovery codes.
export const recoveryCodesRegenerateSchema = z.object({
  totp: z.string().length(6),
});
export type RecoveryCodesRegenerateInput = z.infer<typeof recoveryCodesRegenerateSchema>;

// Moving an enrolled admin's authenticator to a new phone (auth/mfaMove.ts). The password, plus a code from the old authenticator (`totp`) OR,
// if the old phone is gone, a recovery code with the code emailed by POST /auth/mfa/move/request-code (`recoveryCode` + `emailCode`).
export const mfaMoveStartSchema = z
  .object({
    password: z.string().min(1),
    totp: z.string().length(6).optional(),
    recoveryCode: z.string().min(8).max(24).optional(),
    emailCode: z.string().length(6).optional(),
  })
  .refine((v) => (v.totp === undefined) !== (v.recoveryCode === undefined), { message: "Send either totp or recoveryCode, not both and not neither" })
  .refine((v) => (v.recoveryCode === undefined) === (v.emailCode === undefined), { message: "emailCode goes with recoveryCode, and only with it" });
export type MfaMoveStartInput = z.infer<typeof mfaMoveStartSchema>;

// A code from the NEW authenticator app, scanned from the secret the start returned.
export const mfaMoveConfirmSchema = z.object({
  totp: z.string().length(6),
});
export type MfaMoveConfirmInput = z.infer<typeof mfaMoveConfirmSchema>;

// A8b - the invited admin's first password, with the token from the emailed link.
export const setPasswordSchema = z.object({
  token: z.string().length(64).regex(/^[0-9a-f]+$/, "Not a valid link"),
  password,
});
export type SetPasswordInput = z.infer<typeof setPasswordSchema>;

export const forgotPasswordSchema = z.object({
  email: emailAddress,
});
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

// Redesigned from the original { token, newPassword } link-style flow to match A2's OTP-code
// UX — see CLAUDE.md and the build spec's A7/A8 note for the reasoning.
export const resetPasswordSchema = z.object({
  email: emailAddress,
  otp: z.string().length(6),
  newPassword: password,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

// A9 — logged-in change-password (distinct from A7/A8's logged-out forgot/reset flow).
// `newPassword` reuses the same `password` policy const as registerSchema/resetPasswordSchema
// — don't duplicate the rule here, it'd drift.
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: password,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

const authUserSchema = z.object({
  id: z.string().uuid(),
  role: z.string(),
  email: z.string().email(),
});

// The same body whether the address was new or already had an account (an existing account is told by email instead).
export const registerResponseSchema = z.object({
  email: z.string().email().meta({ description: "The address as stored (trimmed, lower-case) — use it for verify-email and resend-otp." }),
  message: z.string(),
});

export const verifyEmailResponseSchema = z.object({
  verified: z.literal(true),
});

export const resendOtpResponseSchema = z.object({
  message: z.string(),
});

// A4 returns one of two shapes depending on whether the account requires admin MFA
export const loginResponseSchema = z.union([
  z.object({ accessToken: z.string(), user: authUserSchema }),
  z.object({
    user: authUserSchema,
    mfaRequired: z.literal(true),
    mfaToken: z.string().meta({ description: "Single-use, 5 minutes, bound to this sign-in. Send it with the TOTP code to POST /auth/mfa/verify." }),
  }),
  // An admin (any admin role) who has not enrolled two-factor sign-in: the token is restricted to the two
  // enrollment routes (POST /auth/mfa/enroll/start and /confirm) and every other endpoint refuses it;
  // no refresh cookie is set. After /confirm the account signs in again and gets mfaRequired.
  z.object({ accessToken: z.string(), user: authUserSchema, mfaEnrollmentRequired: z.literal(true) }),
]);

export const mfaVerifyResponseSchema = z.object({
  accessToken: z.string(),
  recoveryCodesRemaining: z.number().int().optional().meta({ description: "Present only when a recovery code was used: how many unused ones the admin has left. Warn them when it is low and offer POST /auth/mfa/recovery-codes/regenerate." }),
});

// A4c-0
export const mfaEnrollRequestCodeResponseSchema = z.object({
  expiresInMinutes: z.number().int().meta({ description: "How long the emailed 6-digit code works." }),
});

// A4c
export const mfaEnrollStartResponseSchema = z.object({
  secret: z.string(),
  otpauthUrl: z.string(),
});

// A4d
const recoveryCodesList = z.array(z.string()).length(10).meta({ description: "Ten one-time recovery codes (XXXXX-XXXXX). Shown ONCE - only a hash is kept. The admin must save them now; each works once in place of an authenticator code at POST /auth/mfa/verify." });

export const mfaEnrollConfirmResponseSchema = z.object({
  enabled: z.literal(true),
  recoveryCodes: recoveryCodesList,
});

// A4e
export const recoveryCodesRegenerateResponseSchema = z.object({
  recoveryCodes: recoveryCodesList,
});

// GET /auth/mfa - the admin's own two-factor state, for Account -> Security.
export const mfaStatusResponseSchema = z.object({
  enrolled: z.boolean(),
  recoveryCodesRemaining: z.number().int().meta({ description: "Unused recovery codes; 0 when not enrolled." }),
  move: z
    .object({ expiresAt: z.string().datetime().meta({ description: "When the waiting change lapses unconfirmed." }) })
    .nullable()
    .meta({ description: "An authenticator change started and not yet confirmed, or null." }),
});

export const mfaMoveRequestCodeResponseSchema = mfaEnrollRequestCodeResponseSchema;

export const mfaMoveStartResponseSchema = z.object({
  secret: z.string().meta({ description: "The NEW authenticator's secret, for typing in by hand. Not active until confirmed." }),
  otpauthUrl: z.string().meta({ description: "otpauth:// URI to show as a QR code for the new phone to scan." }),
  expiresAt: z.string().datetime().meta({ description: "Confirm before this, or start again." }),
});

export const mfaMoveConfirmResponseSchema = z.object({
  accessToken: z.string().meta({ description: "A new access token for this session: every earlier one, here and elsewhere, has stopped working. A new refresh cookie is set too." }),
  recoveryCodes: recoveryCodesList,
});

// A8b
export const setPasswordResponseSchema = z.object({
  message: z.string(),
});

export const refreshResponseSchema = z.object({
  accessToken: z.string(),
});

export const forgotPasswordResponseSchema = z.object({
  message: z.string(),
});

export const resetPasswordResponseSchema = z.object({
  message: z.string(),
});

export const changePasswordResponseSchema = z.object({
  message: z.string(),
  accessToken: z
    .string()
    .optional()
    .meta({ description: "Present when the request carried this browser's refresh cookie: a new access token for this session (a new refresh cookie is set too). Every other session, and every earlier access token, has ended." }),
});

// A10 — GET /auth/me
export const meResponseSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  roles: z.array(z.string()),
  fullName: z.string().nullable(),
  investorRfid: z.string().nullable().meta({ description: "The investor's RFID (BX-RFID-xxxxxx), generated once at their first activation and never changed; null until then, and for accounts with no investor profile." }),
});

// --- Mobile sign-in (investor app): the same requests as the web portal's, except the refresh token travels in the JSON body ---

export const mobileLoginSchema = loginSchema;
export const mobileMfaVerifySchema = mfaVerifySchema;
export const mobileRefreshSchema = z.strictObject({
  refreshToken: z.string().min(1).max(512).meta({ description: "The refresh token the app stored in the device keychain from the last sign-in or refresh." }),
});
export type MobileRefreshInput = z.infer<typeof mobileRefreshSchema>;
export const mobileLogoutSchema = mobileRefreshSchema;

const refreshTokenField = z.string().meta({
  description: "Single-use: send it to POST /auth/mobile/refresh for the next pair and store the NEW one (the old one is spent). Keep it in the device keychain/keystore, never in plain storage.",
});

export const mobileLoginResponseSchema = z.union([
  z.object({ accessToken: z.string(), refreshToken: refreshTokenField, user: authUserSchema }),
  z.object({
    user: authUserSchema,
    mfaRequired: z.literal(true),
    mfaToken: z.string().meta({ description: "Single-use, 5 minutes, bound to this sign-in. Send it with the code to POST /auth/mobile/mfa/verify." }),
  }),
]);
export const mobileMfaVerifyResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: refreshTokenField,
  recoveryCodesRemaining: z.number().int().optional(),
});
export const mobileRefreshResponseSchema = z.object({ accessToken: z.string(), refreshToken: refreshTokenField });
