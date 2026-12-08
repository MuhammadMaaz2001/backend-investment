import type { Request, RequestHandler } from "express";
import rateLimit, { ipKeyGenerator, type Options, type Store } from "express-rate-limit";
import RedisStore from "rate-limit-redis";
import { TooManyRequestsError } from "../errors/AppError";
import { normalizeEmail } from "../lib/email";
import { getRedis } from "../lib/redis";

/**
 * Rate limits on the unauthenticated auth routes, counted in Redis (so they hold across processes and restarts), once
 * per address and once per ACCOUNT (the email in the body), because a limit on one alone is walked around by changing the
 * other. The per-code and per-challenge attempt limits (5 guesses) are not here: they are exact, atomic counters in
 * security/otpStore.ts and security/mfaChallenge.ts, and the repeated-failure lockout is security/lockout.ts.
 *
 * Failed-only limits (`failedOnly`) count a request only when it ends in an error status, so a person who signs in
 * correctly is never slowed down by it, while guessing is.
 */

/**
 * A store that builds the real Redis-backed one the first time it is used. `rate-limit-redis` talks to Redis the moment it
 * is constructed, and this codebase opens connections on first use, never on import (lib/redis.ts), so a process that
 * merely imports the app (a test, a script) must not open one. It also means the limiter objects can be created at import.
 */
class LazyRedisStore implements Store {
  localKeys = false;
  readonly prefix: string;
  private options?: Options;
  private inner?: RedisStore;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.options = options;
  }

  private store(): RedisStore {
    if (!this.inner) {
      this.inner = new RedisStore({
        prefix: this.prefix,
        sendCommand: (command, ...args) => getRedis().call(command, ...args) as Promise<never>,
      });
      this.inner.init(this.options as Options);
    }
    return this.inner;
  }

  increment(key: string) {
    return this.store().increment(key);
  }

  decrement(key: string) {
    return this.store().decrement(key);
  }

  resetKey(key: string) {
    return this.store().resetKey(key);
  }

  get(key: string) {
    return this.store().get(key);
  }
}

interface Spec {
  name: string;
  windowMs: number;
  limit: number;
  /** What is being counted: the caller's address, an account named in the request body, or the signed-in account (after authGuard). */
  by: "ip" | "email" | "user";
  failedOnly?: boolean;
  message: string;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// The limiter, tagged with its name so tests/security/route-inventory.test.ts can see which routes carry one.
export type NamedLimiter = RequestHandler & { rateLimitName: string };

function limiter(spec: Spec): NamedLimiter {
  const handler = rateLimit({
    windowMs: spec.windowMs,
    limit: spec.limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skipSuccessfulRequests: spec.failedOnly === true,
    store: new LazyRedisStore(`rl:${spec.name}:`),
    keyGenerator: (req: Request) => {
      if (spec.by === "email") {
        const email = typeof req.body?.email === "string" ? normalizeEmail(req.body.email) : "";
        // No usable email in the body (validation will refuse the request): count it against the address instead.
        if (email) return `email:${email}`;
      }
      if (spec.by === "user" && req.user?.sub) return `user:${req.user.sub}`;
      return `ip:${ipKeyGenerator(req.ip ?? "unknown")}`;
    },
    // Retry-After is when this window resets (what the limiter itself knows), not the window's whole length.
    handler: (req, _res, next) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const seconds = resetTime ? (resetTime.getTime() - Date.now()) / 1000 : spec.windowMs / 1000;
      next(new TooManyRequestsError(spec.message, seconds));
    },
  });
  return Object.assign(handler, { rateLimitName: spec.name });
}

const TRY_LATER = "Too many attempts. Please wait a while and try again.";

// Sign in: 5 failures per account and 30 per address in 15 minutes.
export const loginByIp = limiter({ name: "login-ip", windowMs: 15 * MINUTE, limit: 30, by: "ip", failedOnly: true, message: TRY_LATER });
export const loginByAccount = limiter({ name: "login-account", windowMs: 15 * MINUTE, limit: 5, by: "email", failedOnly: true, message: TRY_LATER });

// Sign up: few accounts per address, and few messages (the code, or "you already have an account") per mailbox.
export const registerByIp = limiter({ name: "register-ip", windowMs: HOUR, limit: 10, by: "ip", message: TRY_LATER });
export const registerByAccount = limiter({ name: "register-account", windowMs: HOUR, limit: 3, by: "email", message: TRY_LATER });

// Forgot password: 3 emails an hour per mailbox (plus a 60-second gap, in the service), and a ceiling per address.
export const forgotPasswordByIp = limiter({ name: "forgot-ip", windowMs: HOUR, limit: 20, by: "ip", message: TRY_LATER });
export const forgotPasswordByAccount = limiter({ name: "forgot-account", windowMs: HOUR, limit: 3, by: "email", message: TRY_LATER });

// Codes: 20 per address in 15 minutes (the 5-guesses-per-code limit is exact and lives with the code).
export const verifyEmailByIp = limiter({ name: "verify-email-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });
export const resendOtpByIp = limiter({ name: "resend-otp-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", message: TRY_LATER });
export const resendOtpByAccount = limiter({ name: "resend-otp-account", windowMs: HOUR, limit: 5, by: "email", message: TRY_LATER });
export const resetPasswordByIp = limiter({ name: "reset-password-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });
export const mfaVerifyByIp = limiter({ name: "mfa-verify-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });

// Moving an admin's authenticator to a new phone (auth/mfaMove.ts), signed in: per account and per address. Start and confirm count failures only
// (the confirming code's exact 5 attempts live in security/mfaEnrollment.ts, so confirm's per-account ceiling sits above it); the emailed code
// counts every request, on top of the service's 60-second gap.
export const mfaMoveStartByUser = limiter({ name: "mfa-move-start-user", windowMs: 15 * MINUTE, limit: 5, by: "user", failedOnly: true, message: TRY_LATER });
export const mfaMoveStartByIp = limiter({ name: "mfa-move-start-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });
export const mfaMoveConfirmByUser = limiter({ name: "mfa-move-confirm-user", windowMs: 15 * MINUTE, limit: 10, by: "user", failedOnly: true, message: TRY_LATER });
export const mfaMoveConfirmByIp = limiter({ name: "mfa-move-confirm-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });
export const mfaMoveCodeByUser = limiter({ name: "mfa-move-code-user", windowMs: HOUR, limit: 5, by: "user", message: TRY_LATER });
export const mfaMoveCodeByIp = limiter({ name: "mfa-move-code-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", message: TRY_LATER });

// Session routes: generous, only there to keep a runaway client from hammering Redis.
export const refreshByIp = limiter({ name: "refresh-ip", windowMs: 15 * MINUTE, limit: 60, by: "ip", failedOnly: true, message: TRY_LATER });
export const logoutByIp = limiter({ name: "logout-ip", windowMs: 15 * MINUTE, limit: 120, by: "ip", message: TRY_LATER });

// The set-password link (an invited admin's first password): the token is 256 random bits, so this only keeps a client from hammering the route.
export const setPasswordByIp = limiter({ name: "set-password-ip", windowMs: 15 * MINUTE, limit: 20, by: "ip", failedOnly: true, message: TRY_LATER });

// A package preview link (packages/preview.ts): the token is 256 random bits, so this only keeps a client from hammering the route. Failures only, so a page that loads often is never slowed.
export const packagePreviewByIp = limiter({ name: "package-preview-ip", windowMs: 15 * MINUTE, limit: 30, by: "ip", failedOnly: true, message: TRY_LATER });

// The "stop these update emails" link (notifications/unsubscribe.ts): the signed token is the credential, and it can only turn emails off.
// Every request counts, so a client cannot try tokens quickly.
export const unsubscribeByIp = limiter({ name: "email-unsubscribe-ip", windowMs: 15 * MINUTE, limit: 30, by: "ip", message: TRY_LATER });

// The API docs on staging (openapi/serve.ts), behind HTTP basic auth: failed attempts per address, so the password cannot be guessed quickly.
export const docsByIp = limiter({ name: "docs-ip", windowMs: 15 * MINUTE, limit: 30, by: "ip", failedOnly: true, message: TRY_LATER });
