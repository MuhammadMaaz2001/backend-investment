import { createHash } from "node:crypto";
import { prisma } from "../lib/prisma";
import { hashPassword, verifyPassword } from "../lib/password";
import { MFA_ENROLLMENT_SCOPE, accessTokenExpiry, signAccessToken } from "../lib/jwt";
import { generateOpaqueToken } from "../lib/otp";
import { buildOtpAuthUri, checkTotpCode, generateTotpSecret } from "../lib/totp";
import { sendEmailInBackground } from "../lib/backgroundEmail";
import { auditLog, recordSecurityEvent } from "../lib/auditLog";
import { normalizeEmail } from "../lib/email";
import { logger } from "../lib/logger";
import { Prisma } from "../generated/prisma/client";
import { env } from "../config/env";
import { AGENT_ROLES, MFA_ROLES, DEFAULT_REGISTER_ROLE, INVESTOR_ROLES, REFRESH_REUSE_GRACE_SECONDS, SIGN_IN_BLOCKED_STATUSES } from "../config/constants";
import { issueCode, secondsUntilCodeExpires, takeCooldown, takeCooldownOrWait, verifyCode } from "../security/otpStore";
import { clearAccountLock, clearFailures, lockedForSeconds } from "../security/lockout";
import { claimAttempt, createChallenge, endChallenge, useTotpStep } from "../security/mfaChallenge";
import { failedAttempt, lockedOutError, spendTotp } from "../security/accountLock";
import { claimEnrollmentAttempt, closeEnrollment, openEnrollment } from "../security/mfaEnrollment";
import { countUnusedRecoveryCodes, replaceRecoveryCodes, spendRecoveryCode } from "../security/recoveryCodes";
import { familyIsLive, issueRefreshToken, peekRefreshToken, recallRotation, remainingLifeMs, rememberRotation, revokeAllFamilies, revokeFamily, rotateRefreshToken } from "../security/refreshTokens";
import { notifyMfaEvent } from "./mfaNotices";
import { findLinkableAgentId, recordCodeLinkInTx } from "../agents/referralLinks";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RefreshSupersededError,
  TooManyRequestsError,
  UnauthorizedError,
} from "../errors/AppError";
import {
  ChangePasswordInput,
  ForgotPasswordInput,
  LoginInput,
  MfaEnrollConfirmInput,
  MfaEnrollStartInput,
  MfaVerifyInput,
  RecoveryCodesRegenerateInput,
  RegisterInput,
  ResendOtpInput,
  ResetPasswordInput,
  SetPasswordInput,
  VerifyEmailInput,
} from "./schema";
import { BRAND } from "../config/brand";

// Namespaces of the one-time codes (security/otpStore.ts). A verification code belongs to an account; a reset code to the
// mailbox it was asked for, since a reset has no account in hand until the code is confirmed.
const VERIFY_EMAIL = "verify_email";
const PASSWORD_RESET = "password_reset";

// Namespace of the code that opens an MFA enrolment (sent to the admin's mailbox, subject = the user).
const MFA_ENROLL = "mfa_enroll";

async function issueAndSendOtp(userId: string, email: string) {
  // Asking again while a code is live keeps its attempt count (see security/otpStore.ts); once the attempts are used up
  // nothing new is issued until the code would have expired.
  const otp = await issueCode(VERIFY_EMAIL, userId, env.OTP_TTL_MINUTES * 60);
  if (!otp) return;

  // The code is already stored, so resend-otp is a valid recovery path regardless of what happens next - a send failure
  // (bad recipient domain, provider outage, rate limit) must not fail or slow the caller's response. See sendEmailInBackground.
  sendEmailInBackground(
    userId,
    email,
    `Your ${BRAND.name} verification code`,
    `Your verification code is ${otp}. It expires in ${env.OTP_TTL_MINUTES} minutes.`,
    "[auth] verification email failed to send",
  );
}

// Two-factor sign-in is mandatory for every admin role (MFA_ROLES) and for nobody else. An agent signs in with a password only; a secret an
// agent set up before that rule stays stored and is never asked for (login and refresh look at the roles, not at whether a secret exists).
function mustUseMfa(roles: string[]): boolean {
  return roles.some((r) => (MFA_ROLES as readonly string[]).includes(r));
}

export async function getRolesAndPermissions(userId: string) {
  const userRoles = await prisma.userRole.findMany({
    where: { userId },
    include: { role: { include: { rolePermissions: true } } },
  });

  const roles = userRoles.map((ur) => ur.roleKey);
  const permissions = [
    ...new Set(userRoles.flatMap((ur) => ur.role.rolePermissions.map((rp) => rp.permissionCode))),
  ];

  return { roles, permissions };
}

export async function issueTokens(userId: string, roles: string[], permissions: string[], tokenVersion: number, familyId?: string) {
  const accessToken = signAccessToken({ sub: userId, roles, permissions, tv: tokenVersion });
  const refreshToken = await issueRefreshToken(userId, tokenVersion, familyId);
  return { accessToken, refreshToken };
}

const isBlockedStatus = (status: string) => SIGN_IN_BLOCKED_STATUSES.includes(status);
const blockedMessage = (status: string) =>
  status === "suspended" ? "Account suspended" : status === "closed" ? "This account has been closed." : "This account has been deactivated. Contact your administrator.";
const blockedAuditReason = (status: string) => (status === "suspended" ? "suspended" : status === "closed" ? "closed" : "deactivated");

// Who a sign-in is for. "mobile" is the investor app (auth/mobile*): the same checks, limits, lockout and rotation as the web
// portal, but for an investor account only, with the refresh token carried in the JSON body instead of a cookie (the controller's
// concern, not this file's). An admin or agent account is refused there, after its password has been verified, so the refusal never
// confirms a password to someone who does not hold the account.
export type SignInClient = "web" | "mobile";
const MOBILE_ROLE_REFUSAL = "This app is for investor accounts. Please sign in on the web portal instead.";
// An investor role and nothing that reaches another portal: no admin role and, named on its own because agents are not asked for MFA, no agent role.
const isInvestorOnlyAccount = (roles: string[]) =>
  !mustUseMfa(roles) && !roles.some((r) => (AGENT_ROLES as readonly string[]).includes(r)) && roles.some((r) => (INVESTOR_ROLES as readonly string[]).includes(r));

// Cached: the hash of a throwaway password, computed with the same settings as a real one. Checked when the email is
// unknown (and hashed when a registration finds the address taken), so those paths cost the same as the real ones and
// response time does not say which addresses have accounts.
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(generateOpaqueToken(16));
  return dummyHash;
}

export interface NewInvestorAccount {
  email: string;
  passwordHash: string;
  emailVerified: boolean;
  fullName: string;
  phone: string;
  country?: string;
  /** An agent the caller has already checked can take on investors (agents/referralLinks.ts findLinkableAgentId). */
  referredByAgentId?: string;
}

/**
 * The investor's user, investor profile, role and (with an agent) the referral-code link, inside the caller's transaction: what registration
 * writes, and what the super admin's account creation writes (accounts/service.ts). The caller has checked the email is free.
 */
export async function createInvestorAccountInTx(tx: Prisma.TransactionClient, input: NewInvestorAccount, now: Date) {
  const user = await tx.user.create({
    data: {
      email: input.email,
      password: input.passwordHash,
      status: "pending_kyc",
      emailVerified: input.emailVerified,
      createdAt: now,
      updatedAt: now,
    },
  });

  const profile = await tx.investorProfile.create({
    data: {
      userId: user.id,
      fullName: input.fullName,
      phone: input.phone,
      // The ISO code the person gave at sign-up, if any (the sign-up form need not ask); the column is NOT NULL, so "" means none yet.
      country: input.country ?? "",
      nationality: "",
      referredByAgentId: input.referredByAgentId,
      createdAt: now,
      updatedAt: now,
    },
  });

  await tx.userRole.create({
    data: { userId: user.id, roleKey: DEFAULT_REGISTER_ROLE },
  });

  if (input.referredByAgentId) await recordCodeLinkInTx(tx, { investorId: profile.id, agentId: input.referredByAgentId, now });

  return { user, profile };
}

// A1 - answers the same whether or not the address already has an account, so it cannot be used to find out who is
// registered. A new address gets its account and a verification code; an existing one gets an email saying so (or, if
// that account never finished verifying, a fresh code).
export async function register(input: RegisterInput, ip?: string) {
  const email = normalizeEmail(input.email);
  // Hashed before anything else, taken or not, so both paths take the same time.
  const passwordHash = await hashPassword(input.password);

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    await recordSecurityEvent({ actor: null, action: "registration_existing_account", entity: "user", entityId: existing.id, ip });
    await handleRegistrationOfExisting(existing);
    return { email };
  }

  // A code links the new investor only to an agent who can take on investors: an active account that is not lapsed. Any other code
  // is ignored, and says nothing, so a code cannot be used to find out who is an agent or what state they are in.
  const referredByAgentId = input.referralCode ? await findLinkableAgentId(input.referralCode) : undefined;

  const now = new Date();

  let user;
  try {
    user = await prisma.$transaction(async (tx) => {
      const { user } = await createInvestorAccountInTx(tx, { email, passwordHash, emailVerified: false, fullName: input.fullName, phone: input.phone, country: input.country, referredByAgentId }, now);
      return user;
    });
  } catch (err) {
    // Two registrations of one address at the same moment: the loser is treated as registering an existing account.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await prisma.user.findUnique({ where: { email } });
      if (winner) await handleRegistrationOfExisting(winner);
      return { email };
    }
    throw err;
  }

  await recordSecurityEvent({ actor: user.id, action: "user_registered", entity: "user", entityId: user.id, details: { referred: Boolean(referredByAgentId) }, ip });
  await issueAndSendOtp(user.id, user.email);

  return { email };
}

async function handleRegistrationOfExisting(existing: { id: string; email: string; emailVerified: boolean; status: string }) {
  // A closed account is not "an account you already have": nothing is sent (the answer to the caller is the same as ever).
  if (existing.status === "closed") return;
  if (!existing.emailVerified) {
    // Never finished verifying: this is "I lost the code". Same gap as asking for a resend.
    if (await takeCooldown(`resend_otp:${existing.email}`, env.OTP_RESEND_COOLDOWN_SECONDS)) await issueAndSendOtp(existing.id, existing.email);
    return;
  }
  sendEmailInBackground(
    existing.id,
    existing.email,
    `You already have an account on ${BRAND.name}`,
    `Someone (hopefully you) tried to create an account on ${BRAND.name} with this email address, but you already have one. Nothing has changed. You can sign in at ${env.PORTAL_URL}, or choose "Forgot password" there if you cannot remember your password. If this was not you, you can ignore this email.`,
    "[auth] account-exists email failed to send",
  );
}

// A2
export async function verifyEmail(input: VerifyEmailInput, ip?: string) {
  const failed = () => new BadRequestError("Invalid or expired code");
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(input.email) }, select: { id: true } });
  if (!user) throw failed();

  const result = await verifyCode(VERIFY_EMAIL, user.id, input.otp);
  if (result === "exhausted") {
    throw new TooManyRequestsError("Too many attempts. Please wait a while before trying again.", await secondsUntilCodeExpires(VERIFY_EMAIL, user.id));
  }
  if (result !== "ok") throw failed();

  await prisma.user.update({
    where: { id: user.id },
    data: { emailVerified: true, updatedAt: new Date() },
  });
  await recordSecurityEvent({ actor: user.id, action: "email_verified", entity: "user", entityId: user.id, ip });
}

// A3 - the same answer for any address, so it cannot be used to find out who is registered. The gap between two
// requests is counted per address whether or not it has an account.
export async function resendOtp(input: ResendOtpInput) {
  const email = normalizeEmail(input.email);
  const wait = await takeCooldownOrWait(`resend_otp:${email}`, env.OTP_RESEND_COOLDOWN_SECONDS);
  if (wait > 0) throw new TooManyRequestsError("Please wait before requesting another code", wait);
  const user = await prisma.user.findUnique({ where: { email } });
  if (user && !user.emailVerified) await issueAndSendOtp(user.id, user.email);
}

// A4
export async function login(input: LoginInput, ip?: string, client: SignInClient = "web") {
  const email = normalizeEmail(input.email);
  const user = await prisma.user.findUnique({ where: { email } });

  // A locked account is refused before the password is looked at, so a correct one is not confirmed.
  if (user) {
    const locked = await lockedForSeconds(user.id);
    if (locked > 0) {
      await recordSecurityEvent({ actor: user.id, action: "login_refused_locked", entity: "user", entityId: user.id, details: { lockedForSeconds: locked }, ip });
      throw lockedOutError(locked);
    }
  }

  // An unknown address still pays for one password check, against a throwaway hash.
  const valid = await verifyPassword(user ? user.password : await getDummyHash(), input.password);
  // An invited admin who has not set a password has no password to match: the link they were emailed is their only way in.
  if (!user || user.passwordPending || !valid) {
    // Written for an unknown address too (no user id), so a known and an unknown address take the same steps.
    await recordSecurityEvent({ actor: null, action: "login_failed", entity: "user", entityId: user?.id, details: { reason: !user ? "unknown_account" : user.passwordPending ? "password_not_set" : "wrong_password" }, ip });
    if (user) {
      const outcome = await failedAttempt(user, { ip });
      if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
    }
    throw new UnauthorizedError("Invalid email or password");
  }

  if (isBlockedStatus(user.status)) {
    await recordSecurityEvent({ actor: user.id, action: "login_refused", entity: "user", entityId: user.id, details: { reason: blockedAuditReason(user.status) }, ip });
    throw new ForbiddenError(blockedMessage(user.status));
  }

  const { roles, permissions } = await getRolesAndPermissions(user.id);
  const primaryRole = roles[0] ?? DEFAULT_REGISTER_ROLE;
  if (client === "mobile" && !isInvestorOnlyAccount(roles)) {
    await recordSecurityEvent({ actor: user.id, action: "login_refused", entity: "user", entityId: user.id, details: { reason: "not_an_investor_account", client }, ip });
    throw new ForbiddenError(MOBILE_ROLE_REFUSAL);
  }

  // Two-factor sign-in is mandatory for every admin role. An admin who has enrolled is asked for a
  // code; one who has not gets no working session — only a restricted token that reaches the
  // enrollment routes and nothing else, and no refresh token. They enroll, then sign in again and
  // are asked for a code like any enrolled admin. Investors and agents are never asked.
  const isAdmin = mustUseMfa(roles);
  const enrolled = !!user.twoFactorEnabled && !!user.twoFactorSecret;
  const requiresMfa = isAdmin && enrolled;
  const mustEnrollFirst = isAdmin && !enrolled;
  if (mustEnrollFirst) {
    await recordSecurityEvent({ actor: user.id, action: "login_mfa_enrollment_required", entity: "user", entityId: user.id, ip });
    return {
      mfaRequired: false as const,
      mfaEnrollmentRequired: true as const,
      user: { id: user.id, role: primaryRole, email: user.email },
      accessToken: signAccessToken({ sub: user.id, roles, permissions: [], tv: user.tokenVersion, scope: MFA_ENROLLMENT_SCOPE }),
    };
  }

  if (requiresMfa) {
    // The password was right but the sign-in is not complete: failures so far stay counted, and the token below is the
    // only way to the second step.
    const mfaToken = await createChallenge(user.id);
    return {
      mfaRequired: true as const,
      mfaEnrollmentRequired: false as const,
      mfaToken,
      user: { id: user.id, role: primaryRole, email: user.email },
    };
  }

  await clearFailures(user.id);
  await markSignedIn(user.id);
  const tokens = await issueTokens(user.id, roles, permissions, user.tokenVersion);
  await recordSecurityEvent({ actor: user.id, action: "login_succeeded", entity: "user", entityId: user.id, details: { method: "password", ...(client === "mobile" ? { client } : {}) }, ip });
  return {
    mfaRequired: false as const,
    mfaEnrollmentRequired: false as const,
    user: { id: user.id, role: primaryRole, email: user.email },
    ...tokens,
  };
}

async function markSignedIn(userId: string) {
  await prisma.user.update({ where: { id: userId }, data: { lastSignInAt: new Date() } });
}

// A4b - the second step. The token was returned by the password step; the attempt is counted before the code is looked
// at, atomically, so parallel guesses cannot exceed MFA_MAX_ATTEMPTS. Wrong codes also count toward the account lockout.
// The second factor is an authenticator code or, instead, one of the admin's one-time recovery codes.
export async function mfaVerify(input: MfaVerifyInput, ip?: string, client: SignInClient = "web") {
  const claim = await claimAttempt(input.mfaToken);
  if (claim.status === "missing") throw new UnauthorizedError("This sign-in has expired. Please sign in again.");
  // The challenge is gone, but signing in again is possible straight away: the shortest retry time there is.
  if (claim.status === "exhausted") throw new TooManyRequestsError("Too many incorrect codes. Please sign in again.", 1);
  const { userId, attempt } = claim;

  const locked = await lockedForSeconds(userId);
  if (locked > 0) {
    await recordSecurityEvent({ actor: userId, action: "mfa_refused_locked", entity: "user", entityId: userId, details: { lockedForSeconds: locked }, ip });
    await endChallenge(input.mfaToken);
    throw lockedOutError(locked);
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.twoFactorSecret) {
    await endChallenge(input.mfaToken);
    throw new BadRequestError("MFA is not configured for this account");
  }
  if (isBlockedStatus(user.status)) {
    await endChallenge(input.mfaToken);
    throw new ForbiddenError(blockedMessage(user.status));
  }
  if (client === "mobile" && !isInvestorOnlyAccount((await getRolesAndPermissions(user.id)).roles)) {
    await endChallenge(input.mfaToken);
    await recordSecurityEvent({ actor: user.id, action: "login_refused", entity: "user", entityId: user.id, details: { reason: "not_an_investor_account", client, step: "mfa" }, ip });
    throw new ForbiddenError(MOBILE_ROLE_REFUSAL);
  }

  let usedRecoveryCode = false;
  let failureMessage = "Invalid MFA code";
  let fresh = false;
  if (input.recoveryCode !== undefined) {
    fresh = await prisma.$transaction((tx) => spendRecoveryCode(tx, user.id, input.recoveryCode as string));
    usedRecoveryCode = fresh;
    if (!fresh) failureMessage = "Invalid recovery code";
  } else {
    // Valid AND not used before: a code works once per time step, however long the drift window would keep it acceptable.
    const check = checkTotpCode(input.totp as string, user.twoFactorSecret);
    fresh = check.valid && (await useTotpStep(user.id, check.step));
    if (!fresh && check.valid) failureMessage = "That code has already been used. Wait for the next one.";
  }
  if (!fresh) {
    await recordSecurityEvent({ actor: user.id, action: "mfa_failed", entity: "user", entityId: user.id, details: { factor: input.recoveryCode !== undefined ? "recovery_code" : "totp", attempt }, ip });
    const outcome = await failedAttempt(user, { ip });
    // The last allowed attempt, or the one that locked the account: this sign-in is over.
    if (outcome.newlyLocked || attempt >= env.MFA_MAX_ATTEMPTS) await endChallenge(input.mfaToken);
    if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
    throw new UnauthorizedError(failureMessage);
  }

  await endChallenge(input.mfaToken);
  await clearFailures(user.id);

  let recoveryCodesRemaining: number | undefined;
  if (usedRecoveryCode) {
    recoveryCodesRemaining = await countUnusedRecoveryCodes(prisma, user.id);
    await auditLog(prisma, { actor: user.id, action: "mfa_recovery_code_used", entity: "user", entityId: user.id, details: { remaining: recoveryCodesRemaining }, ip });
    await notifyMfaEvent(user, "recovery_used", { remaining: recoveryCodesRemaining });
  }

  await markSignedIn(user.id);
  const { roles, permissions } = await getRolesAndPermissions(user.id);
  const tokens = await issueTokens(user.id, roles, permissions, user.tokenVersion);
  await recordSecurityEvent({ actor: user.id, action: "login_succeeded", entity: "user", entityId: user.id, details: { method: usedRecoveryCode ? "password+recovery_code" : "password+totp", ...(client === "mobile" ? { client } : {}) }, ip });
  return { ...tokens, recoveryCodesRemaining };
}

// A4c-0 - the emailed code that opens an enrolment. An admin holding only the password-only (enrolment) token cannot start one
// without it, so a stolen password alone cannot attach an attacker's authenticator to the account. Same gap between requests as
// every other emailed code; attempts are counted atomically (security/otpStore.ts).
export async function mfaEnrollRequestCode(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  if (user.twoFactorEnabled) throw new ConflictError("MFA is already enabled for this account");

  const wait = await takeCooldownOrWait(`mfa_enroll_code:${user.id}`, env.OTP_RESEND_COOLDOWN_SECONDS);
  if (wait > 0) throw new TooManyRequestsError("Please wait before requesting another code", wait);

  const code = await issueCode(MFA_ENROLL, user.id, env.OTP_TTL_MINUTES * 60);
  if (!code) {
    throw new TooManyRequestsError("Too many incorrect codes. Please wait a while before asking for another.", await secondsUntilCodeExpires(MFA_ENROLL, user.id));
  }
  sendEmailInBackground(
    user.id,
    user.email,
    `Your ${BRAND.name} two-factor setup code`,
    `Your code for setting up two-factor sign-in is ${code}. It expires in ${env.OTP_TTL_MINUTES} minutes. If you did not just try to sign in to ${BRAND.name}, do not use it and tell ${env.SUPPORT_EMAIL}.`,
    "[auth] mfa enrolment code email failed to send",
  );
  return { expiresInMinutes: env.OTP_TTL_MINUTES };
}

// A4c — start (or restart) admin MFA enrollment, with the code just emailed. Generates a fresh secret and stores it
// UNCONFIRMED (twoFactorEnabled is left false — login()'s requiresMfa check and this same module's mfaVerify() both key off
// twoFactorEnabled, so a pending secret is never treated as active). Opens the window in which the confirming code may be
// tried (security/mfaEnrollment.ts). Each start needs a fresh emailed code. Refuses once MFA is already enabled — an
// admin's MFA is only ever cleared by the super admin (admins/service.ts).
export async function mfaEnrollStart(userId: string, input: MfaEnrollStartInput) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  if (user.twoFactorEnabled) throw new ConflictError("MFA is already enabled for this account");

  const result = await verifyCode(MFA_ENROLL, user.id, input.emailCode);
  if (result === "exhausted") {
    throw new TooManyRequestsError("Too many attempts. Please wait a while before trying again.", await secondsUntilCodeExpires(MFA_ENROLL, user.id));
  }
  if (result !== "ok") throw new BadRequestError("Invalid or expired code");

  const secret = generateTotpSecret();
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorSecret: secret, updatedAt: new Date() },
  });
  await openEnrollment(user.id);

  return { secret, otpauthUrl: buildOtpAuthUri(user.email, secret) };
}

// A4d — confirm enrollment with one code from the freshly-scanned authenticator app. Only
// this call flips twoFactorEnabled to true — until it succeeds, the secret written by A4c
// stays inert (login() never gates on it, since requiresMfa also checks twoFactorEnabled).
// Five attempts per enrolment, counted before the comparison; then the pending secret is discarded and the admin starts over.
// The code is spent like any other (once per time step): signing in straight afterwards needs the next one. Success returns the
// admin's ten recovery codes - the only time they are shown.
export async function mfaEnrollConfirm(userId: string, input: MfaEnrollConfirmInput, ip: string | undefined) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  if (user.twoFactorEnabled) throw new ConflictError("MFA is already enabled for this account");
  if (!user.twoFactorSecret) throw new BadRequestError("Start MFA enrollment first");

  const claim = await claimEnrollmentAttempt(user.id);
  if (claim.status === "none") throw new BadRequestError("Start MFA enrollment first");
  if (claim.status === "exhausted") {
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: null, updatedAt: new Date() } });
    throw new TooManyRequestsError("Too many incorrect codes. Request a new setup code and start again.", 1);
  }

  const outcome = await spendTotp({ id: user.id, email: user.email, twoFactorSecret: user.twoFactorSecret }, input.totp);
  if (outcome === "invalid") throw new UnauthorizedError("Invalid MFA code");
  if (outcome === "used") throw new UnauthorizedError("That code has already been used. Wait for the next one.");

  const now = new Date();
  const recoveryCodes = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { twoFactorEnabled: true, updatedAt: now },
    });
    const codes = await replaceRecoveryCodes(tx, userId, now);

    await auditLog(tx, {
      actor: userId,
      action: "mfa_enrolled",
      entity: "user",
      entityId: userId,
      ip,
    });
    return codes;
  });
  await closeEnrollment(user.id);
  await notifyMfaEvent(user, "enrolled");

  return { enabled: true as const, recoveryCodes };
}

// A4e - a new set of recovery codes (the old ones, used or not, stop working). Needs a current authenticator code.
export async function regenerateRecoveryCodes(userId: string, input: RecoveryCodesRegenerateInput, ip: string | undefined) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");
  if (!user.twoFactorEnabled || !user.twoFactorSecret) throw new ConflictError("Set up two-factor sign-in first");

  const outcome = await spendTotp({ id: user.id, email: user.email, twoFactorSecret: user.twoFactorSecret }, input.totp);
  if (outcome === "invalid") throw new UnauthorizedError("Invalid MFA code");
  if (outcome === "used") throw new UnauthorizedError("That code has already been used. Wait for the next one.");

  const recoveryCodes = await prisma.$transaction(async (tx) => {
    const codes = await replaceRecoveryCodes(tx, userId, new Date());
    await auditLog(tx, { actor: userId, action: "mfa_recovery_codes_regenerated", entity: "user", entityId: userId, ip });
    return codes;
  });
  return { recoveryCodes };
}

// What a session must still satisfy to be refreshed - or handed out again inside the grace window: the account is allowed in, its token_version
// has not moved on (roles changed, sessions ended), a mobile session belongs to an investor, an admin still has two-factor sign-in.
async function assertSessionStillAllowed(record: { userId: string; familyId: string; tokenVersion: number }, client: SignInClient) {
  const { userId, familyId, tokenVersion } = record;
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || isBlockedStatus(user.status) || user.tokenVersion !== tokenVersion) {
    await revokeFamily(userId, familyId);
    throw new UnauthorizedError("Your session has ended. Please sign in again.");
  }

  const { roles, permissions } = await getRolesAndPermissions(userId);
  // A session the investor app holds must belong to an investor account: an admin's token presented here ends that session.
  if (client === "mobile" && !isInvestorOnlyAccount(roles)) {
    await revokeFamily(userId, familyId);
    throw new ForbiddenError(MOBILE_ROLE_REFUSAL);
  }
  // An admin whose two-factor sign-in was reset (or who never had it) gets no new session from an
  // old refresh token: they sign in again and enroll.
  if (mustUseMfa(roles) && (!user.twoFactorEnabled || !user.twoFactorSecret)) {
    await revokeAllFamilies(userId);
    throw new UnauthorizedError("Sign in again to set up two-factor sign-in");
  }
  return { user, roles, permissions };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// How long a request that presents a just-spent token waits for the request that spent it to finish writing down what it issued.
const GRACE_RECORD_WAIT_MS = 3000;
const GRACE_RECORD_POLL_MS = 50;

/**
 * A spent token inside the grace window: the browser is presenting the cookie it was rotated away from (two quick reloads, two tabs, a response that
 * never arrived). It is given the SAME session the rotation produced - the same new refresh token, an access token with the same expiry - so nothing is
 * extended and no second live token exists. Everything a refresh checks is checked again, and the session must still be the family's live one:
 * if the family was revoked it is a plain 401, if it has already moved on to a newer token the caller is told to use the cookie it holds.
 */
async function replayInsideGrace(oldToken: string, record: { userId: string; familyId: string; tokenVersion: number }, client: SignInClient) {
  // The request that spent the token may still be issuing the new one: wait for it, unless its session ends meanwhile.
  let grace = await recallRotation(oldToken);
  for (let waited = 0; !grace && waited < GRACE_RECORD_WAIT_MS; waited += GRACE_RECORD_POLL_MS) {
    if (!(await familyIsLive(record.familyId))) break;
    await sleep(GRACE_RECORD_POLL_MS);
    grace = await recallRotation(oldToken);
  }
  if (!(await familyIsLive(record.familyId))) throw new UnauthorizedError("Refresh token revoked or expired");
  // Nothing was recorded (an older rotation, or the issuing request failed), or the session has since rotated again: use the newest cookie.
  if (!grace) throw new RefreshSupersededError();
  const current = await peekRefreshToken(grace.next);
  if (!current || current.familyId !== record.familyId) throw new RefreshSupersededError();

  const { user, roles, permissions } = await assertSessionStillAllowed(current, client);
  const lifeMs = await remainingLifeMs(grace.next);
  if (lifeMs === null) throw new RefreshSupersededError();
  logger.info({ userId: record.userId, familyId: record.familyId }, "[auth] a just-spent refresh token was presented again; the session it was rotated into was given back");
  return {
    accessToken: signAccessToken({ sub: user.id, roles, permissions, tv: user.tokenVersion }, { expiresAt: grace.accessExp }),
    refreshToken: grace.next,
    refreshLifeMs: lifeMs,
  };
}

// A5 - one refresh token buys one new pair, once. The token is spent atomically. A SPENT one coming back inside the grace window
// gets the same new session again (replayInsideGrace); after the window it means someone holds a copy of the session, so the
// whole family is ended and the event logged. A session also ends when the account is no longer allowed in, or its token_version
// moved on (roles changed, sessions ended): refresh never outlives a revocation.
//
// `refreshLifeMs` is how long the returned refresh token has left when it is not a fresh full one (the replay), for the cookie's life.
export async function refresh(oldToken: string, client: SignInClient = "web"): Promise<{ accessToken: string; refreshToken: string; refreshLifeMs?: number }> {
  const rotated = await rotateRefreshToken(oldToken);
  if (rotated.status === "unknown") throw new UnauthorizedError("Refresh token revoked or expired");
  const { userId, familyId } = rotated.record;

  if (rotated.status === "reused") {
    if (rotated.spentMsAgo <= REFRESH_REUSE_GRACE_SECONDS * 1000) return replayInsideGrace(oldToken, rotated.record, client);
    await revokeFamily(userId, familyId);
    logger.warn({ userId, familyId }, "[auth] a used refresh token was presented again; its session family was revoked");
    await auditLog(prisma, { actor: userId, action: "refresh_token_reuse_detected", entity: "user", entityId: userId, details: { familyId } });
    throw new UnauthorizedError("Refresh token revoked or expired");
  }

  const { user, roles, permissions } = await assertSessionStillAllowed(rotated.record, client);
  const tokens = await issueTokens(userId, roles, permissions, user.tokenVersion, familyId);
  try {
    // What a presenter of the spent token gets for the next REFRESH_REUSE_GRACE_SECONDS. A failure to write it only costs that presenter a retry.
    await rememberRotation(oldToken, { next: tokens.refreshToken, accessExp: accessTokenExpiry(tokens.accessToken) }, REFRESH_REUSE_GRACE_SECONDS);
  } catch (err) {
    logger.error({ userId, err: err instanceof Error ? err.name : "unknown" }, "[auth] could not record a refresh rotation for the grace window");
  }
  return tokens;
}

// A6 - works from the refresh cookie alone (no access token needed: one that has expired must not stop a person ending
// their own session). An unknown or missing token is simply nothing to revoke.
export async function logout(token: string | undefined, ip?: string) {
  if (!token) return;
  const record = await peekRefreshToken(token);
  if (record) {
    await revokeFamily(record.userId, record.familyId);
    await recordSecurityEvent({ actor: record.userId, action: "logout", entity: "user", entityId: record.userId, ip });
  }
}

// A7 — OTP-code style, matching A2's email-verification UX (was a link/opaque-token flow;
// see CLAUDE.md and the build spec's A7/A8 note for the reasoning). Keyed by email, not
// userId, since there's no userId in scope for an anonymous "I forgot my password" request.
//
// Every address gets the same answers: the 60-second gap is counted per address whether or not it has an account, and the
// 200 is the same either way. A request made while the current code is live replaces the code but KEEPS its attempt count
// (security/otpStore.ts); once the attempts are used up no new code goes out until the old one would have expired.
// A deactivated account, and an invited admin who has not set a password yet, get the same 200 and nothing is sent.
export async function forgotPassword(input: ForgotPasswordInput, ip?: string) {
  const email = normalizeEmail(input.email);
  const wait = await takeCooldownOrWait(`forgot_password:${email}`, 60);
  if (wait > 0) throw new TooManyRequestsError("Please wait a minute before asking for another code.", wait);

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return; // don't reveal whether the email is registered
  if (user.passwordPending || isBlockedStatus(user.status)) return;

  const code = await issueCode(PASSWORD_RESET, email, env.PASSWORD_RESET_TTL_MINUTES * 60);
  if (!code) return;
  // Not awaited either: an address with an account must not answer more slowly than one without.
  void recordSecurityEvent({ actor: null, action: "password_reset_requested", entity: "user", entityId: user.id, ip });

  // Not awaited, for the same reason a failure must not throw: the generic 200 is the ONLY response for this endpoint
  // whatever the address, and an address that has an account must not take longer to answer (the mail round trip) than one
  // that has not, nor 500 when the mailer is down. Logged by user id, never the address or the code.
  sendEmailInBackground(
    user.id,
    user.email,
    `Your ${BRAND.name} password reset code`,
    `Your ${BRAND.name} password reset code is: ${code}. It expires in ${env.PASSWORD_RESET_TTL_MINUTES} minutes.`,
    "[auth] password reset email failed to send",
  );
}

// A8 — every failure path (no such flow, wrong code, too many attempts, expired) returns the
// exact same generic error so the response can never be used to distinguish "no account" from
// "wrong code" — a distinct "too many attempts" message, for instance, would itself confirm a
// reset was in flight for that email. The attempt limit is exact (security/otpStore.ts): five comparisons per code,
// however many requests arrive at once.
export async function resetPassword(input: ResetPasswordInput, ip?: string) {
  const email = normalizeEmail(input.email);
  const invalidOrExpired = () => new BadRequestError("Invalid or expired code");

  if ((await verifyCode(PASSWORD_RESET, email, input.otp)) !== "ok") throw invalidOrExpired();

  // Re-resolve the user rather than trusting anything cached — the account could in theory
  // have been deleted in the window between requesting and using the code, and this keeps
  // the same generic error on that edge case instead of a raw Prisma "not found" surfacing
  // as a 500. A deactivated account (or one with no password yet) cannot reset one.
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.passwordPending || isBlockedStatus(user.status)) throw invalidOrExpired();

  const passwordHash = await hashPassword(input.newPassword);
  // Ending the sessions: the token_version moves on (access tokens stop working on the routes that check it) and every
  // refresh token goes.
  await prisma.user.update({
    where: { id: user.id },
    data: { password: passwordHash, tokenVersion: { increment: 1 }, updatedAt: new Date() },
  });

  // Unlike change-password (A9), a forgot/reset always revokes EVERY session, including
  // whichever one the requester used to get here — this is the "someone else may have my
  // password" recovery path, so every existing session is untrusted by definition.
  await revokeAllFamilies(user.id);
  // Proving control of the mailbox is the way back in from a lockout, so it also lifts one.
  await clearAccountLock(user.id);
  await recordSecurityEvent({ actor: user.id, action: "password_reset_completed", entity: "user", entityId: user.id, ip });
}

// A8b - the invited admin's or agent's first password, from the emailed link. The token is random, stored only as a SHA-256, single use (a
// guarded UPDATE, so two simultaneous uses cannot both win) and good for ADMIN_INVITATION_TTL_HOURS; a re-invite retires it. Every
// failure is the same message. Sets no session: the person signs in next (an admin is taken to MFA enrolment before any real token; an
// agent gets a session from the password alone).
export async function setPassword(input: SetPasswordInput, ip: string | undefined) {
  const invalid = () => new BadRequestError("This link is invalid or has expired. Ask your administrator to send a new one.");
  const tokenHash = createHash("sha256").update(input.token).digest("hex");
  const now = new Date();

  const invitation = await prisma.adminInvitation.findUnique({ where: { tokenHash }, include: { user: { select: { id: true, status: true, passwordPending: true } } } });
  if (!invitation || invitation.usedAt || invitation.revokedAt || invitation.expiresAt <= now) throw invalid();
  if (!invitation.user.passwordPending || isBlockedStatus(invitation.user.status)) throw invalid();

  const passwordHash = await hashPassword(input.password);
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.adminInvitation.updateMany({ where: { id: invitation.id, usedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
    if (claimed.count !== 1) throw invalid();
    await tx.user.update({
      where: { id: invitation.userId },
      data: { password: passwordHash, passwordPending: false, emailVerified: true, updatedAt: now },
    });
    await auditLog(tx, { actor: invitation.userId, action: "admin_password_set", entity: "user", entityId: invitation.userId, ip });
  });
}

// A9
export async function changePassword(
  userId: string,
  currentRefreshToken: string | undefined,
  input: ChangePasswordInput,
  ip: string | undefined,
) {
  // Resolved from req.user (the verified access token), never trusted from the request body.
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new NotFoundError("User");

  // A wrong current password counts toward the account lockout like one at sign-in, and a locked account is refused before it is compared.
  const locked = await lockedForSeconds(user.id);
  if (locked > 0) throw lockedOutError(locked);
  const valid = await verifyPassword(user.password, input.currentPassword);
  if (!valid) {
    await recordSecurityEvent({ actor: user.id, action: "password_change_refused", entity: "user", entityId: user.id, details: { reason: "wrong_password" }, ip });
    const outcome = await failedAttempt(user, { ip });
    if (outcome.newlyLocked) throw lockedOutError(outcome.lockedForSeconds);
    throw new UnauthorizedError("Current password is incorrect");
  }

  const passwordHash = await hashPassword(input.newPassword);
  const now = new Date();

  const { tokenVersion } = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: userId },
      data: { password: passwordHash, tokenVersion: { increment: 1 }, updatedAt: now },
      select: { tokenVersion: true },
    });

    await auditLog(tx, {
      actor: userId,
      action: "password_change",
      entity: "user",
      entityId: userId,
      ip,
    });
    return updated;
  });

  // Every session ends at once: token_version has moved on, so admin routes refuse the old access tokens and refresh refuses the old
  // families. The one making this request, identified by its httpOnly refresh cookie (path=/auth, so it's sent on this route too), is handed
  // a new pair; without a live cookie of this account's (the investor app sends none), nothing is kept.
  const own = currentRefreshToken ? await peekRefreshToken(currentRefreshToken) : null;
  await revokeAllFamilies(userId);
  if (!own || own.userId !== userId || own.tokenVersion !== user.tokenVersion) return null;
  const { roles, permissions } = await getRolesAndPermissions(userId);
  return issueTokens(userId, roles, permissions, tokenVersion);
}

// A10 — GET /auth/me. Post-spec addition: neither the direct MFA-verify response nor the
// refresh response ever carried user identity (both return only { accessToken }), so a page
// reload (memory-only Redux state) or any MFA-gated login (mandatory for admin-web) left the
// frontend with no user data at all. This is the single source of truth for "who's logged
// in" from the access token alone.
export async function getMe(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { investorProfile: true },
  });
  if (!user) throw new NotFoundError("User");

  const { roles } = await getRolesAndPermissions(userId);

  return {
    id: user.id,
    email: user.email,
    roles,
    // Set at registration (A1) — available immediately, unlike kyc_profiles.full_legal_name
    // which only exists once the KYC wizard's Basic Info step (B2) is reached. null for
    // admin-only accounts with no investor_profile.
    fullName: user.investorProfile?.fullName ?? null,
    // The investor's RFID, generated at their first activation; null until then, and for admin accounts.
    investorRfid: user.investorProfile?.investorRfid ?? null,
  };
}
