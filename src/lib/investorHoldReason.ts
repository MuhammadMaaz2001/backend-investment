import { z } from "zod";

/**
 * What an investor is told when a person holds their withdrawal or payout. The admin picks one of these when holding; the investor sees the
 * plain text beside it and nothing else - never the admin's note, who held it, or the internal reason. A hold the system places by itself
 * (a bank detail not yet accepted, say) carries no pick and tells the investor nothing.
 */
export const INVESTOR_HOLD_REASONS = ["bank_details_being_checked", "documents_needed", "compliance_review", "other"] as const;
export type InvestorHoldReasonCode = (typeof INVESTOR_HOLD_REASONS)[number];

const TEXT: Record<InvestorHoldReasonCode, string> = {
  bank_details_being_checked: "We are checking your bank details before we send this.",
  documents_needed: "We need a document from you before we can send this. Please contact support and we will tell you what we need.",
  compliance_review: "This is being reviewed before we can send it. We will be in touch if we need anything from you.",
  other: "We have paused this for now. Please contact support if you would like to know more.",
};

export function investorHoldText(reason: InvestorHoldReasonCode): string {
  return TEXT[reason];
}

/** The investor's message for a held record, or null when it is not held, was not held by a person, or carries no pick. */
export function investorHoldMessage(held: { status: string; heldInvestorReason: InvestorHoldReasonCode | null }): string | null {
  return held.status === "held" && held.heldInvestorReason ? TEXT[held.heldInvestorReason] : null;
}

/** What an agent sees for a held commission payment: the text of the reason an administrator picked, or null (not held, or held by the system). */
export function agentHoldMessage(held: { status: string; heldReason: string | null; heldAgentReason: InvestorHoldReasonCode | null }): string | null {
  return held.status === "held" && held.heldReason === "admin_hold" && held.heldAgentReason ? TEXT[held.heldAgentReason] : null;
}

export const investorHoldReasonField = z.enum(INVESTOR_HOLD_REASONS).meta({
  description: `What the investor is told about this hold, picked from a fixed list. ${INVESTOR_HOLD_REASONS.map((r) => `${r} = "${TEXT[r]}"`).join("; ")}. The note is for staff only and is never shown to the investor.`,
});
