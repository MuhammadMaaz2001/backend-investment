import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { getRedis } from "../../src/lib/redis";
import { sentEmails } from "./mailer";
import { DEFAULT_TEST_PASSWORD } from "../factories/users";

/** Empties every rate-limit counter (not the account locks or code counters), to get past a per-window limit on purpose. */
export async function clearRateLimits(): Promise<void> {
  const keys = await getRedis().keys("rl:*");
  if (keys.length > 0) await getRedis().del(...keys);
}

/** Lets the next request for this address through the 60-second gap (forgot password / resend). */
export async function clearCooldowns(): Promise<void> {
  const keys = await getRedis().keys("cooldown:*");
  if (keys.length > 0) await getRedis().del(...keys);
}

export const login = (email: string, password = DEFAULT_TEST_PASSWORD) => request(app).post("/auth/login").send({ email, password });

/** The 6-digit code in the latest email to `address` with this subject. */
export function codeEmailedTo(address: string, subject: string): string {
  const mail = [...sentEmails].reverse().find((m) => m.to === address && m.subject === subject);
  if (!mail) throw new Error(`No "${subject}" email was sent to ${address}`);
  const match = mail.body.match(/\b(\d{6})\b/);
  if (!match) throw new Error("No code in the email");
  return match[1];
}

export const emailsTo = (address: string, subject?: string) => sentEmails.filter((m) => m.to === address && (subject === undefined || m.subject === subject));

/** The TOTP code for `secret` in the step `stepsAhead` steps from now (each step is 30 seconds; the server accepts one either side). */
export function totpIn(secret: string, stepsAhead = 0): string {
  return authenticator.clone({ epoch: Date.now() + stepsAhead * 30_000 }).generate(secret);
}

/** A six-digit string that is not `not`. */
export function wrongCode(not: string): string {
  return not === "000000" ? "000001" : "000000";
}
