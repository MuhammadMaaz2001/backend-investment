import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { addDays, isoDay } from "../../payouts/cadence";
import { longDate, usd } from "../../statements/document";
import { derivePipeline, PIPELINE_STAGES } from "../../agents/pipeline";
import { money } from "../ledgerAsOf";
import { plainWords, yesNo } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Agent performance report: per agent, the investors linked to them (at the period's end, new, moved away), where those investors stand now, the
 * capital activated through them in the period, the capital counting toward their total at the period's end (less what early-exited inside its
 * clawback period, the commission rule), reinvestments, commission recorded, paid and taken back (as the commission report counts them), and their
 * latest capability review. The PDF has totals per agent only. Names, agent codes, RFIDs and countries; never an email, a phone, a bank detail, a
 * licence number or a note.
 */

const ZERO = new Prisma.Decimal(0);
type AssessmentRules = { clawbackUntil?: string };

export async function generateAgentPerformance(period: ReportPeriod): Promise<GeneratedReport> {
  const endExclusive = addDays(period.end, 1);
  const within = { gte: period.start, lt: endExclusive };
  const endDay = isoDay(period.end);

  const [agents, links, assessments, recorded, paid, clawed, capability] = await Promise.all([
    prisma.agentProfile.findMany({
      select: {
        id: true,
        agentCode: true,
        lapsedAt: true,
        lapseReason: true,
        licenceAuthority: true,
        licenceExpiresOn: true,
        user: { select: { displayName: true, status: true } },
        referredInvestors: {
          select: { id: true, fullName: true, investorRfid: true, country: true, user: { select: { status: true } }, kycProfile: { select: { status: true } }, investments: { select: { status: true } } },
        },
      },
      orderBy: { agentCode: "asc" },
    }),
    prisma.agentReferralLink.findMany({
      where: { status: { in: ["approved", "superseded"] }, effectiveFrom: { lte: period.end } },
      select: { investorId: true, agentId: true, previousAgentId: true, effectiveFrom: true },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }],
    }),
    prisma.commissionAssessment.findMany({
      where: { assessedAt: { lt: endExclusive } },
      select: { agentId: true, investorId: true, outcome: true, baseAmount: true, countsTowardTotal: true, rules: true, assessedAt: true, investment: { select: { originalMaturityDate: true, maturityDate: true } } },
    }),
    prisma.commission.findMany({ where: { createdAt: within }, select: { agentId: true, amount: true } }),
    prisma.commission.findMany({ where: { paidAt: within }, select: { agentId: true, amount: true } }),
    prisma.commission.findMany({ where: { clawedBackAt: within }, select: { agentId: true, amount: true } }),
    prisma.agentCapabilityPeriod.findMany({ where: { periodEnd: { lte: period.end } }, orderBy: [{ periodEnd: "asc" }] }),
  ]);

  // The link in force at the period's end, per investor (the latest wins); an investor with no link at all is read from their profile.
  const linkAtEnd = new Map<string, { agentId: string | null; since: Date }>();
  for (const l of links) linkAtEnd.set(l.investorId, { agentId: l.agentId, since: l.effectiveFrom });
  const linkedInvestors = (agentId: string, referred: { id: string }[]) => {
    const ids = new Set<string>();
    for (const [investorId, l] of linkAtEnd) if (l.agentId === agentId) ids.add(investorId);
    for (const r of referred) if (!linkAtEnd.has(r.id)) ids.add(r.id);
    return ids;
  };
  const investorNames = new Map((await prisma.investorProfile.findMany({ where: { id: { in: [...new Set([...links.map((l) => l.investorId), ...assessments.map((a) => a.investorId)])] } }, select: { id: true, fullName: true, investorRfid: true, country: true } })).map((i) => [i.id, i]));

  const exitedInsideClawback = (a: (typeof assessments)[number]) => {
    const until = (a.rules as AssessmentRules | null)?.clawbackUntil;
    const exitDay = a.investment.maturityDate ? isoDay(a.investment.maturityDate) : null;
    return a.investment.originalMaturityDate !== null && exitDay !== null && until !== undefined && exitDay <= until && exitDay <= endDay ? exitDay : null;
  };
  const sumOf = (rows: { agentId: string; amount: Prisma.Decimal }[], agentId: string) => rows.filter((r) => r.agentId === agentId).reduce((t, r) => t.plus(r.amount), ZERO);

  const perAgent = agents.map((agent) => {
    const linked = linkedInvestors(agent.id, agent.referredInvestors);
    const mine = assessments.filter((a) => a.agentId === agent.id);
    const inPeriod = mine.filter((a) => a.assessedAt >= period.start);
    const activated = inPeriod.filter((a) => a.outcome !== "reinvestment");
    const reinvested = inPeriod.filter((a) => a.outcome === "reinvestment");
    const counting = mine.filter((a) => a.countsTowardTotal && !exitedInsideClawback(a));
    const earlyExits = mine.filter((a) => {
      const day = exitedInsideClawback(a);
      return day !== null && day >= isoDay(period.start);
    });
    const pipeline = new Map<string, number>(PIPELINE_STAGES.map((s) => [s, 0]));
    let kycRejected = 0;
    let closed = 0;
    for (const inv of agent.referredInvestors) {
      const p = derivePipeline({ kycStatus: inv.kycProfile?.status, userStatus: inv.user.status, investmentStatuses: inv.investments.map((i) => i.status) });
      pipeline.set(p.stage, (pipeline.get(p.stage) ?? 0) + 1);
      if (p.flags.kycRejected) kycRejected += 1;
      if (p.flags.accountClosed) closed += 1;
    }
    const latest = capability.filter((c) => c.agentId === agent.id).at(-1);
    return {
      agent,
      linked,
      activated,
      row: {
        code: agent.agentCode,
        name: agent.user.displayName ?? "",
        status: plainWords(agent.user.status),
        lapsed: yesNo(agent.lapsedAt !== null),
        lapseReason: plainWords(agent.lapseReason),
        lapsedSince: agent.lapsedAt,
        licenceAuthority: agent.licenceAuthority ?? "",
        licenceExpires: agent.licenceExpiresOn,
        linkedAtEnd: linked.size,
        newlyLinked: links.filter((l) => l.agentId === agent.id && l.effectiveFrom >= period.start).length,
        movedAway: links.filter((l) => l.previousAgentId === agent.id && l.effectiveFrom >= period.start).length,
        ...Object.fromEntries(PIPELINE_STAGES.map((s) => [`stage_${s}`, pipeline.get(s) ?? 0])),
        kycRejected,
        closed,
        activatedCount: activated.length,
        activatedCapital: money(activated.reduce((t, a) => t.plus(a.baseAmount), ZERO)),
        countingCapital: money(counting.reduce((t, a) => t.plus(a.baseAmount), ZERO)),
        reinvestCount: reinvested.length,
        reinvestCapital: money(reinvested.reduce((t, a) => t.plus(a.baseAmount), ZERO)),
        earlyExits: earlyExits.length,
        recorded: money(sumOf(recorded, agent.id)),
        paid: money(sumOf(paid, agent.id)),
        clawed: money(sumOf(clawed, agent.id)),
        capabilityStart: latest?.periodStart ?? null,
        capabilityEnd: latest?.periodEnd ?? null,
        eligibleInvestors: latest?.eligibleInvestors ?? null,
        clearedCapital: latest ? money(latest.clearedCapital) : null,
        targetInvestors: latest?.targetInvestors ?? null,
        targetCapital: latest?.targetClearedCapital ? money(latest.targetClearedCapital) : null,
        met: latest ? yesNo(latest.met) : "",
      },
    };
  });

  const investorRows = perAgent.flatMap(({ agent, linked, activated }) => {
    const stageOf = new Map(agent.referredInvestors.map((i) => [i.id, derivePipeline({ kycStatus: i.kycProfile?.status, userStatus: i.user.status, investmentStatuses: i.investments.map((x) => x.status) }).stage]));
    const ids = new Set([...linked, ...activated.map((a) => a.investorId)]);
    return [...ids].map((id) => {
      const info = investorNames.get(id) ?? agent.referredInvestors.find((i) => i.id === id);
      return {
        code: agent.agentCode,
        investor: info?.fullName ?? "",
        rfid: info?.investorRfid ?? "",
        country: info?.country ?? "",
        stage: plainWords(stageOf.get(id) ?? null),
        linkedSince: linked.has(id) ? (linkAtEnd.get(id)?.since ?? null) : null,
        activated: money(activated.filter((a) => a.investorId === id).reduce((t, a) => t.plus(a.baseAmount), ZERO)),
      };
    });
  });

  const total = (key: "activatedCapital" | "recorded" | "paid" | "clawed") => perAgent.reduce((t, a) => t.plus(a.row[key]), ZERO);
  const shown = perAgent.filter((a) => a.row.linkedAtEnd > 0 || a.row.activatedCount > 0 || a.row.recorded !== 0 || a.row.paid !== 0 || a.row.clawed !== 0);

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Count", key: "count", kind: "int" },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${endDay}`, count: null, amount: null },
          { measure: "Agents", count: agents.length, amount: null },
          { measure: "Of those, lapsed now", count: agents.filter((a) => a.lapsedAt).length, amount: null },
          { measure: "Investors linked to an agent at the end of the period", count: perAgent.reduce((n, a) => n + a.row.linkedAtEnd, 0), amount: null },
          { measure: "Investments activated through agents in the period", count: perAgent.reduce((n, a) => n + a.row.activatedCount, 0), amount: money(total("activatedCapital")) },
          { measure: "Commission recorded in the period", count: null, amount: money(total("recorded")) },
          { measure: "Commission paid in the period", count: null, amount: money(total("paid")) },
          { measure: "Commission taken back in the period", count: null, amount: money(total("clawed")) },
        ],
      },
      {
        name: "By agent",
        columns: [
          { header: "Agent code", key: "code", kind: "text", width: 14 },
          { header: "Agent", key: "name", kind: "text", width: 28 },
          { header: "Account status now", key: "status", kind: "text", width: 14 },
          { header: "Lapsed now", key: "lapsed", kind: "text", width: 10 },
          { header: "Lapse reason", key: "lapseReason", kind: "text", width: 22 },
          { header: "Lapsed since", key: "lapsedSince", kind: "date" },
          { header: "Licence authority", key: "licenceAuthority", kind: "text", width: 22 },
          { header: "Licence expires on", key: "licenceExpires", kind: "date" },
          { header: "Investors linked at period end", key: "linkedAtEnd", kind: "int" },
          { header: "Newly linked in the period", key: "newlyLinked", kind: "int" },
          { header: "Moved to another agent in the period", key: "movedAway", kind: "int" },
          ...PIPELINE_STAGES.map((s) => ({ header: `Pipeline now: ${plainWords(s).replace("Kyc", "KYC")}`, key: `stage_${s}`, kind: "int" as const })),
          { header: "KYC rejected now", key: "kycRejected", kind: "int" },
          { header: "Account closed now", key: "closed", kind: "int" },
          { header: "Investments activated in the period", key: "activatedCount", kind: "int" },
          { header: "Capital activated in the period", key: "activatedCapital", kind: "money" },
          { header: "Capital counting toward the total at period end", key: "countingCapital", kind: "money" },
          { header: "Reinvestments in the period", key: "reinvestCount", kind: "int" },
          { header: "Capital reinvested (earns nothing)", key: "reinvestCapital", kind: "money" },
          { header: "Early exits inside the clawback period", key: "earlyExits", kind: "int" },
          { header: "Commission recorded", key: "recorded", kind: "money" },
          { header: "Commission paid", key: "paid", kind: "money" },
          { header: "Commission taken back", key: "clawed", kind: "money" },
          { header: "Latest capability review from", key: "capabilityStart", kind: "date" },
          { header: "Latest capability review to", key: "capabilityEnd", kind: "date" },
          { header: "Eligible investors", key: "eligibleInvestors", kind: "int" },
          { header: "Cleared capital", key: "clearedCapital", kind: "money" },
          { header: "Target investors", key: "targetInvestors", kind: "int" },
          { header: "Target cleared capital", key: "targetCapital", kind: "money" },
          { header: "Target met", key: "met", kind: "text", width: 10 },
        ],
        rows: perAgent.map((a) => a.row),
      },
      {
        name: "Investors",
        detail: true,
        columns: [
          { header: "Agent code", key: "code", kind: "text", width: 14 },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Country", key: "country", kind: "text", width: 10 },
          { header: "Stage now", key: "stage", kind: "text", width: 18 },
          { header: "Linked since", key: "linkedSince", kind: "date" },
          { header: "Capital activated in the period", key: "activated", kind: "money" },
        ],
        rows: investorRows,
      },
    ],
    pdf: {
      title: "Agent Performance Report",
      subject: `Agent performance report ${isoDay(period.start)} to ${endDay}`,
      intro: `Agent performance from ${longDate(period.start)} to ${longDate(period.end)} (UTC). All amounts are in USD.`,
      details: [
        { label: "Period", value: `${longDate(period.start)} to ${longDate(period.end)}` },
        { label: "Agents", value: String(agents.length) },
        { label: "Capital activated through agents", value: usd(total("activatedCapital")) },
        { label: "Commission recorded", value: usd(total("recorded")) },
        { label: "Commission paid", value: usd(total("paid")), bold: true },
      ],
      sections: [
        {
          kind: "table",
          heading: "By agent",
          columns: [{ title: "Agent", width: 34 }, { title: "Investors", width: 14, align: "right" }, { title: "Activated", width: 26, align: "right" }, { title: "Commission recorded", width: 26, align: "right" }],
          rows: shown.map((a) => ({ cells: [`${a.row.code} ${a.row.name}`.trim(), String(a.row.linkedAtEnd), usd(new Prisma.Decimal(a.row.activatedCapital)), usd(new Prisma.Decimal(a.row.recorded))] })),
          emptyText: "No agent introduced or activated anything in the period.",
        },
      ],
      notes: ["Investor-level detail, the pipeline and the capability reviews are in the Excel file."],
      supportEmail: env.SUPPORT_EMAIL,
    },
  };
}
