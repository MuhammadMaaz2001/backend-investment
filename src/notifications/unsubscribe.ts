import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { INVESTOR_ROLES } from "../config/constants";
import { turnOffUpdatesFromEmailLink } from "./preferences";

/**
 * The link in an investor update email that turns update emails off without signing in: in the footer (investor-web's
 * /unsubscribe page, which posts the token here) and as the List-Unsubscribe header a mail client's one-click button posts to
 * (RFC 8058). The token is the user id and an HMAC over it with EMAIL_UNSUBSCRIBE_SECRET: it names no email address and can do one
 * thing, turn this investor's update emails off. Security emails are never affected. Every answer is the same (204), whether the
 * token was good, bad or for nobody, so the route says nothing about any account.
 */

const PURPOSE = "investor-update-emails-off";

function mac(userId: string): Buffer {
  return createHmac("sha256", env.EMAIL_UNSUBSCRIBE_SECRET).update(`${PURPOSE}:${userId}`).digest();
}

export function unsubscribeToken(userId: string): string {
  return `${Buffer.from(userId, "utf8").toString("base64url")}.${mac(userId).toString("base64url")}`;
}

/** The user id a token was made for, or null for anything not made by unsubscribeToken. */
export function verifyUnsubscribeToken(token: string): string | null {
  const [idPart, macPart, extra] = token.split(".");
  if (!idPart || !macPart || extra !== undefined) return null;
  const userId = Buffer.from(idPart, "base64url").toString("utf8");
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return null;
  const given = Buffer.from(macPart, "base64url");
  const expected = mac(userId);
  return given.length === expected.length && timingSafeEqual(given, expected) ? userId : null;
}

/** The page link in the email's footer, and the one-click address for the List-Unsubscribe header. */
export function unsubscribeLinks(userId: string): { pageUrl: string; oneClickUrl: string } {
  const token = encodeURIComponent(unsubscribeToken(userId));
  return { pageUrl: `${env.PORTAL_URL}/unsubscribe?token=${token}`, oneClickUrl: `${env.API_PUBLIC_URL}/email/unsubscribe/one-click?token=${token}` };
}

/** Turns update emails off for the token's investor; anything else (a bad token, a person who is not an investor) does nothing. */
export async function unsubscribeByToken(token: string, ip: string | undefined): Promise<void> {
  const userId = verifyUnsubscribeToken(token);
  if (!userId) return;
  const investor = await prisma.user.findFirst({ where: { id: userId, userRoles: { some: { roleKey: { in: [...INVESTOR_ROLES] } } } }, select: { id: true } });
  if (!investor) return;
  await turnOffUpdatesFromEmailLink(investor.id, ip);
}
