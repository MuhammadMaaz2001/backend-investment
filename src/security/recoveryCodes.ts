import { createHmac, randomBytes } from "node:crypto";
import { env } from "../config/env";
import { MFA_RECOVERY_CODE_COUNT } from "../config/constants";
import type { Prisma } from "../generated/prisma/client";

/**
 * MFA recovery codes: ten one-time codes shown once when an admin enrols (or regenerates them), stored only as a keyed hash
 * (HMAC-SHA256 with OTP_HMAC_SECRET, per user), each good for one sign-in in place of an authenticator code. A code is
 * 10 characters of Crockford base32 (50 bits), written XXXXX-XXXXX; case, dashes and spaces are ignored when it is entered.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const normalise = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

export function hashRecoveryCode(userId: string, code: string): string {
  return createHmac("sha256", env.OTP_HMAC_SECRET).update(`recovery:${userId}:${normalise(code)}`).digest("hex");
}

export function generateRecoveryCodes(count: number = MFA_RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    const chars = Array.from(bytes, (b) => ALPHABET[b & 31]).join("");
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

/** Replaces all of a user's recovery codes (used or not) with a new set, inside the caller's transaction. Returns the plain codes - the only time they exist. */
export async function replaceRecoveryCodes(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<string[]> {
  const codes = generateRecoveryCodes();
  await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
  await tx.mfaRecoveryCode.createMany({ data: codes.map((c) => ({ userId, codeHash: hashRecoveryCode(userId, c), createdAt: now })) });
  return codes;
}

/** Spends a recovery code if it is one of the user's unused ones. A single guarded UPDATE, so two simultaneous uses cannot both win. */
export async function spendRecoveryCode(tx: Prisma.TransactionClient, userId: string, code: string): Promise<boolean> {
  const used = await tx.mfaRecoveryCode.updateMany({ where: { userId, codeHash: hashRecoveryCode(userId, code), usedAt: null }, data: { usedAt: new Date() } });
  return used.count === 1;
}

export async function countUnusedRecoveryCodes(db: Prisma.TransactionClient, userId: string): Promise<number> {
  return db.mfaRecoveryCode.count({ where: { userId, usedAt: null } });
}
