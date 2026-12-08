import { Prisma } from "../generated/prisma/client";
import type { InvestmentStatus } from "../generated/prisma/client";
import { POOL_MAX_MEMBERS, POOL_MAX_MEMBERS_SUPER_ADMIN, POOL_MIN_MEMBERS, POOL_MIN_TOTAL_USD } from "../config/constants";
import { BRAND } from "../config/brand";

/**
 * The rules of a pool, as pure functions (no database), so the service and the tests read the same ones. Every message is written for the
 * administrator who reads it. Two of these rules are working rules until management confirms them and are deliberately the service's alone
 * (nothing in the database enforces them): a pool's members share a lock-in period, and the member count.
 */

/** An investment can be put in a pool from signing until its money is in and the pool is ready: never a draft, never one already activated or closed. */
export const POOLABLE_STATUSES: InvestmentStatus[] = ["docs_signed", "pending_funding", "funding_received", "funding_shortfall"];

const STATUS_WORDS: Partial<Record<InvestmentStatus, string>> = {
  draft: "not signed yet",
  pending_approval: "already waiting for an activation approval",
  active: "already active",
  matured: "already matured",
  withdrawn: "already closed",
  cancelled: "cancelled",
  funding_reversed: "had its payment returned by the bank",
};

export interface PoolMemberFacts {
  id: string;
  internalRef: string;
  investorId: string;
  investorName: string;
  packageId: string;
  chosenTenureYears: number | null;
  principal: Prisma.Decimal;
  amountReceived: Prisma.Decimal | null;
  status: InvestmentStatus;
}

export interface PoolFacts {
  id: string;
  internalRef: string;
  packageId: string;
  chosenTenureYears: number | null;
  status: string;
}

/** The pool's total must reach the larger of the platform's $50,000 and the package's own minimum. */
export function requiredPoolTotal(packageMinInvestment: Prisma.Decimal): Prisma.Decimal {
  const platform = new Prisma.Decimal(POOL_MIN_TOTAL_USD);
  return packageMinInvestment.gt(platform) ? packageMinInvestment : platform;
}

export function totalPrincipal(members: { principal: Prisma.Decimal }[]): Prisma.Decimal {
  return members.reduce((sum, m) => sum.plus(m.principal), new Prisma.Decimal(0));
}

/** Three members at most, four only when the super admin is the one acting. */
export function maxMembersFor(actorRoles: string[]): number {
  return actorRoles.includes("super_admin") ? POOL_MAX_MEMBERS_SUPER_ADMIN : POOL_MAX_MEMBERS;
}

export function memberCountMessage(actorRoles: string[]): string {
  return actorRoles.includes("super_admin")
    ? `A pool holds at most ${POOL_MAX_MEMBERS_SUPER_ADMIN} investments.`
    : `A pool holds at most ${POOL_MAX_MEMBERS} investments. Only the super admin can make it ${POOL_MAX_MEMBERS_SUPER_ADMIN}.`;
}

/** Why this investment cannot go in a pool at all (independent of which pool), or null. */
export function ineligibleReason(candidate: { internalRef: string; status: InvestmentStatus; poolingAcceptedAt: Date | null; poolId: string | null }, currentPoolRef?: string): string | null {
  if (candidate.poolId) return `Investment ${candidate.internalRef} is already in ${currentPoolRef ?? "another pool"}. Take it out of that pool first.`;
  if (!candidate.poolingAcceptedAt) return `Investment ${candidate.internalRef}'s investor has not agreed to be pooled, so it cannot join a pool.`;
  if (!POOLABLE_STATUSES.includes(candidate.status)) return `Investment ${candidate.internalRef} cannot join a pool: it is ${STATUS_WORDS[candidate.status] ?? "not in a state that can be pooled"}.`;
  return null;
}

/** Why `candidate` cannot sit with `existing` (the other members), or null. The package is also enforced by the database. */
export function compatibilityReason(
  poolPackage: { packageId: string; chosenTenureYears: number | null },
  candidate: Pick<PoolMemberFacts, "internalRef" | "packageId" | "chosenTenureYears" | "investorId" | "investorName">,
  existing: Pick<PoolMemberFacts, "investorId">[],
): string | null {
  if (candidate.packageId !== poolPackage.packageId) return `A pool holds one package only, and investment ${candidate.internalRef} is in a different one.`;
  // Working rule until management confirms: members of a Multi-Asset Fund pool share a lock-in period. A fixed package has one lock-in, so this only ever bites there.
  if ((candidate.chosenTenureYears ?? null) !== (poolPackage.chosenTenureYears ?? null)) {
    return `Every investment in a pool must have the same lock-in period, and investment ${candidate.internalRef} has a different one.`;
  }
  if (existing.some((m) => m.investorId === candidate.investorId)) return `${candidate.investorName} already has an investment in this pool. A pool needs different investors.`;
  return null;
}

export type BlockerKind = "too_few_members" | "member_waiting_for_payment" | "member_short" | "total_too_low" | "not_open";

export interface PoolBlocker {
  kind: BlockerKind;
  message: string;
  investmentId: string | null;
}

/**
 * What stops a pool being activated right now, in plain words (empty = ready). A member is funded when its money is in
 * (`funding_received`: any gap within what the company absorbs is fine, as for a single investment); one short by more than that (`funding_shortfall`)
 * holds the whole pool, and so does one whose money has not arrived.
 */
export function poolBlockers(pool: { status: string }, packageMinInvestment: Prisma.Decimal, members: PoolMemberFacts[]): PoolBlocker[] {
  const blockers: PoolBlocker[] = [];
  if (pool.status !== "forming") {
    blockers.push({ kind: "not_open", message: pool.status === "awaiting_approval" ? "The pool is already waiting for its activation approval." : pool.status === "active" ? "The pool is already active." : "The pool has been dissolved.", investmentId: null });
    return blockers;
  }
  if (members.length < POOL_MIN_MEMBERS) {
    blockers.push({ kind: "too_few_members", message: `A pool needs at least ${POOL_MIN_MEMBERS} investments. It has ${members.length}.`, investmentId: null });
  }
  for (const m of members) {
    if (m.status === "funding_shortfall") {
      blockers.push({ kind: "member_short", message: `Investment ${m.internalRef} is short of its agreed amount by more than ${BRAND.company} covers, which holds the whole pool. The investor must send the difference, or the investment must be replaced.`, investmentId: m.id });
    } else if (m.status !== "funding_received") {
      blockers.push({ kind: "member_waiting_for_payment", message: `Investment ${m.internalRef} is still waiting for its payment.`, investmentId: m.id });
    }
  }
  const required = requiredPoolTotal(packageMinInvestment);
  const total = totalPrincipal(members);
  if (total.lt(required)) {
    blockers.push({ kind: "total_too_low", message: `The pool totals $${total.toFixed(2)} but must reach $${required.toFixed(2)}.`, investmentId: null });
  }
  return blockers;
}

/** A short deterministic summary of what the activation approval is about: the members and what each holds. Any change makes a pending request stale. */
export function poolFingerprint(pool: { status: string }, members: { id: string; status: string; principal: Prisma.Decimal; amountReceived: Prisma.Decimal | null }[]): string {
  const rows = [...members].sort((a, b) => a.id.localeCompare(b.id)).map((m) => `${m.id}:${m.status}:${m.principal.toFixed(2)}:${m.amountReceived?.toFixed(2) ?? "null"}`);
  return `${pool.status}|${rows.join(",")}`;
}

/** The label an ADMIN sees for a pooled investment whose money is in and whose pool has not been activated: "Funded - waiting for pool". Null otherwise. */
export function poolStatusLabel(investment: { status: InvestmentStatus; poolingAcceptedAt: Date | null }): string | null {
  return investment.status === "funding_received" && investment.poolingAcceptedAt !== null ? "Funded — waiting for pool" : null;
}
