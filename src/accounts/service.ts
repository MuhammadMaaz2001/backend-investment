import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getRedis } from "../lib/redis";
import { logger } from "../lib/logger";
import { sendEmail } from "../lib/mailer";
import { auditLog } from "../lib/auditLog";
import { normalizeEmail } from "../lib/email";
import { hashPassword } from "../lib/password";
import { ACCOUNT_CREATIONS_PER_HOUR } from "../config/constants";
import { AppError, ConflictError, TooManyRequestsError } from "../errors/AppError";
import { authoriseDirectAction } from "../approvals/directAction";
import { createInvestorAccountInTx } from "../auth/service";
import { createAdminAccountInTx, getAdminView } from "../admins/service";
import { sendNewAdminAlert } from "../admins/alerts";
import { createAgentAccountInTx } from "../agents/service";
import { checkReferralCodeForLink } from "../agents/referralLinks";
import { getAgent } from "../agents/adminReads";
import { getInvestorSummaryAdmin } from "../investors/adminService";
import { credentialsEmail } from "./credentialsEmail";
import type { CreateAccountInput } from "./schema";

/**
 * The super admin creates an account directly (accounts/routes.ts; the invitation links in admins/ and agents/ remain the other way): an investor,
 * an admin or an agent, with a name, an email and a password they choose under the registration rule. The password is permanent; the person can
 * change it from their security settings. One transaction writes the account (the same writers registration and the invitations use), marks the
 * email verified, and audits it; then the sign-in details are emailed (awaited, so the response can say whether the provider took it - the account
 * stays either way, and "Forgot password" is the way in if the email never arrives).
 *
 *   - An investor starts at pending_kyc and goes through KYC as any investor. A referral code links them exactly as at sign-up, but a code that
 *     cannot be used is refused (422) instead of silently dropped.
 *   - An admin gets the roles chosen (never super_admin) and still sets up two-factor sign-in at the first sign-in. Creating one needs a fresh
 *     authenticator code (X-Step-Up-Code) and is announced to SECURITY_ALERT_EMAILS.
 *   - An agent gets the same profile as an invited one (agent code, licence) and signs in with the password alone.
 *
 * The password is never stored in plain, logged, written to an audit entry or a notification, or returned. An address any account already has
 * (whatever its state, a pending invitation or a closed account included) is 409.
 */

const EMAIL_TAKEN = "An account with this email address already exists.";

const REFERRAL_REFUSALS = {
  unknown: { code: "REFERRAL_CODE_UNKNOWN", message: "No agent has this referral code. Check the code, or leave it empty." },
  lapsed: { code: "REFERRAL_CODE_AGENT_LAPSED", message: "This agent's account has lapsed, so no new investor can be linked to them. Leave the code empty; the investor can be linked to an agent later." },
  inactive: { code: "REFERRAL_CODE_AGENT_INACTIVE", message: "This agent's account is deactivated, so no new investor can be linked to them. Leave the code empty; the investor can be linked to an agent later." },
} as const;

/** One of the super admin's ACCOUNT_CREATIONS_PER_HOUR. */
async function takeCreationSlot(actorId: string): Promise<void> {
  const key = `account_creations:${actorId}`;
  const redis = getRedis();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 3600);
  if (count > ACCOUNT_CREATIONS_PER_HOUR) {
    throw new TooManyRequestsError("You have created as many accounts as allowed in an hour. Please try again later.", Math.max(1, await redis.ttl(key)));
  }
}

/** Sends the sign-in details; true when the provider accepted them. A failure is logged by user id and error kind only, never the address or the body. */
async function sendCredentials(userId: string, input: CreateAccountInput, email: string): Promise<boolean> {
  const mail = credentialsEmail(input.kind, { name: input.name, email, password: input.password });
  try {
    await sendEmail(email, mail.subject, mail.body);
    return true;
  } catch (err) {
    logger.error({ userId, err: err instanceof Error ? err.name : "unknown" }, "[accounts] the sign-in details email failed to send");
    return false;
  }
}

type Created = { kind: "investor"; userId: string; investorId: string } | { kind: "admin"; userId: string } | { kind: "agent"; userId: string; agentId: string };

export async function createAccount(actorId: string, input: CreateAccountInput, ip: string | undefined) {
  // An admin account is the super admin acting alone on something as sensitive as moving money: a fresh code first, before anything is counted or written.
  if (input.kind === "admin") await authoriseDirectAction(actorId, null);
  await takeCreationSlot(actorId);

  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  const now = new Date();

  let created: Created;
  try {
    created = await prisma.$transaction(async (tx): Promise<Created> => {
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) throw new ConflictError(EMAIL_TAKEN);

      let result: Created;
      if (input.kind === "investor") {
        let referredByAgentId: string | undefined;
        if (input.referralCode) {
          const check = await checkReferralCodeForLink(tx, input.referralCode);
          if ("refused" in check) {
            const refusal = REFERRAL_REFUSALS[check.refused];
            throw new AppError(422, refusal.code, refusal.message);
          }
          referredByAgentId = check.agentId;
        }
        const { user, profile } = await createInvestorAccountInTx(tx, { email, passwordHash, emailVerified: true, fullName: input.name, phone: input.phone, country: input.country, referredByAgentId }, now);
        await auditLog(tx, { actor: actorId, action: "investor_created", entity: "user", entityId: user.id, details: { investorId: profile.id, referred: Boolean(referredByAgentId), agentId: referredByAgentId ?? null }, ip });
        result = { kind: "investor", userId: user.id, investorId: profile.id };
      } else if (input.kind === "admin") {
        const user = await createAdminAccountInTx(tx, { email, name: input.name, roles: input.roles, passwordHash, passwordPending: false, emailVerified: true }, now);
        await auditLog(tx, { actor: actorId, action: "admin_created", entity: "user", entityId: user.id, details: { roles: [...input.roles].sort() }, ip });
        result = { kind: "admin", userId: user.id };
      } else {
        const { user, agent } = await createAgentAccountInTx(tx, { ...input, email, passwordHash, passwordPending: false, emailVerified: true }, now);
        await auditLog(tx, { actor: actorId, action: "agent_created", entity: "agent", entityId: agent.id, details: { userId: user.id, licenceExpiresOn: input.licenceExpiresOn ?? null }, ip });
        result = { kind: "agent", userId: user.id, agentId: agent.id };
      }
      await auditLog(tx, { actor: actorId, action: "email_verified", entity: "user", entityId: result.userId, details: { method: "created_by_super_admin" }, ip });
      return result;
    });
  } catch (err) {
    // Two creations of one address at the same moment: the loser is told the address is taken.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(EMAIL_TAKEN);
    throw err;
  }

  const credentialsEmailSent = await sendCredentials(created.userId, input, email);

  if (created.kind === "admin") {
    await sendNewAdminAlert({ actorId, adminId: created.userId, roles: input.kind === "admin" ? input.roles : [], how: "created", ip, at: new Date() });
    return { kind: "admin" as const, admin: await getAdminView(created.userId), credentialsEmailSent };
  }
  if (created.kind === "agent") return { kind: "agent" as const, agent: await getAgent(created.agentId), credentialsEmailSent };
  return { kind: "investor" as const, investor: (await getInvestorSummaryAdmin(created.investorId)).investor, credentialsEmailSent };
}
