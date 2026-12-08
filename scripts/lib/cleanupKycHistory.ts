import type { Prisma } from "../../src/generated/prisma/client";

/**
 * Part of scripts/cleanup-test-accounts.ts (local dev database only; the script's own guard refuses anything else).
 * A KYC case's history is append-only (a trigger refuses UPDATE and DELETE on its reviews, screening changes, risk overrides and re-screen
 * flags). For the case of an account named, inside the script's one transaction: exactly those four triggers are switched off (DDL is
 * transactional, so they are back on at commit; foreign keys stay enforced), the history goes, child rows before their parents, and the
 * triggers are switched back on. Returns how many rows of each went.
 */
const HISTORY_TABLES = [
  ["kyc_rescreen_flags", "kyc_rescreen_flags_append_only"],
  ["risk_level_overrides", "risk_level_overrides_append_only"],
  ["screening_result_changes", "screening_result_changes_append_only"],
  ["kyc_reviews", "kyc_reviews_append_only"],
] as const;

export async function deleteKycHistoryFor(tx: Prisma.TransactionClient, kycProfileId: string) {
  for (const [table, trigger] of HISTORY_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);

  const rescreenFlags = (await tx.kycRescreenFlag.deleteMany({ where: { kycProfileId } })).count;
  const riskLevelOverrides = (await tx.riskLevelOverride.deleteMany({ where: { kycProfileId } })).count;
  const screeningResultChanges = (await tx.screeningResultChange.deleteMany({ where: { screeningResult: { kycProfileId } } })).count;
  const kycReviews = (await tx.kycReview.deleteMany({ where: { kycProfileId } })).count;

  for (const [table, trigger] of HISTORY_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  return { rescreenFlags, riskLevelOverrides, screeningResultChanges, kycReviews };
}
