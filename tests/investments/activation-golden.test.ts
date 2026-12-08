import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../../src/lib/prisma";
import { createTestInvestment } from "../factories/investments";
import { createReturnsPackage } from "../factories/returns";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, deliverDeposit } from "../factories/refunds";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createAgent, seedTiers } from "../factories/agents";

/**
 * The golden baseline of a SINGLE investment's money flow, recorded from the code as it stood before pooled investments touched
 * investments/activation.ts. Each scenario funds an investment the real way (a signed deposit through the webhook), has a second admin
 * activate it, and writes down everything the money flow leaves behind: every ledger transaction (type, key, remarks, source) with its
 * postings, the status events, the approval request, the allocation snapshot and the notices sent. Ids are replaced by stable tokens.
 *
 * The comparison is exact, so any change to how a non-pooled investment is funded or activated fails here. To re-record after a change that
 * is meant to alter it: UPDATE_GOLDEN=1 npx vitest run tests/investments/activation-golden.test.ts (and say so in the review).
 */

const FIXTURE = join(__dirname, "..", "fixtures", "activation-golden.json");

interface Scenario {
  name: string;
  principal: string;
  deposits: number[];
  /** The investment carries an agent: the commission (Slice 6) is part of what it leaves behind. The four scenarios without one are unchanged. */
  agent?: boolean;
}
const SCENARIOS: Scenario[] = [
  { name: "exact deposit", principal: "50000.00", deposits: [50000] },
  { name: "short by 50, absorbed by the company", principal: "50000.00", deposits: [49950] },
  { name: "overpaid by 500, excess set aside", principal: "50000.00", deposits: [50500] },
  { name: "short by 2000, then topped up", principal: "50000.00", deposits: [48000, 2000] },
  // Recorded with the commission slice: an investment that carries an agent and is large enough to earn a commission.
  { name: "exact deposit, introduced by an agent (commission accrued)", principal: "300000.00", deposits: [300000], agent: true },
];

async function record(scenario: Scenario) {
  const { pkg, categories } = await createReturnsPackage({ weights: ["0.6000", "0.4000"] });
  const investor = await createInvestorWithPayoutAccount({ fullName: "Golden Investor" });
  const agent = scenario.agent ? await createAgent({ name: "Golden Agent" }) : null;
  if (agent) await seedTiers();
  const created = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: scenario.principal, status: "pending_funding", agentId: agent?.agent.id ?? null });
  await prisma.investment.update({ where: { id: created.id }, data: { payoutFrequency: "quarterly" } });

  const payments: string[] = [];
  for (const amount of scenario.deposits) {
    const { depositId } = await deliverDeposit({ amount, reference: created.internalRef, payerName: "Golden Investor" });
    payments.push(depositId);
  }
  const pending = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: created.id, status: "pending" } });
  const activator = await createAdminWith(["admin"]);
  const res = await approveRequest(activator, pending.id);
  if (res.status !== 200) throw new Error(`activation failed: ${res.status} ${JSON.stringify(res.body)}`);

  // Stable tokens for every id that appears.
  const tokens = new Map<string, string>();
  tokens.set(created.id, "<INV>");
  tokens.set(investor.investorProfile.id, "<INVESTOR>");
  categories.forEach((c, i) => tokens.set(c.id, `<CAT${i + 1}>`));
  const payRows = await prisma.paymentTransaction.findMany({ where: { airwallexRef: { in: payments } } });
  payments.forEach((ref, i) => {
    const row = payRows.find((p) => p.airwallexRef === ref)!;
    tokens.set(row.id, `<PAY${i + 1}>`);
  });
  const recRows = await prisma.reconciliation.findMany({ where: { paymentTransactionId: { in: payRows.map((p) => p.id) } } });
  recRows.forEach((r) => tokens.set(r.id, `<REC${payRows.findIndex((p) => p.id === r.paymentTransactionId) + 1}>`));
  tokens.set(pending.id, "<APPROVAL>");
  const scrub = (text: string | null) => {
    if (text === null) return null;
    let out = text.split(created.internalRef).join("<REF>");
    for (const [id, token] of tokens) out = out.split(id).join(token);
    if (agent) out = out.split(agent.agent.agentCode).join("<AGENT_CODE>");
    return out.replace(/BX-RFID-\d{6}/g, "<RFID>");
  };

  // The commission, when there is one: its accrual is a ledger transaction sourced to the commission itself.
  const commission = agent ? await prisma.commission.findUnique({ where: { investmentId: created.id } }) : null;
  if (agent) tokens.set(agent.agent.id, "<AGENT>");
  if (commission) tokens.set(commission.id, "<COMMISSION>");
  const sourceIds = [created.id, ...recRows.map((r) => r.id), ...(commission ? [commission.id] : [])];
  const txs = await prisma.ledgerTransaction.findMany({
    where: { sourceId: { in: sourceIds } },
    include: { postings: { include: { account: true } } },
  });
  const ledger = txs
    .map((t) => ({
      type: t.type,
      sourceType: t.sourceType,
      source: scrub(t.sourceId),
      reference: scrub(t.reference),
      key: scrub(t.idempotencyKey),
      remarks: scrub(t.remarks),
      postings: t.postings
        .map((p) => ({
          owner: p.account.ownerType === "platform" ? "platform" : `${p.account.ownerType}:${scrub(p.account.ownerId)}`,
          account: p.account.accountType,
          direction: p.direction,
          amount: p.amount.toFixed(2),
        }))
        .sort((a, b) => `${a.owner}|${a.account}|${a.direction}|${a.amount}`.localeCompare(`${b.owner}|${b.account}|${b.direction}|${b.amount}`)),
    }))
    .sort((a, b) => `${a.type}|${a.key}`.localeCompare(`${b.type}|${b.key}`));

  const events = await prisma.investmentEvent.findMany({ where: { investmentId: created.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: created.id }, include: { allocations: true } });
  const approval = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } });
  const notifications = await prisma.notification.findMany({ where: { userId: investor.user.id } });
  const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investor.investorProfile.id } });
  const balances = await prisma.ledgerAccount.findMany({ where: { ownerId: { in: [investor.investorProfile.id, ...categories.map((c) => c.id), ...(agent ? [agent.agent.id] : [])] } } });
  const share = agent ? await prisma.ledgerAccount.findFirst({ where: { ownerType: "platform", accountType: "bricketx_share" } }) : null;
  const assessment = agent ? await prisma.commissionAssessment.findUnique({ where: { investmentId: created.id } }) : null;
  const agentView = agent
    ? {
        commission: commission
          ? {
              status: commission.status,
              rate: commission.rate.toFixed(2),
              base: commission.baseAmount.toFixed(2),
              amount: commission.amount.toFixed(2),
              tierMin: commission.tierMinAmount.toFixed(2),
              payableFromIsStart: commission.payableFrom.getTime() === investment.startDate!.getTime(),
              clawbackUntilIsOneYearOn: commission.clawbackUntil.getUTCFullYear() === investment.startDate!.getUTCFullYear() + 1 && commission.clawbackUntil.getUTCMonth() === investment.startDate!.getUTCMonth(),
              events: (await prisma.commissionEvent.findMany({ where: { commissionId: commission.id }, orderBy: { createdAt: "asc" } })).map((e) => `${e.type}:${e.toStatus}:${e.actorKind}`),
            }
          : null,
        assessment: assessment ? { outcome: assessment.outcome, before: assessment.runningTotalBefore.toFixed(2), after: assessment.runningTotalAfter.toFixed(2), counts: assessment.countsTowardTotal } : null,
        notices: (await prisma.notification.findMany({ where: { userId: agent.user.id } })).map((n) => `${n.type}/${n.channel}`).sort(),
        bricketxShare: share?.balance.toFixed(2) ?? null,
      }
    : undefined;

  await expectLedgerConsistent();

  return {
    scenario: scenario.name,
    ledger,
    events: events.map((e) => ({ type: e.type, from: e.fromStatus, to: e.toStatus, actorKind: e.actorKind, metadata: JSON.parse(scrub(JSON.stringify(e.metadata))!) })),
    investment: {
      status: investment.status,
      principal: investment.principal.toFixed(2),
      amountReceived: investment.amountReceived?.toFixed(2) ?? null,
      tenureYearsFromStartToMaturity: investment.startDate && investment.maturityDate ? investment.maturityDate.getUTCFullYear() - investment.startDate.getUTCFullYear() : null,
      lockInEqualsMaturity: investment.lockInEnd?.getTime() === investment.maturityDate?.getTime(),
      allocations: investment.allocations.map((a) => `${scrub(a.categoryId)}=${a.weight.toFixed(4)}`).sort(),
    },
    approval: { entityType: approval.entityType, action: approval.action, status: approval.status, requestedAmount: approval.requestedAmount?.toFixed(2) ?? null, directBySuperAdmin: approval.directBySuperAdmin },
    investorNotices: notifications.map((n) => `${n.type}/${n.channel}`).sort(),
    rfidAssigned: /^BX-RFID-\d{6}$/.test(profile.investorRfid ?? ""),
    premium: profile.isPremium,
    balances: balances.map((b) => `${b.ownerType}:${scrub(b.ownerId)}:${b.accountType}=${b.balance.toFixed(2)}`).sort(),
    ...(agentView ? { agent: agentView } : {}),
  };
}

describe("single-investment funding and activation: golden baseline", () => {
  it.each(SCENARIOS.map((s) => [s.name, s] as const))("%s leaves exactly the recorded trail", async (_name, scenario) => {
    const actual = await record(scenario);
    if (process.env.UPDATE_GOLDEN === "1") {
      const all = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, "utf8")) : {};
      all[scenario.name] = actual;
      writeFileSync(FIXTURE, `${JSON.stringify(Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
      return;
    }
    const golden = JSON.parse(readFileSync(FIXTURE, "utf8"));
    expect(golden[scenario.name], "this scenario has no recorded baseline").toBeDefined();
    expect(JSON.parse(JSON.stringify(actual))).toEqual(golden[scenario.name]);
    // The baseline is not vacuous: money really moved.
    expect(actual.ledger.some((t) => t.type === "investment_activation")).toBe(true);
  });
});
