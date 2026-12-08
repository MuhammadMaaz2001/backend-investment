import { Prisma, RiskLevel, ScreeningResultValue } from "../generated/prisma/client";
import { HIGH_RISK_INVESTMENT_THRESHOLD_USD } from "../config/constants";
import { computeEffectiveScreenings } from "./screening";

// low < medium < high — used to decide whether an override is "raising" (no reason needed)
// or "lowering below the suggestion" (reason mandatory). See CLAUDE.md's risk level entry.
export const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

// Section 4's derivation, pure and side-effect-free so it's easy to unit test directly. High when the investor declared they are politically
// exposed, when any screening is a confirmed match now, or when one EVER was on this case (cleared since, or replaced by a later screening):
// such a case needs two people to approve it (kyc/approval.ts). A suggested High is a floor: no override can take the case below it.
export function suggestRiskLevel(input: {
  isPep: boolean;
  expectedInvestmentAmount: Prisma.Decimal | string | number | null;
  effectiveResults: ScreeningResultValue[];
  confirmedMatchEverRecorded?: boolean;
}): RiskLevel {
  const anyConfirmedMatch = input.effectiveResults.includes(ScreeningResultValue.confirmed_match);
  if (anyConfirmedMatch || input.isPep || input.confirmedMatchEverRecorded) return RiskLevel.high;

  const anyPotentialMatch = input.effectiveResults.includes(ScreeningResultValue.potential_match);
  const isHighValue =
    input.expectedInvestmentAmount != null && Number(input.expectedInvestmentAmount) >= HIGH_RISK_INVESTMENT_THRESHOLD_USD;
  if (anyPotentialMatch || isHighValue) return RiskLevel.medium;

  return RiskLevel.low;
}

// Recomputes the system's suggestion from scratch and keeps `riskLevel` mirroring it unless the case's effective level has been manually
// overridden — except that a suggested High always wins (the floor): the effective level becomes High and stops counting as overridden. Must
// be called (inside the same transaction as the triggering write) after: a screening result is recorded or changed, any edit to
// isPep/expectedInvestmentAmount (B2), and before a decision (so a case is judged on the current rule). Accepts a transaction client so it
// composes with the caller's own atomic write.
export async function recomputeSuggestedRiskLevel(
  tx: Prisma.TransactionClient,
  kycProfileId: string,
): Promise<RiskLevel> {
  const [profile, screeningRows, confirmedChanges] = await Promise.all([
    tx.kycProfile.findUniqueOrThrow({ where: { id: kycProfileId } }),
    tx.screeningResult.findMany({ where: { kycProfileId } }),
    tx.screeningResultChange.count({
      where: {
        screeningResult: { kycProfileId },
        OR: [{ previousResult: ScreeningResultValue.confirmed_match }, { newResult: ScreeningResultValue.confirmed_match }],
      },
    }),
  ]);

  const effectiveResults = [...computeEffectiveScreenings(screeningRows).values()].map((e) => e.result);
  const suggested = suggestRiskLevel({
    isPep: profile.isPep,
    expectedInvestmentAmount: profile.expectedInvestmentAmount,
    effectiveResults,
    confirmedMatchEverRecorded: confirmedChanges > 0 || screeningRows.some((r) => r.result === ScreeningResultValue.confirmed_match),
  });

  const floored = suggested === RiskLevel.high;
  await tx.kycProfile.update({
    where: { id: kycProfileId },
    data: {
      suggestedRiskLevel: suggested,
      ...(floored ? { riskLevel: RiskLevel.high, riskLevelOverridden: false } : profile.riskLevelOverridden ? {} : { riskLevel: suggested }),
    },
  });

  return suggested;
}
