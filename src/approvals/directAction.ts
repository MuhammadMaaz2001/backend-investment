import { Prisma } from "../generated/prisma/client";
import { SUPER_ADMIN_DIRECT_DAILY_CAP_USD } from "../config/constants";
import { env } from "../config/env";
import { ForbiddenError } from "../errors/AppError";
import { prisma } from "../lib/prisma";
import { sendEmail } from "../lib/mailer";
import { logger } from "../lib/logger";
import { currentRequestContext, requireStepUp } from "../security/stepUp";

/**
 * The extra protection around the super admin acting alone on an action that moves money (a registered action with
 * `movesMoney`): a fresh authenticator code (security/stepUp.ts), an optional per-day ceiling, and an alert email to
 * SECURITY_ALERT_EMAILS once it has committed. Called by approvals/service.ts on both of the super admin's paths - raising a
 * request (which executes at once) and deciding one.
 */

export interface DirectActionAuthorisation {
  ip: string | undefined;
}

// The ceiling in force: the shipped constant (null, no ceiling). Private, so nothing can change it by reaching into the module.
let dailyCapUsd: string | null = SUPER_ADMIN_DIRECT_DAILY_CAP_USD;

/**
 * Sets the ceiling, for tests only: it throws unless NODE_ENV is exactly "test" (read at the call, so a production or development process
 * can never change what it enforces). Called with no argument it puts the shipped value back.
 */
export function setDirectDailyCapForTests(cap: string | null = SUPER_ADMIN_DIRECT_DAILY_CAP_USD): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The daily ceiling for direct money actions can only be set while testing.");
  dailyCapUsd = cap;
}

const startOfUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/**
 * The ceiling on what one super admin may move directly in a UTC day. `cap` defaults to the constant, which is null (no ceiling)
 * until management decides; pass a value to enforce one. Counts what this user has already approved today, then this request.
 */
export async function assertWithinDirectDailyCap(
  userId: string,
  amount: Prisma.Decimal | null,
  cap: string | null = dailyCapUsd,
  now: Date = new Date(),
): Promise<void> {
  if (cap === null || amount === null) return;
  const sum = await prisma.approvalRequest.aggregate({
    _sum: { requestedAmount: true },
    where: { checker: userId, status: "approved", executedAt: { gte: startOfUtcDay(now) } },
  });
  const total = (sum._sum.requestedAmount ?? new Prisma.Decimal(0)).add(amount);
  if (total.gt(new Prisma.Decimal(cap))) {
    throw new ForbiddenError("This would take the money you have moved directly today over the daily limit. Ask for a second person to approve it instead.");
  }
}

/**
 * Required before the super admin's direct money action runs. Over HTTP: the request must carry a fresh code (403
 * STEP_UP_REQUIRED / STEP_UP_INVALID otherwise) and the amount must fit under the daily ceiling if there is one. Returns what the
 * alert needs. Outside an HTTP request (jobs, scripts, service-level tests) there is nobody to ask, and it returns null.
 */
export async function authoriseDirectAction(userId: string, amount: Prisma.Decimal | null): Promise<DirectActionAuthorisation | null> {
  const context = currentRequestContext();
  if (!context) return null;
  await requireStepUp(userId, context.stepUpCode);
  await assertWithinDirectDailyCap(userId, amount);
  return { ip: context.ip };
}

export interface DirectActionAlert {
  actorId: string;
  entityType: string;
  action: string;
  entityRef: string;
  amount: string | null;
  currency: string | null;
  ip: string | undefined;
  at: Date;
}

/** Emails SECURITY_ALERT_EMAILS about one direct money action. Never throws; carries no bank number and no investor detail beyond the reference. */
export async function sendDirectActionAlert(alert: DirectActionAlert): Promise<void> {
  if (env.SECURITY_ALERT_EMAILS.length === 0) return;
  try {
    const actor = await prisma.user.findUnique({ where: { id: alert.actorId }, select: { email: true } });
    const label = `${alert.entityType.replace(/_/g, " ")} - ${alert.action.replace(/_/g, " ")}`;
    const body = [
      "The super admin took a money action directly (no second approver).",
      "",
      `Action: ${label}`,
      `Reference: ${alert.entityRef}`,
      `Amount: ${alert.amount ? `${alert.amount}${alert.currency ? ` ${alert.currency}` : ""}` : "not applicable"}`,
      `Time: ${alert.at.toISOString()}`,
      `From address: ${alert.ip ?? "unknown"}`,
      `Account: ${actor?.email ?? "unknown"}`,
      "",
      "If this was not expected, sign in to the admin screen and review it now.",
    ].join("\n");
    await Promise.allSettled(
      env.SECURITY_ALERT_EMAILS.map((to) =>
        sendEmail(to, "Security alert: the super admin moved money directly", body).catch((err: unknown) => {
          logger.error({ err }, "[approvals] security alert email failed to send");
        }),
      ),
    );
  } catch (err) {
    logger.error({ err }, "[approvals] security alert could not be prepared");
  }
}
