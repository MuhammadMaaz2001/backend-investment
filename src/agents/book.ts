import { Prisma } from "../generated/prisma/client";
import { investorCountry } from "../lib/country";
import { prisma } from "../lib/prisma";
import { derivePipeline, PIPELINE_STAGES, type PipelineStage } from "./pipeline";

/**
 * An agent's book: the investors currently linked to them (investor_profiles.referred_by_agent_id), each with the stage derived from their KYC
 * case and investments (pipeline.ts). One loader serves the admin's view of an agent and the agent's own portal; each shapes the rows for
 * its own audience (the agent sees name, country and stage only, never an email, an RFID or a figure of the investor's).
 */

type Db = Prisma.TransactionClient | typeof prisma;
const ZERO = new Prisma.Decimal(0);

export interface BookRow {
  investorId: string;
  fullName: string;
  email: string;
  rfid: string | null;
  country: string | null;
  stage: PipelineStage;
  flags: { kycRejected: boolean; accountClosed: boolean };
  linkedSince: Date | null;
  /** Principal of the investor's investments under this agent that are active or matured now (admin audience only). */
  activeCapital: Prisma.Decimal;
}

export async function loadBook(db: Db, agentId: string, filter: { stage?: PipelineStage; search?: string } = {}): Promise<BookRow[]> {
  const search = filter.search ? filter.search.toLowerCase() : null;
  const investors = await db.investorProfile.findMany({
    where: { referredByAgentId: agentId },
    select: {
      id: true,
      fullName: true,
      country: true,
      investorRfid: true,
      user: { select: { email: true, status: true } },
      kycProfile: { select: { status: true, countryOfResidence: true } },
      investments: { select: { status: true, principal: true, agentId: true } },
      referralLinks: { where: { agentId, status: "approved", appliedAt: { not: null } }, select: { appliedAt: true }, orderBy: { appliedAt: "desc" }, take: 1 },
    },
    orderBy: { createdAt: "asc" },
  });
  const rows: BookRow[] = [];
  for (const i of investors) {
    if (search && !`${i.fullName} ${i.user.email} ${i.investorRfid ?? ""}`.toLowerCase().includes(search)) continue;
    const p = derivePipeline({ kycStatus: i.kycProfile?.status, userStatus: i.user.status, investmentStatuses: i.investments.map((x) => x.status) });
    if (filter.stage && p.stage !== filter.stage) continue;
    rows.push({
      investorId: i.id,
      fullName: i.fullName,
      email: i.user.email,
      rfid: i.investorRfid,
      country: investorCountry(i.kycProfile?.countryOfResidence, i.country),
      stage: p.stage,
      flags: p.flags,
      linkedSince: i.referralLinks[0]?.appliedAt ?? null,
      activeCapital: i.investments.filter((x) => x.agentId === agentId && (x.status === "active" || x.status === "matured")).reduce((t, x) => t.plus(x.principal), ZERO),
    });
  }
  return rows;
}

export function stageCounts(rows: Pick<BookRow, "stage">[]): Record<PipelineStage, number> {
  const out = Object.fromEntries(PIPELINE_STAGES.map((s) => [s, 0])) as Record<PipelineStage, number>;
  for (const r of rows) out[r.stage] += 1;
  return out;
}

export function paginate<T>(rows: T[], page: number, pageSize: number): { items: T[]; total: number; page: number; pageSize: number } {
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize };
}
