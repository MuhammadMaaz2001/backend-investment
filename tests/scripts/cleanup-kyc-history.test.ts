import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { deleteKycHistoryFor } from "../../scripts/lib/cleanupKycHistory";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";

// cleanup-test-accounts must remove a test account's KYC history before its case (RESTRICT foreign keys), although reviews, screening changes,
// risk overrides and re-screen flags refuse UPDATE and DELETE.

async function caseWithHistory() {
  const { investorProfile } = await createUser();
  const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
  const kyc = await ensureKycProfile(investorProfile.id, { status: "under_review" });
  const sr = await createScreeningResult(kyc.id, { screeningType: "sanctions", result: "clear" });
  const now = new Date();
  await prisma.kycReview.create({ data: { kycProfileId: kyc.id, reviewer: admin.id, decision: "request_more_info", notes: "n", createdAt: now } });
  await prisma.screeningResultChange.create({ data: { screeningResultId: sr.id, previousResult: "potential_match", newResult: "clear", reason: "r", changedBy: admin.id, changedAt: now } });
  await prisma.riskLevelOverride.create({ data: { kycProfileId: kyc.id, suggestedLevel: "low", newLevel: "medium", overriddenBy: admin.id, createdAt: now } });
  await prisma.kycRescreenFlag.create({ data: { kycProfileId: kyc.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["fullName"], raisedBy: admin.id, createdAt: now } });
  return kyc;
}

describe("cleanup-test-accounts: KYC history", () => {
  it("removes one case's history (and lets the case go), leaves another's, and puts the append-only triggers back", async () => {
    const mine = await caseWithHistory();
    const theirs = await caseWithHistory();

    await prisma.$transaction(async (tx) => {
      expect(await deleteKycHistoryFor(tx, mine.id)).toEqual({ rescreenFlags: 1, riskLevelOverrides: 1, screeningResultChanges: 1, kycReviews: 1 });
      await tx.screeningResult.deleteMany({ where: { kycProfileId: mine.id } });
      await tx.kycProfile.delete({ where: { id: mine.id } });
    });
    expect(await prisma.kycProfile.count({ where: { id: mine.id } })).toBe(0);
    expect(await prisma.kycReview.count({ where: { kycProfileId: theirs.id } })).toBe(1);
    expect(await prisma.kycRescreenFlag.count({ where: { kycProfileId: theirs.id } })).toBe(1);

    // The triggers are on again.
    const review = await prisma.kycReview.findFirstOrThrow({ where: { kycProfileId: theirs.id } });
    await expect(prisma.kycReview.delete({ where: { id: review.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.kycRescreenFlag.deleteMany({ where: { kycProfileId: theirs.id } })).rejects.toThrow(/append-only/);
  });
});
