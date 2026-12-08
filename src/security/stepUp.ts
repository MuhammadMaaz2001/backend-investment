import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";
import { STEP_UP_HEADER } from "../config/constants";
import { AppError } from "../errors/AppError";
import { prisma } from "../lib/prisma";
import { spendTotp } from "./accountLock";

/**
 * Step-up for the super admin's direct money actions. The super admin raises and approves in one step, with nobody else looking,
 * and is protected by MFA instead (CLAUDE.md, approvals). A session stolen after sign-in must not be enough to move money, so
 * each such action also needs a FRESH authenticator code, sent in the X-Step-Up-Code header of that very request and spent like
 * any other code (once per user per 30-second step, security/mfaChallenge.ts).
 *
 * The approvals framework decides WHEN a step-up is needed (approvals/directAction.ts: super admin + an action that moves money);
 * this file knows only how to read the code the request carried and how to check it. The code travels in an AsyncLocalStorage
 * opened by `requestContext` for every HTTP request, so no controller has to pass it along and none can forget to. Code that is
 * not serving an HTTP request (a job, a script, a service-level test) has no context and is not asked: no person is acting there.
 */

interface RequestContext {
  stepUpCode: string | undefined;
  ip: string | undefined;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Express middleware: remembers the step-up code and the caller's address for everything this request goes on to do. */
export function requestContext(req: Request, _res: Response, next: NextFunction) {
  const header = req.get(STEP_UP_HEADER);
  storage.run({ stepUpCode: header?.trim() || undefined, ip: req.ip }, next);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

export class StepUpRequiredError extends AppError {
  constructor() {
    super(403, "STEP_UP_REQUIRED", "This action needs a fresh code from your authenticator app. Send the current 6-digit code in the X-Step-Up-Code header and try again.");
  }
}

export class StepUpInvalidError extends AppError {
  constructor(reused: boolean) {
    super(
      403,
      "STEP_UP_INVALID",
      reused
        ? "That code has already been used. Wait for the next code from your authenticator app and try again."
        : "That code is not correct. Send the current 6-digit code from your authenticator app in the X-Step-Up-Code header.",
    );
  }
}

/** Throws unless the code is a valid, unused authenticator code for `userId`. Spends it. */
export async function requireStepUp(userId: string, code: string | undefined): Promise<void> {
  if (!code) throw new StepUpRequiredError();
  if (!/^\d{6}$/.test(code)) throw new StepUpInvalidError(false);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, twoFactorSecret: true } });
  // A super admin cannot hold a session without enrolled MFA; if there is no secret something is wrong, so refuse rather than skip.
  if (!user?.twoFactorSecret) throw new StepUpRequiredError();
  const outcome = await spendTotp({ id: user.id, email: user.email, twoFactorSecret: user.twoFactorSecret }, code);
  if (outcome !== "ok") throw new StepUpInvalidError(outcome === "used");
}
