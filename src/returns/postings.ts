import { Prisma } from "../generated/prisma/client";
import type { PostingInput } from "../ledger/service";
import { splitAmountByWeight } from "../ledger/rounding";
import { PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import type { ReturnsResult } from "./calc";

// The ledger legs of one distribution, built from the calculation's result and nothing else. ONE ledger
// transaction per distribution (type `profit_accrual`), posted through ledger.service by the accrual job.
//
//   pool        category_allocation: ONE net leg of (gross + new advance - advance repaid), split across the
//               categories by the investment's snapshot weights (ledger/rounding.ts's splitAmountByWeight: each
//               share rounded to cents, the remainder to the largest, so the legs sum exactly). A debit, or a
//               credit when a loss is met largely from the buffer.
//   credited    CR investor profit_accrued
//   the company    CR platform bricketx_share (a profit's share that is not the investor's)
//   buffer      CR investor profit_buffer for the excess that went to it; DR for what was used
//   advance     DR investor payout_advance + CR platform bricketx_funding (the company's own money into the pool);
//               repaid: CR payout_advance + DR bricketx_funding (its money back)
// Zero legs are left out (the ledger refuses a non-positive amount). Balance of every case is proved by the
// tests; the order is fixed (categories by id, then the investor's accounts, then the platform's) so two
// transactions touching the same accounts always lock them in the same order.

export interface CategoryWeight {
  categoryId: string;
  weight: Prisma.Decimal | string;
}

export function buildAccrualPostings(result: ReturnsResult, investorId: string, weights: CategoryWeight[]): PostingInput[] {
  const postings: PostingInput[] = [];
  const net = result.poolNetAmount;
  if (!net.isZero()) {
    const ordered = [...weights].sort((a, b) => a.categoryId.localeCompare(b.categoryId));
    const shares = splitAmountByWeight(
      net.abs(),
      ordered.map((w) => ({ key: w.categoryId, weight: w.weight })),
    );
    for (const share of shares) {
      if (share.amount.isZero()) continue;
      postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: net.gt(0) ? "debit" : "credit", amount: share.amount });
    }
  }
  const investor = (accountType: PostingInput["accountType"], direction: PostingInput["direction"], amount: Prisma.Decimal) => {
    if (amount.gt(0)) postings.push({ ownerType: "investor", ownerId: investorId, accountType, direction, amount });
  };
  const platform = (accountType: PostingInput["accountType"], direction: PostingInput["direction"], amount: Prisma.Decimal) => {
    if (amount.gt(0)) postings.push({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType, direction, amount });
  };
  investor("profit_accrued", "credit", result.creditedAmount);
  investor("profit_buffer", "credit", result.bufferAdded);
  investor("profit_buffer", "debit", result.bufferUsed);
  investor("payout_advance", "debit", result.advanceAdded);
  investor("payout_advance", "credit", result.advanceRepaid);
  platform("bricketx_share", "credit", result.bricketxShare);
  platform("bricketx_funding", "credit", result.advanceAdded);
  platform("bricketx_funding", "debit", result.advanceRepaid);
  return postings;
}
