import { settlePooledFunding } from "../pools/funding";
import { prisma } from "../lib/prisma";
import { Prisma, type Investment } from "../generated/prisma/client";
import { BadRequestError, ConflictError, NotFoundError, RefundInProgressError } from "../errors/AppError";
import { postTransaction, type PostingInput } from "../ledger/service";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import { splitAmountByWeight } from "../ledger/rounding";
import { approvalLedgerActors, type LedgerActors } from "../ledger/approvalActors";
import {
  registerApprovalAction,
  type ApprovalDb,
  type ApprovalExecutionContext,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "../approvals/registry";
import { raiseApprovalRequestInTx } from "../approvals/service";
import { LEGACY_FIRST_DEPOSIT_KEY, findLiveDepositReceived, nextDepositReceivedKey } from "./depositKeys";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import {
  PLATFORM_LEDGER_OWNER_ID,
  PREMIUM_INVESTOR_THRESHOLD_USD,
  REFUND_IN_PROGRESS_STATUSES,
  SHORT_DEPOSIT_ABSORB_LIMIT_USD,
} from "../config/constants";
import { evaluateFundingGap, fundingDifferenceView } from "./fundingGap";
import { InvestmentEventActor, actorFromCaller, approvalDeciderActor, transitionInvestment } from "./events";
import { ensureInvestorRfid } from "../investors/rfid";
import { assessAndAccrueInTx } from "../commissions/assess";
import { enqueueInvestmentCertificate } from "../jobs/statements";
import { assertMayActivateWhileRescreening } from "../kyc/rescreen";
import { BRAND } from "../config/brand";

// ==========================================================
// Slice 3, 6.9 "Investment activation" — see CLAUDE.md's activation entry for the full design
// writeup. Two pieces live here, together, since they're two ends of the same lifecycle step:
//
//   1. recordFundsReceived — the shared core that records a deposit's arrival: posts
//      deposit_received, moves the investment on, raises the "investment:activate" approval
//      request and moves it to pending_approval — all in ONE transaction. THIS IS NOW THE REAL
//      PATH (Slice 3, 6.7 "Airwallex inbound" — see CLAUDE.md's payments-webhook entry): the
//      real webhook (payments/service.ts) calls this exact function once it has verified an
//      Airwallex deposit.settled/balance.ga.top_up event and matched its reference to this
//      investment, passing SYSTEM_ACTOR_ID/["system"] as the maker (no logged-in human is behind
//      a webhook delivery — see config/constants.ts's SYSTEM_ACTOR_ID doc comment). The
//      dev/funds-received HTTP route (routes.ts, controller.ts) still exists and still calls
//      this SAME function — retained for local/manual testing without needing a live webhook or
//      ngrok tunnel, no longer the only way to reach this code.
//
//   2. The "investment:activate" approval action itself (registered at module load) — runs when
//      a different admin approves the request raised above. Deploys capital across categories,
//      locks the principal, snapshots the allocation mix, sets the lifecycle dates, flags
//      premium investors, and notifies the investor. See activateInvestment() below.
//
// ## Short deposits — SHORT_DEPOSIT_ABSORB_LIMIT_USD (see CLAUDE.md's short-deposit entry)
// An intermediary bank's charges along the way can mean less arrives than an investor committed
// and signed for. The investor's investment is always the amount they signed for — the company
// absorbs a shortfall up to SHORT_DEPOSIT_ABSORB_LIMIT_USD (a named, changeable business rule),
// deploying the full committed `principal` anyway. A larger shortfall BLOCKS activation entirely:
// recordFundsReceived still records the real deposit, but moves the investment to
// `funding_shortfall` instead of raising an approval. From there, a further deposit resolves it
// automatically — see applyShortfallTopUpInTx below and CLAUDE.md's shortfall-top-up entry — or
// an admin raises a refund instead. See activateInvestment()'s "shortfall_absorbed" top-up and
// its separate "bank_fee" transaction.
// ==========================================================

// Mirrors 6.8a's refund role rule exactly: finance_admin/admin/super_admin may raise; only admin
// or super_admin may approve — finance_admin can raise money movements but never approve them,
// same separation-of-duties reasoning as refunds. "system" (config/constants.ts's
// SYSTEM_ACTOR_ID) is the real Airwallex webhook raising this on its own initiative once a
// deposit is matched — not a real assignable user role (never in config/constants.ts's ROLES,
// never granted by real login/JWT issuance), added here alongside the human roles so the
// automated path is authorized the same way an admin's dev/funds-received call already was.
const ACTIVATION_RAISER_ROLES = ["finance_admin", "admin", "super_admin", "system"];
// Exported — the manual-reconciliation-match task reuses this exact list as "the same approver
// rule as activation" (payments/service.ts's "reconciliation:manual_match" action), rather than
// copying the two role strings a second place they could drift from this one.
export const ACTIVATION_APPROVER_ROLES = ["admin", "super_admin"];

function todayUtcDate(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addYearsUtc(date: Date, years: number): Date {
  const result = new Date(date);
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

async function computeActivationFingerprint(tx: Prisma.TransactionClient, investmentId: string): Promise<string> {
  const investment = await tx.investment.findUnique({
    where: { id: investmentId },
    // amountReceived, not principal — principal is fixed at signing and never changes again, so
    // fingerprinting on it would never catch anything; amountReceived is the value activation
    // actually deploys and the only one that could plausibly differ between raise and decide.
    select: { status: true, amountReceived: true },
  });
  return investment ? `${investment.status}:${investment.amountReceived?.toString() ?? "null"}` : "missing";
}

/** Who every one of these "investment:activate" requests concerns, for the Approval Center —
 * batched across the whole page. See registry.ts's doc comment on resolveSubjects. */
export async function resolveActivationSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const investments = await db.investment.findMany({
    where: { id: { in: entries.map((e) => e.entityId) } },
    include: { investor: { select: { fullName: true, investorRfid: true, user: { select: { email: true } } } }, package: { select: { name: true } } },
  });
  const byId = new Map(investments.map((i) => [i.id, i]));
  const result = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const investment = byId.get(entry.entityId);
    if (!investment) continue;
    result.set(entry.key, {
      investorId: investment.investorId,
      investorName: investment.investor.fullName,
      investorEmail: investment.investor.user.email,
      investorRfid: investment.investor.investorRfid,
      investmentId: investment.id,
      internalRef: investment.internalRef,
      packageName: investment.package.name,
      accountLast4: null,
      accountDetailsChangedAt: null,
      accountDetailsNote: null,
      accountChangedAfterRaised: null,
      amount: investment.principal.toFixed(2),
      currency: investment.currency,
    });
  }
  return result;
}

async function describeActivation(investmentId: string): Promise<Record<string, unknown> | null> {
  const investment = await prisma.investment.findUnique({
    where: { id: investmentId },
    include: { investor: { select: { fullName: true, user: { select: { email: true } } } }, package: { select: { name: true } } },
  });
  if (!investment) return null;
  return {
    investmentStatus: investment.status,
    internalRef: investment.internalRef,
    investorName: investment.investor.fullName,
    investorEmail: investment.investor.user.email,
    packageName: investment.package.name,
    principal: investment.principal.toFixed(2),
    amountReceived: investment.amountReceived ? investment.amountReceived.toFixed(2) : null,
    // Received minus the agreed amount, and whether it is short / exact / over, from the same judgement
    // activation makes (fundingGap.ts) - null until a deposit has been recorded.
    fundingGap: investment.amountReceived ? fundingDifferenceView(investment.principal, investment.amountReceived) : null,
    currency: investment.currency,
  };
}

/**
 * The "investment:activate" approval's execute() — runs inside decideApprovalRequest's own
 * transaction (approvals/service.ts), exactly once, only once enough approvals are in. See
 * registry.ts's doc comment: this does its OWN fresh precondition check against the entity's
 * current state rather than relying solely on the fingerprint guard, which is a best-effort net
 * computed at raise time, not a substitute for this.
 */
async function activateInvestment(
  tx: Prisma.TransactionClient,
  ctx: ApprovalExecutionContext,
): Promise<{ notificationIds?: string[]; afterCommit?: () => Promise<void> } | void> {
  const notificationIds: string[] = [];
  await activateInvestmentInTx(tx, ctx.entityId, ctx.requestId, notificationIds);
  // The investment confirmation is written by a background job once this has committed (never inside the activation).
  return { notificationIds, afterCommit: () => enqueueInvestmentCertificate(ctx.entityId) };
}

/**
 * Activates ONE investment inside the caller's transaction: the whole of what the "investment:activate" approval does, as a function of the
 * investment and the approval request that decided it. Exported so a pool's activation (pools/activation.ts) runs this exact body once per
 * member under its own approval - a pooled member's ledger postings, dates, RFID and notice are therefore the ones a single activation makes
 * (tests/investments/activation-golden.test.ts pins them). `notificationIds` collects the notices written, for the caller to dispatch after commit.
 */
export async function activateInvestmentInTx(tx: Prisma.TransactionClient, investmentId: string, requestId: string, notificationIds: string[]): Promise<void> {
  const investment = await tx.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");
  if (investment.status !== "pending_approval") {
    throw new ConflictError(
      "This investment is not awaiting activation, so it cannot be activated.",
    );
  }

  const pkg = await tx.package.findUniqueOrThrow({ where: { id: investment.packageId } });
  const allocations = await tx.packageAllocation.findMany({ where: { packageId: pkg.id } });
  if (allocations.length === 0) {
    throw new ConflictError("This package has no category allocations configured — cannot activate");
  }

  // The real cash actually received — set exactly once, by recordFundsReceived, before this
  // investment can ever reach pending_approval, so a null here would mean this action ran out of
  // order — a genuine bug, not a normal case.
  const amountReceived = investment.amountReceived;
  if (amountReceived === null) {
    throw new ConflictError("This investment cannot be activated because no received payment is recorded for it.");
  }

  // Short deposits AND overpayments (see this file's header comment / CLAUDE.md's short-deposit
  // entry). The investor's investment is ALWAYS the amount they signed for
  // (investment.principal) — deployedPrincipal, below, is therefore always committedPrincipal by
  // the time this function reaches the deployment postings; `shortfall`'s sign just decides
  // which correction transaction (if any) makes that true:
  //   - shortfall > SHORT_DEPOSIT_ABSORB_LIMIT_USD: must never reach this point — recordFunds-
  //     ReceivedDev routes it to `funding_shortfall` instead of ever raising an approval. This
  //     re-check is a defensive backstop (this function's own fresh precondition check, same
  //     discipline as the pending_approval/allocations checks above), not the primary guard.
  //   - 0 < shortfall <= the limit: absorbed — the company tops up the difference (shortfallAbsorbed
  //     transaction, below).
  //   - shortfall < 0 (an overpayment): deployment is CAPPED at committedPrincipal and the excess
  //     is routed to `suspense` for an admin to resolve (overpaymentExcess transaction, below).
  const committedPrincipal = investment.principal;
  const shortfall = committedPrincipal.minus(amountReceived); // positive = short, negative = over
  if (shortfall.gt(SHORT_DEPOSIT_ABSORB_LIMIT_USD)) {
    throw new ConflictError(
      `This investment cannot be activated: the payment is $${shortfall.toFixed(2)} short, which is more than the $${SHORT_DEPOSIT_ABSORB_LIMIT_USD.toFixed(2)} ${BRAND.company} covers automatically.`,
    );
  }
  const shortfallAbsorbed = shortfall.gt(0) ? shortfall : new Prisma.Decimal(0);
  const overpaymentExcess = shortfall.lt(0) ? shortfall.negated() : new Prisma.Decimal(0);
  // Always the committed principal — the one figure the investor actually signed for. A short
  // deposit is topped up to reach it; an overpayment is capped down to it. deployedPrincipal is
  // kept as its own named variable (rather than using committedPrincipal directly below) purely
  // for readability at each of its use sites.
  const deployedPrincipal = committedPrincipal;
  // Every booking below is made under this approval: the requester is its maker and the decider its checker.
  const ledgerActors = await approvalLedgerActors(tx, requestId);

  // Posted BEFORE the deployment below, so a reader sees the top-up happen first, then the
  // deployment draw on the now-topped-up balances. TWO SEPARATE balanced transactions, because a
  // fee the company bears is never embedded in the transaction it relates to (ledger/bankFee.ts):
  //   1. shortfall_absorbed — debit investor.pending_deposit / credit investor.principal: a purely
  //     mechanical top-up, self-contained between the investor's own two accounts, structured
  //     exactly like deposit_received's own pair. It makes both accounts hold the full
  //     committedPrincipal so the UNCHANGED deployment postings below can drain them to zero
  //     without going negative. It carries no "whose money is this" meaning — that is the fee's job.
  //   2. bank_fee — debit platform.bricketx_bank_fee_expense / credit platform.manual_adjustment:
  //     the recognition that the company bore this cost, sourced to the same investment.
  //     bricketx_bank_fee_expense is ONLY EVER debited — its balance is a real, monotonically-
  //     growing running total ("how much has the company absorbed, cumulatively"), never netted back
  //     down. manual_adjustment is only the generic plug counterpart needed to balance.
  // Both are dated, amount-bearing, and reference this investment — "why is there more money
  // deployed here than the investor sent" is answerable from bricketx_bank_fee_expense's running
  // balance (the total across every investment) or from the bank_fee transaction whose sourceId
  // is this investment (the amount for this one).
  if (shortfallAbsorbed.gt(0)) {
    await postTransaction(tx, {
      idempotencyKey: `shortfall_absorbed:${investment.id}`,
      type: "shortfall_absorbed",
      ...ledgerActors,
      sourceType: "investment",
      sourceId: investment.id,
      reference: investment.internalRef,
      remarks: `${BRAND.Company} topped up a $${shortfallAbsorbed.toFixed(2)} funding shortfall for investment ${investment.internalRef} (committed $${committedPrincipal.toFixed(2)}, received $${amountReceived.toFixed(2)}) — within the $${SHORT_DEPOSIT_ABSORB_LIMIT_USD.toFixed(2)} ${BRAND.company} covers automatically. The investment still deploys the full committed principal. The cost to ${BRAND.company} is recorded as a separate bank fee entry.`,
      postings: [
        {
          ownerType: "investor",
          ownerId: investment.investorId,
          accountType: "pending_deposit",
          direction: "debit",
          amount: shortfallAbsorbed,
        },
        {
          ownerType: "investor",
          ownerId: investment.investorId,
          accountType: "principal",
          direction: "credit",
          amount: shortfallAbsorbed,
        },
      ],
    });
    await postTransaction(tx, {
      idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:investment:${investment.id}`,
      type: BANK_FEE_TRANSACTION_TYPE,
      ...ledgerActors,
      sourceType: "investment",
      sourceId: investment.id,
      reference: investment.internalRef,
      remarks: `Bank charges of $${shortfallAbsorbed.toFixed(2)} on investment ${investment.internalRef} took the deposit below the committed amount. ${BRAND.Company} covered the difference, so the investor's principal is unchanged.`,
      postings: bankFeePostings(shortfallAbsorbed),
    });
  }

  // Overpayment (accepted proposal — see CLAUDE.md's short-deposit entry): an investor who sends
  // MORE than they committed still only has committedPrincipal deployed; the excess is routed to
  // `suspense` (MoneyFlow §2's "cash held pending reconciliation" — a genuine fit: this cash is
  // real, arrived, and unresolved until an admin decides what to do with it) for an admin to
  // refund or apply elsewhere. Two independent balanced pairs, same discipline as above:
  //   Pair 1 — debit platform.suspense / credit investor.pending_deposit (overpaymentExcess):
  //     the real cash physically sitting in pending_deposit (from deposit_received's full
  //     amountReceived) that the capped deployment below won't consume gets moved into suspense.
  //   Pair 2 — debit investor.principal / credit platform.manual_adjustment (overpaymentExcess):
  //     principal was also credited by the full amountReceived at deposit_received; since only
  //     committedPrincipal is recognized as deployed, the excess is reversed out of principal
  //     too (so it drains to zero like every other activation), via the same generic
  //     manual_adjustment plug Pair 2 above uses — no new meaning invented for it here either.
  if (overpaymentExcess.gt(0)) {
    await postTransaction(tx, {
      idempotencyKey: `overpayment_routed_to_suspense:${investment.id}`,
      type: "overpayment_routed_to_suspense",
      ...ledgerActors,
      sourceType: "investment",
      sourceId: investment.id,
      reference: investment.internalRef,
      remarks: `Investment ${investment.internalRef} received $${amountReceived.toFixed(2)} against a committed $${committedPrincipal.toFixed(2)} — the $${overpaymentExcess.toFixed(2)} excess is not deployed; it is routed to suspense for an admin to resolve (refund, or apply elsewhere).`,
      postings: [
        {
          ownerType: "platform",
          ownerId: PLATFORM_LEDGER_OWNER_ID,
          accountType: "suspense",
          direction: "debit",
          amount: overpaymentExcess,
        },
        {
          ownerType: "investor",
          ownerId: investment.investorId,
          accountType: "pending_deposit",
          direction: "credit",
          amount: overpaymentExcess,
        },
        {
          ownerType: "investor",
          ownerId: investment.investorId,
          accountType: "principal",
          direction: "debit",
          amount: overpaymentExcess,
        },
        {
          ownerType: "platform",
          ownerId: PLATFORM_LEDGER_OWNER_ID,
          accountType: "manual_adjustment",
          direction: "credit",
          amount: overpaymentExcess,
        },
      ],
    });

    // The excess is the investor's own money sitting with us, and nothing else surfaces it (no
    // approval or queue is involved), so every payments admin is told when it is set aside. No
    // amount and no personal data: the investment's page has the figures.
    notificationIds.push(
      ...(await notifyMany(tx, {
        type: "payments.overpayment_held",
        userIds: await getPaymentsAdminRecipientUserIds(tx),
        payload: { investmentId: investment.id },
      })).notificationIds,
    );
  }

  // Rounding rule (Slice3 plan 6.9): deployedPrincipal x weight rounded to cents, remainder
  // assigned to the largest share, so the category amounts always sum exactly to the amount
  // actually deployed — the exact primitive ledger/rounding.ts was built for.
  const shares = splitAmountByWeight(
    deployedPrincipal,
    allocations.map((a) => ({ key: a.categoryId, weight: a.weight })),
  );

  const postings: PostingInput[] = [];
  for (const share of shares) {
    postings.push({
      ownerType: "category",
      ownerId: share.key,
      accountType: "category_allocation",
      direction: "debit",
      amount: share.amount,
    });
    postings.push({
      ownerType: "investor",
      ownerId: investment.investorId,
      accountType: "pending_deposit",
      direction: "credit",
      amount: share.amount,
    });
  }
  postings.push({
    ownerType: "investor",
    ownerId: investment.investorId,
    accountType: "principal",
    direction: "debit",
    amount: deployedPrincipal,
  });
  postings.push({
    ownerType: "investor",
    ownerId: investment.investorId,
    accountType: "locked_principal",
    direction: "credit",
    amount: deployedPrincipal,
  });

  // MoneyFlow §3 — one transaction, two balanced pairs (cash side: category_allocation debit /
  // pending_deposit credit per category; liability side: principal debit / locked_principal
  // credit) for the full deployedPrincipal — ALWAYS the committed principal now (topped up by
  // shortfall_absorbed, or left exactly as deposit_received put it after overpayment_routed_to_
  // suspense has removed the excess — either way, both accounts hold exactly committedPrincipal
  // by this point). The ledger's "principal" ACCOUNT here is a different thing from the
  // investments.principal DB COLUMN that shares its name — the account tracks what's actually
  // owed (credited by amountReceived at deposit_received, MoneyFlow §2, adjusted by the two
  // correction transactions above when applicable, debited back to zero here), the column is a
  // fixed historical fact from signing. idempotencyKey is per-investment — activation can only
  // ever run once per investment (guarded by the status check above, the approval framework's
  // exactly-once execution under its own row lock, and this key as a final backstop), so a fixed
  // key (not a per-attempt one) is exactly right here.
  await postTransaction(tx, {
    idempotencyKey: `investment_activation:${investment.id}`,
    type: "investment_activation",
    ...ledgerActors,
    sourceType: "investment",
    sourceId: investment.id,
    reference: investment.internalRef,
    remarks: shortfallAbsorbed.gt(0)
      ? `Deployed amount ($${deployedPrincipal.toFixed(2)}) includes a $${shortfallAbsorbed.toFixed(2)} shortfall covered by ${BRAND.company} (committed $${committedPrincipal.toFixed(2)}, received $${amountReceived.toFixed(2)}) — see this investment's shortfall top-up and bank fee entries.`
      : overpaymentExcess.gt(0)
        ? `Deployed amount ($${deployedPrincipal.toFixed(2)}) is capped at the committed principal — investment ${investment.internalRef} received $${amountReceived.toFixed(2)}, of which a $${overpaymentExcess.toFixed(2)} excess was routed to suspense instead of being deployed. See this investment's overpayment_routed_to_suspense ledger transaction.`
        : undefined,
    postings,
  });

  await completeActivation(tx, {
    investment,
    allocations,
    deployedPrincipal,
    from: ["pending_approval"],
    requestId,
    shortfallAbsorbed,
    notificationIds,
  });
}

/**
 * What follows the money movement in every activation, whatever funded it (a deposit, or a matured investment's principal): the
 * snapshot of the vertical mix, the dates (maturity counts from ACTIVATION, agreement Clause 11), the investor's RFID, the move to
 * `active`, the premium flag and the notice to the investor. Shared so a reinvestment can never activate differently from a funded
 * investment. `from` is the status the investment must be in; `extraData` and `extraMetadata` carry what only one kind of activation has.
 */
export async function completeActivation(
  tx: Prisma.TransactionClient,
  input: {
    investment: Investment;
    allocations: { categoryId: string; weight: Prisma.Decimal }[];
    deployedPrincipal: Prisma.Decimal;
    from: Investment["status"][];
    requestId: string;
    shortfallAbsorbed?: Prisma.Decimal;
    extraData?: Prisma.InvestmentUncheckedUpdateInput;
    extraMetadata?: Prisma.InputJsonObject;
    notificationIds: string[];
  },
): Promise<void> {
  const { investment, allocations, deployedPrincipal, notificationIds } = input;
  // Every activation path (single, pooled, reinvestment) waits while compliance must screen the investor again (kyc/rescreen.ts).
  await assertMayActivateWhileRescreening(tx, investment.investorId);
  const shortfallAbsorbed = input.shortfallAbsorbed ?? new Prisma.Decimal(0);
  const ctx = { requestId: input.requestId };
  const pkg = await tx.package.findUniqueOrThrow({ where: { id: investment.packageId } });
  // Snapshot the vertical mix as it stands right now — an accounting record of where the money
  // actually went, not a lock on future returns (Slice3 plan decision #8). investment_allocations
  // has never been written to before this (see CLAUDE.md) — plain createMany, no upsert needed,
  // since activation can only ever run once per investment.
  await tx.investmentAllocation.createMany({
    data: allocations.map((a) => ({ investmentId: investment.id, categoryId: a.categoryId, weight: a.weight })),
  });

  // Maturity counts from ACTIVATION (capital deployed), not signing or funding — agreement
  // Clause 11. Dynamic (MAF) packages use the investor's chosen tenure; fixed packages use the
  // package's own tenureYears. Both are guaranteed non-null by this point: commit()/updateDraft
  // (investments/service.ts) enforce chosenTenureYears is required exactly when isDynamic, and
  // that invariant can't change on either row afterward.
  const tenureYears = pkg.isDynamic ? investment.chosenTenureYears! : pkg.tenureYears!;
  const startDate = todayUtcDate();
  const maturityDate = addYearsUtc(startDate, tenureYears);

  // The investor's RFID is generated here, at their first activation, in this same transaction
  // (investors/rfid.ts): an investor who already has one keeps it, one without gets it exactly once
  // even if two of their investments activate at the same moment.
  const rfid = await ensureInvestorRfid(tx, investment.investorId);

  const activated = await transitionInvestment(tx, {
    investmentId: investment.id,
    from: input.from,
    to: "active",
    type: "activated",
    // Whoever decided the approval — a second admin, or the super admin on the direct path.
    actor: await approvalDeciderActor(tx, ctx.requestId),
    data: {
      startDate,
      maturityDate,
      // No separate lock-in concept exists in this product beyond "locked until maturity" —
      // nothing anywhere distinguishes an early lock-in release from maturity itself, so
      // lockInEnd is set equal to maturityDate. Flagged in CLAUDE.md as a judgment call, not a
      // literal instruction — revisit if a genuine early-unlock rule is ever introduced.
      lockInEnd: maturityDate,
      ...(input.extraData ?? {}),
    },
    metadata: {
      deployedPrincipal: deployedPrincipal.toFixed(2),
      approvalRequestId: ctx.requestId,
      ...(rfid.assigned ? { investorRfidAssigned: rfid.rfid } : {}),
      ...(input.extraMetadata ?? {}),
    },
  });
  if (!activated.changed) throw new ConflictError("This investment is not awaiting activation, so it cannot be activated.");

  // Premium investor flag (Slice3 plan decision #3) — a single investment of $1,000,000 or
  // more. Checked against deployedPrincipal, which is always the committed principal by this
  // point (topped up if short-and-absorbed, capped if overpaid) — the one figure that
  // consistently represents what the investor actually signed for and had deployed/locked on
  // their behalf, regardless of exactly how much cash happened to arrive. Only set, never
  // cleared, and never overwritten once already true — an investor's premium status and its
  // original reason are a one-way fact, not re-evaluated per investment.
  if (deployedPrincipal.gte(new Prisma.Decimal(PREMIUM_INVESTOR_THRESHOLD_USD))) {
    const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: investment.investorId } });
    if (!investor.isPremium) {
      const shortfallNote = shortfallAbsorbed.gt(0) ? `, including a $${shortfallAbsorbed.toFixed(2)} shortfall absorbed by ${BRAND.company}` : "";
      await tx.investorProfile.update({
        where: { id: investor.id },
        data: {
          isPremium: true,
          premiumReason: `Investment ${investment.internalRef} (${deployedPrincipal.toFixed(2)} deployed${shortfallNote}) met the $${PREMIUM_INVESTOR_THRESHOLD_USD.toLocaleString("en-US")} premium threshold at activation.`,
        },
      });
    }
  }

  // Commission (Slice 6): an investment that carries an agent (frozen at commit) is assessed here, in this same transaction, so a commission
  // is recorded, or explained as not due, atomically with the activation. Pool members and reinvestments come through here too.
  await assessAndAccrueInTx(tx, { investment, deployedPrincipal, startDate, requestId: ctx.requestId, notificationIds });

  // Notify the investor their investment is active — no amounts, no personal data
  // (notifications/templates.ts's static-body rule; see CLAUDE.md's notifications entry).
  const investorProfile = await tx.investorProfile.findUniqueOrThrow({ where: { id: investment.investorId } });
  const notified = await notify(tx, {
    type: "investment.activated",
    userId: investorProfile.userId,
    payload: { investmentId: investment.id },
  });

  notificationIds.push(...notified.notificationIds);

}

registerApprovalAction({
  entityType: "investment",
  action: "activate",
  movesMoney: true,
  summary:
    "Deploys a signed, funded investment's committed principal across its package's category allocations and locks it in, starting the tenure clock.",
  raiserRoles: ACTIVATION_RAISER_ROLES,
  approverRoles: ACTIVATION_APPROVER_ROLES,
  computeFingerprint: computeActivationFingerprint,
  describe: (entityId) => describeActivation(entityId),
  resolveSubjects: resolveActivationSubjects,
  raiseNotificationType: "investment.awaiting_activation",
  execute: activateInvestment,
});

/**
 * Records that an investment's funds arrived and posts the deposit_received ledger transaction
 * — always, regardless of shortfall size, since that money genuinely arrived. Then, per the
 * short-deposit rule (this file's header comment / CLAUDE.md's short-deposit entry):
 *   - shortfall <= SHORT_DEPOSIT_ABSORB_LIMIT_USD (incl. an exact match or an overpayment):
 *     unchanged from before — raises the "investment:activate" approval request and moves to
 *     pending_approval, all atomically in the SAME transaction, so a caller never observes
 *     "funds received but no approval raised" or vice versa. The company's absorption of the
 *     shortfall (if any) happens later, at activation (activateInvestment), not here.
 *   - shortfall > SHORT_DEPOSIT_ABSORB_LIMIT_USD: BLOCKED. Moves to `funding_shortfall` instead
 *     of pending_approval and raises NO approval. A further deposit resolves it from there —
 *     see applyShortfallTopUpInTx below — or an admin raises a refund instead.
 *
 * `investments.principal` (the committed, SIGNED figure printed on the agreement) is NEVER
 * touched by this function, in either case — the actual amount received is always recorded
 * separately, in `investments.amount_received` (see the schema comment on that column).
 *
 * An overpayment (amountReceived > principal) is a DIFFERENT case from a shortfall — it is never
 * blocked here (only a large SHORTFALL blocks). At activation, deployment is capped at the
 * committed principal and the excess is routed to `suspense` for an admin to resolve — see
 * activateInvestment's overpayment_routed_to_suspense transaction.
 *
 * THE REAL PATH, as of Slice 3, 6.7 "Airwallex inbound" (see CLAUDE.md's payments-webhook
 * entry): the real webhook (payments/service.ts's ingestDeposit) calls this exact function once
 * it has verified a deposit and matched its reference to this investment, with
 * callerId=SYSTEM_ACTOR_ID / callerRoles=["system"] (config/constants.ts) — there is no
 * logged-in human behind an automated webhook delivery. The `POST /investments/:id/dev/
 * funds-received` HTTP route (routes.ts/controller.ts) still calls this same function too,
 * unchanged, for local/manual testing without needing a live webhook or an ngrok tunnel — it is
 * no longer the only way to reach this code, just a convenience one.
 *
 * Split into a tx-composable core (recordFundsReceivedInTx) + this thin wrapper — same shape as
 * approvals/service.ts's raiseApprovalRequestInTx/raiseApprovalRequest split, and for the exact
 * same reason: a caller that needs this to commit atomically alongside its OWN writes (the
 * manual-reconciliation-match confirm step, payments/service.ts — "must produce the identical
 * ledger outcome to an automatic one", which means running this SAME code, not a re-implementation)
 * can call the core directly with its own `tx` instead of this wrapper's `prisma.$transaction`,
 * which cannot be nested inside another one.
 */
export async function recordFundsReceivedInTx(
  tx: Prisma.TransactionClient,
  callerId: string,
  callerRoles: string[],
  investmentId: string,
  amountReceivedInput: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
  // The deposit this is the funds-received of. A payment-backed caller (a webhook match, a manual
  // match) passes it, and the posting gets that deposit's own per-application key
  // (investments/depositKeys.ts) so it can be reversed on its own and applied again after an
  // unmatch. The dev route has no deposit and keeps the investment-wide key.
  paymentTransactionId?: string,
  // Who the investment's status change is recorded against. Defaults to the caller; a manual match
  // runs as the system actor but is decided by an admin, so it names that admin here.
  eventActor?: InvestmentEventActor,
  // Who made and who approved the booking, when an approval stands behind it (a manual match); a webhook delivery or the dev route has none, so
  // the general ledger shows the deposit as made by the system.
  ledgerActors?: LedgerActors,
) {
  const investment = await tx.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");
  if (investment.status !== "pending_funding") {
    throw new ConflictError(
      "Funds can only be recorded for an investment that is waiting for its payment.",
    );
  }

  const amountReceived = new Prisma.Decimal(amountReceivedInput);
  if (!amountReceived.isFinite() || amountReceived.lte(0)) {
    throw new BadRequestError("amountReceived must be a positive amount");
  }
  if (amountReceived.decimalPlaces() > 2) {
    throw new BadRequestError("amountReceived must be rounded to at most 2 decimal places");
  }

  const committedPrincipal = investment.principal; // unchanged by this function — see above
  const amountDiffersFromCommitted = !amountReceived.equals(committedPrincipal);
  const { shortfall, isBlockingShortfall, isAbsorbedShortfall } = evaluateFundingGap(committedPrincipal, amountReceived);

  // Status-guarded updateMany (not update) — the WHERE re-checks status="pending_funding" at
  // write time, so two concurrent calls for the same investment can't both post the deposit;
  // the loser matches zero rows and throws below instead of racing the winner. `principal` is
  // deliberately absent from `data` — it's the committed, SIGNED figure and must never change
  // after signing; `amountReceived` (a separate column) is what actually gets set here. The
  // deposit itself is real cash that genuinely arrived, so it's recorded and posted the same
  // way regardless of whether the shortfall (if any) will be absorbed or blocks activation —
  // only the STATUS this investment moves to next differs.
  const actor = eventActor ?? actorFromCaller(callerId);
  const guarded = await transitionInvestment(tx, {
    investmentId,
    from: ["pending_funding"],
    to: isBlockingShortfall ? "funding_shortfall" : "funding_received",
    type: isBlockingShortfall ? "funding_shortfall" : "funds_received",
    actor,
    data: { amountReceived },
    metadata: { amountReceived: amountReceived.toFixed(2), committedPrincipal: committedPrincipal.toFixed(2) },
  });
  if (!guarded.changed) {
    throw new ConflictError("Funds can only be recorded for an investment that is waiting for its payment, and this one no longer is.");
  }

  await postTransaction(tx, {
    idempotencyKey: paymentTransactionId ? await nextDepositReceivedKey(tx, investmentId, paymentTransactionId) : LEGACY_FIRST_DEPOSIT_KEY(investmentId),
    type: "deposit_received",
    ...ledgerActors,
    sourceType: "investment",
    sourceId: investmentId,
    reference: investment.internalRef,
    remarks: isBlockingShortfall
      ? `Amount received (${amountReceived.toFixed(2)}) is short of the committed/signed principal (${committedPrincipal.toFixed(2)}) by ${shortfall.toFixed(2)} — more than the $${SHORT_DEPOSIT_ABSORB_LIMIT_USD.toFixed(2)} limit ${BRAND.company} covers automatically. Activation is blocked until an admin resolves it: request the difference from the investor, or refund.`
      : amountDiffersFromCommitted
        ? `Amount received (${amountReceived.toFixed(2)}) differs from the committed/signed principal (${committedPrincipal.toFixed(2)}) — the signed principal is left unchanged; the actual amount received is recorded separately.${isAbsorbedShortfall ? ` This ${shortfall.toFixed(2)} shortfall is within the $${SHORT_DEPOSIT_ABSORB_LIMIT_USD.toFixed(2)} absorption limit and will be absorbed by ${BRAND.company} at activation, which deploys the full committed principal.` : ` This is an overpayment — at activation, deployment will be capped at the committed principal and the ${shortfall.negated().toFixed(2)} excess routed to suspense for an admin to resolve.`}`
        : undefined,
    postings: [
      {
        ownerType: "investor",
        ownerId: investment.investorId,
        accountType: "pending_deposit",
        direction: "debit",
        amount: amountReceived,
      },
      {
        ownerType: "investor",
        ownerId: investment.investorId,
        accountType: "principal",
        direction: "credit",
        amount: amountReceived,
      },
    ],
  });

  const fresh = await tx.investment.findUniqueOrThrow({ where: { id: investmentId } });
  const outcome = await evaluateFundingAndAdvance(tx, fresh, callerId, callerRoles, meta, { notifyInvestorWhenBlocked: true, eventActor: actor });

  return {
    investment: outcome.investment,
    approvalRequest: outcome.approvalRequest,
    amountReceived: amountReceived.toString(),
    committedPrincipal: committedPrincipal.toString(),
    amountDiffersFromCommitted,
    shortfall: shortfall.toString(),
    blocked: isBlockingShortfall,
    // Not part of any response: the caller that owns the outer transaction dispatches these once
    // it has committed (recordFundsReceived below, or an approval's execute()).
    notificationIds: outcome.notificationIds,
  };
}

export async function recordFundsReceived(
  callerId: string,
  callerRoles: string[],
  investmentId: string,
  amountReceivedInput: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
) {
  const { notificationIds, ...result } = await prisma.$transaction((tx) =>
    recordFundsReceivedInTx(tx, callerId, callerRoles, investmentId, amountReceivedInput, meta),
  );
  await enqueueDispatch(notificationIds);
  return result;
}

// ==========================================================
// Shared tail of "a deposit's amount is now reflected in amountReceived" — both the first
// deposit above (recordFundsReceivedInTx) and a shortfall top-up below (applyShortfallTopUpInTx)
// call this once their own write to amountReceived/status has landed: it decides whether the
// NEW total now clears SHORT_DEPOSIT_ABSORB_LIMIT_USD and moves the investment on accordingly.
// Kept in one place so "what counts as short, what happens when it isn't" can never answer
// differently for a first deposit than for a top-up.
// ==========================================================

interface FundingSettlementResult {
  investment: Investment;
  approvalRequest: Awaited<ReturnType<typeof raiseApprovalRequestInTx>>["dto"] | null;
  notificationIds: string[];
}

export async function evaluateFundingAndAdvance(
  tx: Prisma.TransactionClient,
  investment: Investment, // fresh row: amountReceived already carries the new total, status not yet finalized beyond the caller's own guarded write
  callerId: string,
  callerRoles: string[],
  meta: { ip?: string | null; userAgent?: string | null },
  options: { notifyInvestorWhenBlocked: boolean; eventActor?: InvestmentEventActor },
): Promise<FundingSettlementResult> {
  // The maker of any activation request raised below is `callerId` (the system actor for anything
  // automatic); the status changes are recorded against whoever really caused them.
  const actor = options.eventActor ?? actorFromCaller(callerId);
  const committedPrincipal = investment.principal;
  const amountReceived = investment.amountReceived!;
  const { shortfall, isBlockingShortfall, isAbsorbedShortfall } = evaluateFundingGap(committedPrincipal, amountReceived);

  const investorProfile = await tx.investorProfile.findUniqueOrThrow({ where: { id: investment.investorId } });
  const adminRecipients = await getPaymentsAdminRecipientUserIds(tx);
  const notificationIds: string[] = [];

  if (isBlockingShortfall) {
    // No "investment:activate" approval is raised here — there is nothing yet to approve. The
    // investment stays `funding_shortfall` until either a further deposit resolves it
    // (applyShortfallTopUpInTx, which calls back into this same function) or an admin raises a
    // refund instead.
    const { investment: blockedInvestment } = await transitionInvestment(tx, {
      investmentId: investment.id,
      to: "funding_shortfall",
      type: "funding_shortfall",
      actor,
      metadata: { amountReceived: amountReceived.toFixed(2), committedPrincipal: committedPrincipal.toFixed(2) },
    });
    const payload = { investmentId: investment.id };
    if (options.notifyInvestorWhenBlocked) {
      notificationIds.push(...(await notify(tx, { type: "investment.funding_shortfall", userId: investorProfile.userId, payload })).notificationIds);
    }
    notificationIds.push(...(await notifyMany(tx, { type: "payments.funding_shortfall", userIds: adminRecipients, payload })).notificationIds);
    return { investment: blockedInvestment, approvalRequest: null, notificationIds };
  }

  // A POOLED investment (its investor accepted the pooling disclaimer) never has an activation approval of its own: it is parked at
  // funding_received, and its pool gets ONE approval once every member is funded (pools/funding.ts). Every other investment skips this.
  if (investment.poolingAcceptedAt !== null) {
    const pooled = await settlePooledFunding(tx, investment, actor, investorProfile.userId);
    return { investment: pooled.investment, approvalRequest: null, notificationIds: pooled.notificationIds };
  }

  // Move to pending_approval BEFORE raising the request — raiseApprovalRequestInTx calls the
  // action's computeFingerprint using THIS tx (see registry.ts's doc comment), so it must see
  // the investment's truly-final state (status="pending_approval", the real amount received)
  // for the fingerprint to match what decideApprovalRequest independently recomputes later,
  // after this whole transaction has committed. Raising first and updating status after would
  // snapshot a fingerprint that can never match — every approval would 409 as "stale".
  const { investment: finalInvestment } = await transitionInvestment(tx, {
    investmentId: investment.id,
    to: "pending_approval",
    type: "awaiting_approval",
    actor,
    metadata: { amountReceived: amountReceived.toFixed(2), committedPrincipal: committedPrincipal.toFixed(2) },
  });

  const approvalRequest = await raiseApprovalRequestInTx(
    tx,
    callerId,
    callerRoles,
    {
      entityType: "investment",
      action: "activate",
      entityId: investment.id,
      // The amount actually at stake once activated — the committed principal (what will be
      // deployed, whether or not it required absorbing a small shortfall), not merely the raw
      // cash received. No threshold is configured on "investment:activate" today, so this
      // doesn't change approver tiering yet, but it's the economically correct figure for the
      // approval record itself, and for any future threshold added to this action.
      requestedAmount: committedPrincipal.toString(),
      remarks: `Funds were received for this investment${isAbsorbedShortfall ? ` — a $${shortfall.toFixed(2)} shortfall from the committed principal is within what ${BRAND.company} absorbs automatically, so the investment will still deploy in full once approved` : ""}.`,
    },
    meta,
  );

  // The investor hears their money arrived. Finance hears an activation approval now waits — the
  // generic approvals raise hook (registry.ts's raiseNotificationType, set to
  // "investment.awaiting_activation" on this action's own registration) handles telling the
  // actual approvers; this notify() is the investor-facing half only.
  const payload = { investmentId: investment.id };
  notificationIds.push(
    ...(await notify(tx, { type: "investment.funds_received", userId: investorProfile.userId, payload })).notificationIds,
    ...approvalRequest.notificationIds,
  );

  // Re-read: when the super admin raised the request it has already executed, so the investment is
  // no longer where the update above left it.
  const settledInvestment = approvalRequest.dto.directBySuperAdmin ? await tx.investment.findUniqueOrThrow({ where: { id: investment.id } }) : finalInvestment;
  return { investment: settledInvestment, approvalRequest: approvalRequest.dto, notificationIds };
}

/**
 * A further deposit on an investment already at `funding_shortfall` (Slice 3/4 gap-closing work
 * — see CLAUDE.md's shortfall-top-up entry). Posts its OWN deposit_received-shaped ledger
 * transaction for its OWN amount (never overwriting the first deposit's), adds it to
 * amountReceived, then re-runs the exact same funding evaluation `evaluateFundingAndAdvance`
 * applies to a first deposit — a gap now within SHORT_DEPOSIT_ABSORB_LIMIT_USD proceeds exactly
 * as an in-tolerance deposit does today; still short, it stays `funding_shortfall` with the new
 * remaining gap (admins only — the investor already knows they're short and was already told
 * once; see CLAUDE.md).
 *
 * **Takes a `SELECT ... FOR UPDATE` row lock on the investment FIRST, before anything else is
 * read or checked.** Two deposits for the same still-short investment can arrive close enough
 * together that, without this, both read the same `amountReceived` before either writes —
 * `amountReceived` would then reflect only the LATER write, silently dropping the earlier
 * deposit's amount from the total even though its own ledger posting (self-balanced, keyed to its
 * own payment_transaction) still exists — the ledger and `investments.amount_received` would
 * disagree. The lock serializes any two calls for the same investment (top-up vs top-up, and —
 * refunds/service.ts's `raiseRefund` takes the same lock for a source `investment`/`overpayment`
 * refund — top-up vs refund-raise), so the second caller always sees the first's committed write
 * before deciding anything. Everything below (the idempotency check, the refund-in-progress
 * re-check, the status check, every write) runs only after the lock is held, against a fresh read
 * taken under it.
 *
 * `payments/service.ts`'s `classifyAndMatch` runs the same refund-in-progress check before it ever
 * chooses this path, in the same transaction and under the same investment lock, so the two cannot
 * disagree: a refund either committed before the lock was taken (and the deposit is held in suspense
 * instead of reaching here) or waits for the transaction. The check below stays as a backstop for any
 * other caller; if it ever fires, the caller's transaction rolls back whole, so nothing is left to
 * correct, and the delivery is retried.
 */
export async function applyShortfallTopUpInTx(
  tx: Prisma.TransactionClient,
  callerId: string,
  callerRoles: string[],
  investmentId: string,
  topUpAmountInput: string,
  paymentTransactionId: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
  eventActor?: InvestmentEventActor,
  ledgerActors?: LedgerActors,
): Promise<FundingSettlementResult> {
  // The lock — see this function's own doc comment for why it must come before every other read.
  // A plain SELECT (not an ORM read) is what actually takes the row lock; the typed read right
  // after it is what the rest of this function works from, now guaranteed consistent with
  // whatever the lock serialized against.
  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;

  const investment = await tx.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");

  // Idempotent per deposit: exactly one payment_transaction ever exists per Airwallex deposit id (a
  // DB-level partial unique index — see payments/service.ts), but `funding_shortfall` is not a
  // one-shot status: it can legitimately be entered and left by several different top-ups, so a
  // retried webhook delivery for THIS SAME deposit could otherwise double-add its amount even while
  // the investment is still short afterward. Checked here, before anything is written, by whether
  // this deposit already has a standing funds-received posting on this investment — not by
  // investment.status, which isn't specific enough to this one deposit. A deposit that was applied,
  // taken back off (unmatch, bank reversal) and is being applied again has no standing posting, so it
  // is applied afresh under a new key.
  if (await findLiveDepositReceived(tx, investmentId, paymentTransactionId)) {
    return { investment, approvalRequest: null, notificationIds: [] };
  }

  // The authoritative refund-in-progress check — see this function's own doc comment. Re-run
  // under the lock, so it can only ever disagree with classifyAndMatch's earlier pre-check by
  // finding a refund that pre-check missed, never the other way round.
  const activeRefund = await tx.refund.findFirst({
    where: { investmentId, source: "investment", status: { in: REFUND_IN_PROGRESS_STATUSES } },
    select: { id: true },
  });
  if (activeRefund) {
    throw new RefundInProgressError(
      `Investment ${investment.internalRef} already has a refund of its whole payment in progress, so this deposit cannot be applied as a top-up until that is resolved.`,
    );
  }

  if (investment.status !== "funding_shortfall") {
    throw new ConflictError("A top-up can only be recorded for an investment that is short of its agreed funding.");
  }

  const topUpAmount = new Prisma.Decimal(topUpAmountInput);
  if (!topUpAmount.isFinite() || topUpAmount.lte(0)) {
    throw new BadRequestError("topUpAmount must be a positive amount");
  }
  if (topUpAmount.decimalPlaces() > 2) {
    throw new BadRequestError("topUpAmount must be rounded to at most 2 decimal places");
  }

  const previousAmountReceived = investment.amountReceived!; // guaranteed non-null in funding_shortfall
  const newAmountReceived = previousAmountReceived.plus(topUpAmount);

  // Status-guarded updateMany, same discipline as recordFundsReceivedInTx's own guard. The row
  // lock above already makes this the only writer touching this investment right now, so this
  // WHERE clause is a defensive backstop rather than the primary guard — cheap insurance against
  // this function ever being called from somewhere that doesn't take the lock first.
  const guarded = await tx.investment.updateMany({
    where: { id: investmentId, status: "funding_shortfall" },
    data: { amountReceived: newAmountReceived },
  });
  if (guarded.count === 0) {
    throw new ConflictError("A top-up can only be recorded for an investment that is short of its agreed funding, and this one no longer is.");
  }

  // Its own deposit_received, for its own amount — idempotency keyed to THIS deposit
  // (payment_transaction id), distinct from the first deposit's `deposit_received:${investmentId}`
  // key, so the two can never collide or be mistaken for a retry of each other.
  await postTransaction(tx, {
    idempotencyKey: await nextDepositReceivedKey(tx, investmentId, paymentTransactionId),
    type: "deposit_received",
    ...ledgerActors,
    sourceType: "investment",
    sourceId: investmentId,
    reference: investment.internalRef,
    remarks: `A further $${topUpAmount.toFixed(2)} was received for investment ${investment.internalRef}, topping up what had been received to $${newAmountReceived.toFixed(2)} against the committed $${investment.principal.toFixed(2)}.`,
    postings: [
      { ownerType: "investor", ownerId: investment.investorId, accountType: "pending_deposit", direction: "debit", amount: topUpAmount },
      { ownerType: "investor", ownerId: investment.investorId, accountType: "principal", direction: "credit", amount: topUpAmount },
    ],
  });

  const fresh = await tx.investment.findUniqueOrThrow({ where: { id: investmentId } });
  // Admins only on a still-short top-up — the investor already knows they're short (told once,
  // at the first deposit) and nothing new is asked of them until an admin decides what's next.
  return evaluateFundingAndAdvance(tx, fresh, callerId, callerRoles, meta, { notifyInvestorWhenBlocked: false, eventActor });
}
