import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createUser } from "./users";
import { createTestTemplate } from "./esign";
import { ensureKycProfile } from "./kyc";
import { approveRequest, createAdminWith, createFundedInvestment, createInvestorWithPayoutAccount, createPendingFundingInvestment, type TestAdmin } from "./refunds";

/** Activates a funded investment the real way: its pending activation approval, decided by a different admin. */
export async function activateFunded(investmentId: string, checker?: TestAdmin) {
  const approval = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investmentId, status: "pending" } });
  const admin = checker ?? (await createAdminWith(["admin"]));
  const res = await approveRequest(admin, approval.id);
  if (res.status !== 200) throw new Error(`activation failed: ${res.status} ${JSON.stringify(res.body)}`);
  return prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
}

/** A funded investment taken all the way to active. */
export async function createActiveInvestment(options: { principal?: string; fullName?: string } = {}) {
  const funded = await createFundedInvestment({ principal: options.principal, fullName: options.fullName });
  const investment = await activateFunded(funded.investment.id);
  return { ...funded, investment };
}

/** An investment waiting for its payment whose agreement was signed `daysAgo` days ago. */
export async function createWaitingInvestment(options: { daysAgo: number; principal?: string; declared?: boolean; fullName?: string }) {
  const investor = await createInvestorWithPayoutAccount({ fullName: options.fullName });
  const investment = await createPendingFundingInvestment(investor.investorProfile.id, options.principal ?? "50000.00");
  const template = await createTestTemplate();
  await prisma.esignEnvelope.create({
    data: {
      templateId: template.id,
      investmentId: investment.id,
      status: "completed",
      finalPdfUrl: `esign/signed/test-${investment.id}.pdf`,
      documentHash: "hash",
      completedDate: new Date(Date.now() - options.daysAgo * 24 * 60 * 60 * 1000 - 60_000),
      createdAt: new Date(),
    },
  });
  const updated = options.declared
    ? await prisma.investment.update({ where: { id: investment.id }, data: { paymentSentAt: new Date() } })
    : investment;
  return { ...investor, investment: updated };
}

/** An investor with a KYC case in the given status. */
export async function createInvestorWithKyc(status: "draft" | "submitted" | "under_review" | "more_info_requested" | "approved" | "rejected", overrides: { fullName?: string; email?: string } = {}) {
  const base = await createUser({ fullName: overrides.fullName, email: overrides.email });
  const kyc = await ensureKycProfile(base.investorProfile.id, { status, kycType: "individual", submittedAt: status === "draft" ? null : new Date() });
  return { ...base, kyc };
}

/** GET with a link the dashboard returned, exactly as a client would follow it. */
export function followLink(admin: TestAdmin, link: { path: string; query: Record<string, string> }) {
  return request(app).get(link.path).query(link.query).set(admin.headers);
}

/** The number of rows a list response says it has, whatever that list's shape. */
export function listSize(body: Record<string, unknown>): number {
  if (typeof body.total === "number") return body.total;
  if (Array.isArray(body.approvalRequests)) return body.approvalRequests.length;
  const counts = body.counts as { total?: number } | undefined;
  if (counts && typeof counts.total === "number") return counts.total;
  throw new Error(`cannot tell how many rows this response has: ${Object.keys(body).join(", ")}`);
}
