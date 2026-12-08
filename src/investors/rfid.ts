import { randomInt } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { INVESTOR_RFID_PREFIX } from "./rfidFormat";

export { INVESTOR_RFID_PATTERN, INVESTOR_RFID_PREFIX, normalizeRfidFilter } from "./rfidFormat";

/**
 * An investor's RFID: `BX-RFID-` and six random digits (leading zeros allowed), generated once, at
 * their first activation. Random rather than sequential so it never reveals how many investors
 * exist. Unique (a database index), immutable (a trigger refuses any change once set) and never
 * reused: investors are never deleted outside the dev cleanup script, so a number is never freed.
 *
 * This is the investor-level identifier. The asset-level `rfidTag` elsewhere in the schema is a
 * different thing and is not related to it.
 */

const RFID_SPACE = 1_000_000;
const MAX_ATTEMPTS = 100;
/** Serialises assignment across investors so two first activations never race for the same number. */
const ASSIGN_LOCK_KEY = "investor_rfid_assign";

export function randomRfid(): string {
  return `${INVESTOR_RFID_PREFIX}${String(randomInt(0, RFID_SPACE)).padStart(6, "0")}`;
}

/**
 * Gives the investor their RFID if they have none, inside the caller's transaction. Safe to call on
 * every activation: an investor who already has one keeps it untouched. Locks the investor's row first,
 * so two of their investments activating at once assign exactly one number; a candidate already taken
 * by anyone is drawn again.
 */
export async function ensureInvestorRfid(
  tx: Prisma.TransactionClient,
  investorId: string,
  draw: () => string = randomRfid,
): Promise<{ rfid: string; assigned: boolean }> {
  const locked = await tx.$queryRaw<{ investor_rfid: string | null }[]>`
    SELECT investor_rfid FROM investor_profiles WHERE id = ${investorId}::uuid FOR UPDATE`;
  if (locked.length === 0) throw new NotFoundError("Investor");
  if (locked[0].investor_rfid) return { rfid: locked[0].investor_rfid, assigned: false };

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ASSIGN_LOCK_KEY}))`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const candidate = draw();
    const taken = await tx.investorProfile.findFirst({ where: { investorRfid: candidate }, select: { id: true } });
    if (taken) continue;
    await tx.investorProfile.update({ where: { id: investorId }, data: { investorRfid: candidate } });
    return { rfid: candidate, assigned: true };
  }
  throw new Error("Could not find an unused investor RFID after repeated attempts.");
}

/**
 * Gives an RFID to every investor who has an activated investment and none yet, oldest first activation
 * first (the approved activation's decision time, else the start date, else the creation time).
 * Idempotent: investors who already have one are skipped. Returns who got what, in order.
 */
export async function backfillInvestorRfids(draw: () => string = randomRfid): Promise<{ investorId: string; rfid: string }[]> {
  const due = await prisma.$queryRaw<{ investor_id: string }[]>`
    SELECT i.investor_id
    FROM investments i
    JOIN investor_profiles p ON p.id = i.investor_id
    WHERE i.status IN ('active', 'matured', 'withdrawn') AND p.investor_rfid IS NULL
    GROUP BY i.investor_id
    ORDER BY MIN(COALESCE(
      (SELECT MAX(r.decided_at) FROM approval_requests r
        WHERE r.entity_type = 'investment' AND r.action = 'activate' AND r.entity_id = i.id AND r.status = 'approved'),
      i.start_date::timestamp,
      i.created_at
    )), i.investor_id`;

  const assigned: { investorId: string; rfid: string }[] = [];
  for (const { investor_id } of due) {
    const result = await prisma.$transaction((tx) => ensureInvestorRfid(tx, investor_id, draw));
    if (result.assigned) assigned.push({ investorId: investor_id, rfid: result.rfid });
  }
  return assigned;
}
