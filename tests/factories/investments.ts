import { prisma } from "../../src/lib/prisma";
import { generateInvestmentReference, buildAgreementPartySnapshot } from "../../src/investments/service";
import { InvestmentStatus } from "../../src/generated/prisma/client";
import { newestInvestingAccountId } from "../../src/investments/investingAccountLink";
import { resolveRoiRange } from "../../src/returns/terms";

interface CreateTestInvestmentOptions {
  investorId: string;
  packageId: string;
  principal?: string;
  chosenTenureYears?: number;
  professionalDeclarationAccepted?: boolean;
  disclaimerAcceptedText?: string | null;
  // Defaults to "draft". Pass a non-draft status when creating more than one row for the same
  // (investorId, packageId) pair in a test — the partial unique index added alongside the
  // commit endpoint (investments_one_draft_per_investor_package) only applies to status="draft".
  status?: InvestmentStatus;
  // The agent frozen on the investment (Slice 6): what commission reads.
  agentId?: string | null;
}

// A lower-level fixture, NOT a stand-in for the real 6.3 commit endpoint (which now exists —
// see tests/investments/commit.test.ts for that). This exists for tests that only care about
// having *some* investment row with a real, uniquely-generated internalRef and don't want to
// drive full commit validation to get one. Unlike the real commit() service function, this
// directly sets agreementPartySnapshot at creation for buildAgreementPartySnapshot's own
// tests — commit() itself never populates that column (the snapshot freezes at signing, not
// commit; see CLAUDE.md), so a row built by this factory is NOT representative of what a real
// draft investment looks like in that one respect.
export async function createTestInvestment(options: CreateTestInvestmentOptions) {
  const now = new Date();
  const internalRef = await generateInvestmentReference();
  const agreementPartySnapshot = await buildAgreementPartySnapshot(options.investorId);
  // Past signing, an investment carries the ROI range its package gave it (the real flow freezes it at signing).
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: options.packageId } });
  const roi = (options.status ?? "draft") === "draft" ? null : await resolveRoiRange(prisma, pkg, options.chosenTenureYears ?? null);

  return prisma.investment.create({
    data: {
      investorId: options.investorId,
      packageId: options.packageId,
      principal: options.principal ?? "50000.00",
      status: options.status ?? "draft",
      agentId: options.agentId ?? null,
      // Like commit(): linked to the investor's newest investing account when they already have one.
      investingAccountId: await newestInvestingAccountId(prisma, options.investorId),
      internalRef,
      chosenTenureYears: options.chosenTenureYears,
      roiMinAnnual: roi?.min ?? null,
      roiMaxAnnual: roi?.max ?? null,
      professionalDeclarationAccepted: options.professionalDeclarationAccepted ?? true,
      professionalDeclarationAcceptedAt: options.professionalDeclarationAccepted === false ? null : now,
      disclaimerAcceptedText: options.disclaimerAcceptedText,
      disclaimerAcceptedAt: options.disclaimerAcceptedText ? now : null,
      agreementPartySnapshot,
      createdAt: now,
    },
  });
}
