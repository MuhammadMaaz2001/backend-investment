import request from "supertest";
import { expect, vi } from "vitest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { getRedis } from "../../src/lib/redis";
import { prisma } from "../../src/lib/prisma";
import { sentEmails } from "./mailer";

type Headers = { Authorization: string };

/** The newest 6-digit code in an email to `to` whose subject contains `subject`. */
export function emailedCode(to: string, subject: string): string {
  const mail = [...sentEmails].reverse().find((m) => m.to === to && m.subject.includes(subject));
  const code = mail?.body.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`No code emailed to ${to} with subject containing "${subject}"`);
  return code;
}

/** Asks for the enrolment code (clearing the 60-second gap first, so a test can start more than once) and reads it from the mailer. */
export async function requestEnrollmentCode(headers: Headers, userId: string, email: string): Promise<string> {
  await getRedis().del(`cooldown:mfa_enroll_code:${userId}`);
  const before = sentEmails.length;
  const res = await request(app).post("/auth/mfa/enroll/request-code").set(headers).send();
  if (res.status !== 200) throw new Error(`request-code answered ${res.status}`);
  await vi.waitFor(() => expect(sentEmails.length).toBeGreaterThan(before), { timeout: 5000 });
  return emailedCode(email, "two-factor setup code");
}

/** The whole opening of an enrolment: emailed code -> POST /auth/mfa/enroll/start. Returns the supertest response. */
export async function startEnrollment(headers: Headers, userId: string, email: string) {
  const emailCode = await requestEnrollmentCode(headers, userId, email);
  return request(app).post("/auth/mfa/enroll/start").set(headers).send({ emailCode });
}

/** Enrols an admin completely through the API (start + confirm) and returns their secret and recovery codes. */
export async function enrolThroughApi(headers: Headers, userId: string, email: string) {
  const start = await startEnrollment(headers, userId, email);
  if (start.status !== 200) throw new Error(`start answered ${start.status}`);
  // A second enrolment inside the same 30-second step would otherwise find its code already spent.
  const spent = await getRedis().keys(`totp_used:${userId}:*`);
  if (spent.length > 0) await getRedis().del(...spent);
  const confirm = await request(app).post("/auth/mfa/enroll/confirm").set(headers).send({ totp: authenticator.generate(start.body.secret) });
  if (confirm.status !== 200) throw new Error(`confirm answered ${confirm.status}`);
  return { secret: start.body.secret as string, recoveryCodes: confirm.body.recoveryCodes as string[] };
}

/**
 * A valid authenticator code for `userId` that has not been used yet, for a request that needs a fresh one (step-up, recovery-code
 * regeneration). A code works once per 30-second step and a test can need several in a second, so this forgets the used-step
 * records first - the same Redis keys security/mfaChallenge.ts's useTotpStep writes.
 */
export async function freshTotp(userId: string): Promise<string> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { twoFactorSecret: true } });
  const redis = getRedis();
  const keys = await redis.keys(`totp_used:${userId}:*`);
  if (keys.length > 0) await redis.del(...keys);
  return authenticator.generate(user.twoFactorSecret!);
}

/** A complete admin sign-in through the API (password, then an authenticator code): the access token and the refresh cookie. */
export async function signInAdminThroughApi(email: string, userId: string, password: string) {
  const login = await request(app).post("/auth/login").send({ email, password });
  if (login.status !== 200 || !login.body.mfaToken) throw new Error(`login answered ${login.status}`);
  const verify = await request(app).post("/auth/mfa/verify").send({ mfaToken: login.body.mfaToken, totp: await freshTotp(userId) });
  if (verify.status !== 200) throw new Error(`mfa/verify answered ${verify.status}`);
  const cookie = String(verify.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
  return { accessToken: verify.body.accessToken as string, headers: { Authorization: `Bearer ${verify.body.accessToken}` }, cookie: `refreshToken=${cookie}`, refreshToken: cookie };
}
