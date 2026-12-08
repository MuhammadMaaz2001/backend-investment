import type { InvestmentStatus, KycProfileStatus } from "../generated/prisma/client";

/**
 * Where an investor stands for the agent who brought them, derived from their KYC case and their investments - never stored:
 *   lead             registered, no KYC case started
 *   kyc_in_progress  a KYC case exists and is not approved (draft, submitted, under review, more information asked, or rejected)
 *   kyc_approved     KYC approved (a DRAFT investment counts here: nothing has been signed)
 *   committed        an investment is SIGNED (the agreement is signed; waiting for the investor's payment)
 *   funded           money has arrived for an investment (received, short, or waiting for the activation approval)
 *   active           an investment is active (or has matured or been withdrawn: it was active)
 * The highest stage reached wins, so an investor with one active and one draft investment is active. Cancelled and reversed investments
 * count for nothing. A rejected KYC case and a closed account are FLAGS beside the stage, not stages of their own.
 */

export const PIPELINE_STAGES = ["lead", "kyc_in_progress", "kyc_approved", "committed", "funded", "active"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

const INVESTMENT_STAGE: Partial<Record<InvestmentStatus, PipelineStage>> = {
  docs_signed: "committed",
  pending_funding: "committed",
  funding_received: "funded",
  funding_shortfall: "funded",
  pending_approval: "funded",
  active: "active",
  matured: "active",
  withdrawn: "active",
};

const rank = (s: PipelineStage) => PIPELINE_STAGES.indexOf(s);

export interface PipelineInput {
  kycStatus: KycProfileStatus | null | undefined;
  userStatus: string;
  investmentStatuses: InvestmentStatus[];
}

export interface PipelineResult {
  stage: PipelineStage;
  flags: { kycRejected: boolean; accountClosed: boolean };
}

export function derivePipeline(input: PipelineInput): PipelineResult {
  let stage: PipelineStage = !input.kycStatus ? "lead" : input.kycStatus === "approved" ? "kyc_approved" : "kyc_in_progress";
  for (const status of input.investmentStatuses) {
    const s = INVESTMENT_STAGE[status];
    if (s && rank(s) > rank(stage)) stage = s;
  }
  return { stage, flags: { kycRejected: input.kycStatus === "rejected", accountClosed: input.userStatus === "closed" } };
}
