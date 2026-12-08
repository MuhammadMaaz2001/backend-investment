import { prisma } from "../../src/lib/prisma";
import { createTestInvestment } from "./investments";
import { createReturnsPackage } from "./returns";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, deliverDeposit } from "./refunds";

/**
 * An investment funded and activated the REAL way: a signed deposit through the webhook route, then the activation
 * approval decided by a different admin. So its ledger carries a real `deposit_received` and `investment_activation` (and
 * `shortfall_absorbed` or an overpayment's suspense hold when the deposit differs from the principal), and its allocation
 * snapshot is the package's mix at that moment. `weights` makes a package across several categories.
 */
export async function createRealActivatedInvestment(
  options: {
    weights?: string[];
    principal?: string;
    amount?: number;
    fullName?: string;
    roi?: { roiMin: string; roiMax: string };
    /** The agent the investment is attributed to (frozen at commit in the real flow). */
    agentId?: string;
    /** Another investment for an investor and package that already exist (a second investment under the same agent). */
    existing?: { investor: Awaited<ReturnType<typeof createInvestorWithPayoutAccount>>; pkg: Awaited<ReturnType<typeof createReturnsPackage>>["pkg"]; categories: Awaited<ReturnType<typeof createReturnsPackage>>["categories"] };
  } = {},
) {
  const { pkg, categories } = options.existing ?? (await createReturnsPackage({ weights: options.weights, roi: options.roi }));
  const investor = options.existing?.investor ?? (await createInvestorWithPayoutAccount({ fullName: options.fullName }));
  const principal = options.principal ?? "50000.00";
  const created = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal, status: "pending_funding", agentId: options.agentId ?? null });
  await prisma.investment.update({ where: { id: created.id }, data: { payoutFrequency: "quarterly" } });
  const { depositId } = await deliverDeposit({ amount: options.amount ?? Number(principal), reference: created.internalRef, payerName: investor.investorProfile.fullName });
  const request = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: created.id, status: "pending" } });
  const activator = await createAdminWith(["admin"]);
  const res = await approveRequest(activator, request.id);
  if (res.status !== 200) throw new Error(`activation failed: ${res.status} ${JSON.stringify(res.body)}`);
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: created.id } });
  return { ...investor, investment, pkg, categories, depositId, activator };
}
