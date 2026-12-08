import { z } from "zod";
import { maturityKindSchema } from "../maturity/kind";
import { maturityOutcomeSchema } from "../maturity/outcome";
import { InvestmentStatus, PayoutFrequency } from "../generated/prisma/client";
import { DOCUMENT_KINDS } from "./documents";
import { BRAND } from "../config/brand";

// The investor's read model (portfolio/). Nothing the returns engine works out is in any of these shapes: only payouts
// that were really paid, a payout line that really exists, and ranges worked out from the range the investor signed with.

const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);
const investmentStatusEnum = z.enum(Object.values(InvestmentStatus) as [InvestmentStatus, ...InvestmentStatus[]]);

const moneyString = z.string().meta({ description: "A USD amount with two decimals, e.g. \"4250.00\"." });
const dayString = z.string().meta({ description: "A calendar day, YYYY-MM-DD (UTC)." });

export const dollarRangeEntity = z.object({ min: moneyString, max: moneyString }).meta({
  description: "A range in whole dollars: the minimum rounded down and the maximum rounded up. Worked out from the investor's own signed annual range, their principal and the days (actual/365) - an estimate, not a promise.",
});

export const nextPayoutEntity = z.object({
  state: z.enum(["scheduled", "being_prepared", "on_its_way"]).meta({
    description: "scheduled: not due yet. being_prepared: due, or already being prepared and approved (the amount shows once it is raised for approval). on_its_way: sent to the bank, not yet paid.",
  }),
  expectedDate: dayString.meta({ description: "The day it is expected: the day after the period it covers ends. A date that has passed means it is being prepared, not that it was missed." }),
  periodEnd: dayString,
  range: dollarRangeEntity,
  amount: moneyString.nullable().meta({ description: "The payout's amount; null until it has been raised for approval (and while it is held or being redone)." }),
  holdMessage: z.string().nullable().meta({ description: "Plain text when we have paused this payout and chose to tell you why; null otherwise. It is the whole message: there is nothing more to show." }),
});

export const portfolioInvestmentEntity = z.object({
  id: z.string().uuid(),
  internalRef: z.string(),
  packageName: z.string(),
  status: investmentStatusEnum,
  maturityKind: maturityKindSchema.nullable(),
  maturityOutcome: maturityOutcomeSchema.nullable(),
  poolInvestment: z.object({ state: z.enum(["waiting_for_pool", "in_pool"]) }).nullable().meta({ description: "Null unless the investor accepted pooling. Only the marker: never a pool id, its size or its other investors." }),
  reinvestedIntoInvestmentId: z.string().uuid().nullable().meta({ description: "On a matured investment: the investment started from it by a reinvestment (a cancelled draft does not count). Null while none exists." }),
  principal: moneyString,
  currency: z.string(),
  startDate: dayString.nullable(),
  maturityDate: dayString.nullable(),
  payoutFrequency: payoutFrequencyEnum.nullable(),
  annualReturnRange: z
    .object({ minPct: z.string(), maxPct: z.string() })
    .nullable()
    .meta({ description: "The investor's own annual return range, fixed when they signed. Null before signing." }),
  paid: z.object({ total: moneyString, count: z.number().int(), lastPaidDate: dayString.nullable() }).nullable().meta({ description: "Payouts paid so far, for a running, matured or closed (withdrawn) investment. Null before the investment is active." }),
  nextPayout: nextPayoutEntity.nullable().meta({ description: "Null until the investment is active, and once its last payout has been paid." }),
  remaining: z.object({ range: dollarRangeEntity }).nullable().meta({ description: "An estimate of what is still to come up to maturity, the next payout included. Null until the investment is active." }),
});

export const portfolioResponseSchema = z.object({
  asOf: dayString,
  totals: z.object({
    committed: moneyString.meta({ description: "The total of the signed investments that stand (signed up to matured)." }),
    totalInvested: moneyString.meta({
      description:
        "Everything the investor has ever invested: the principal of every investment that was activated (running, matured, exited early, withdrawn or reinvested). A reinvestment counts only for new money it brought, never the reinvested principal a second time. Profit is not in it.",
    }),
    activeCapital: moneyString.meta({ description: "Capital currently locked in running investments, from the ledger." }),
    withdrawable: moneyString.meta({ description: "Principal of matured (or exited) investments that is the investor's to withdraw or reinvest and is not yet on its way: the amount due, less anything already withdrawn, reinvested or being withdrawn. From the ledger." }),
    withdrawalOnItsWay: moneyString.meta({ description: "Principal in a withdrawal that was approved and has not been paid yet. From the ledger." }),
    currentValue: moneyString.meta({
      description:
        `activeCapital + withdrawable + withdrawalOnItsWay: the investor's principal still with ${BRAND.company}. The same money is only ever in one of the three, so it is counted once; a paid withdrawal leaves it. Profit is not in it (payouts are in paidToDate).`,
    }),
    paidToDate: moneyString.meta({ description: "Every payout paid so far across all the investments, closed ones included: the sum of each investment's `paid.total`." }),
    remaining: z.object({ range: dollarRangeEntity }),
    nextPayout: nextPayoutEntity.extend({ investmentId: z.string().uuid(), internalRef: z.string() }).nullable().meta({ description: "The soonest next payout across the investments." }),
    counts: z
      .object({ active: z.number().int(), matured: z.number().int(), inProgress: z.number().int(), closed: z.number().int() })
      .meta({ description: "Every investment past draft is counted in exactly one: active, matured, in progress (signed, funding or waiting for activation), or closed (paid out or reinvested in full, cancelled, or funding reversed)." }),
  }),
  investments: z.array(portfolioInvestmentEntity),
});

export const spreadResponseSchema = z.object({
  investmentId: z.string().uuid(),
  internalRef: z.string(),
  deployed: moneyString.nullable().meta({ description: "The total deployed at activation; null before the investment was activated." }),
  categories: z.array(
    z.object({
      categoryId: z.string().uuid(),
      name: z.string(),
      weight: z.string().meta({ description: "The share of the mix when the investment was activated, as a fraction (\"0.4000\" = 40%). Later changes to the package's mix do not change it." }),
      amount: moneyString.meta({ description: "What was deployed into the category at activation." }),
    }),
  ),
});

export const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().min(1).max(200).optional(),
});

export const activityResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      at: z.string().meta({ description: "When it happened (ISO 8601)." }),
      type: z.enum(["committed", "signed", "funds_received", "activated", "payout_sent", "payout_paid", "refund_sent"]),
      investmentId: z.string().uuid(),
      internalRef: z.string(),
      amount: moneyString.nullable().meta({ description: "Set for funds received, a payout sent or paid, and a refund sent." }),
    }),
  ),
  nextCursor: z.string().nullable().meta({ description: "Pass as `before` to get the next, older page; null at the end." }),
});

export const transactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().min(1).max(200).optional(),
});

export const transactionsResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      at: z.string().meta({ description: "When the money moved (ISO 8601): the deposit was applied to the investment, the payout or withdrawal settled, the refund was accepted by the bank." }),
      kind: z.enum(["deposit_received", "top_up_received", "payout_paid", "withdrawal_paid", "refund_sent"]).meta({
        description: "deposit_received: the first deposit on an investment. top_up_received: a later deposit on the same investment. payout_paid, withdrawal_paid, refund_sent: money sent to the investor's bank.",
      }),
      direction: z.enum(["in", "out"]).meta({ description: `in: money the investor sent to ${BRAND.company}. out: money ${BRAND.company} sent to the investor's bank.` }),
      amount: moneyString,
      investmentId: z.string().uuid(),
      internalRef: z.string(),
    }),
  ),
  nextCursor: z.string().nullable().meta({ description: "Pass as `before` to get the next, older page; null at the end." }),
});

export const documentKindEnum = z.enum(DOCUMENT_KINDS);

export const documentIdParamsSchema = z.object({ kind: documentKindEnum, id: z.string().uuid() });
export const investmentIdParamsSchema = z.object({ id: z.string().uuid() });

export const documentItemEntity = z.object({
  kind: documentKindEnum,
  id: z.string().uuid(),
  title: z.string(),
  investmentId: z.string().uuid().nullable(),
  internalRef: z.string().nullable(),
  date: dayString,
  periodStart: dayString.nullable(),
  periodEnd: dayString.nullable(),
  corrected: z.boolean().meta({ description: "True for a monthly, quarterly or annual statement that corrects one issued earlier (it is listed in place of that one); false for every other document. Use this, not the title." }),
  replacesIssuedOn: dayString.nullable().meta({ description: "For a corrected statement: the day the statement it replaces was issued, the same day printed on the corrected PDF. Null otherwise." }),
  signingCertificateId: z.string().uuid().nullable().meta({ description: "On a signed agreement (kind `agreement`): its signing certificate, downloaded as kind `signing_certificate` with this id - a second download on the agreement's row, never a row of its own. Null on every other document, and for the few seconds after signing before the certificate is written." }),
  periodNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement: its quarter within the investment year (1 to 4, counted from the investment's start date, not the calendar); an annual statement: its investment year (1, 2 ...). The numbers the PDF prints. Null for every other document." }),
  yearNumber: z.number().int().positive().nullable().meta({ description: "A quarterly statement: the investment year it falls in (quarter `periodNumber` of year `yearNumber`). Null for every other document, an annual statement included." }),
});

export const documentsResponseSchema = z.object({ documents: z.array(documentItemEntity) });

export const downloadLinkResponseSchema = z.object({
  url: z.string().meta({ description: "A signed link to the PDF. It stops working after `expiresInSeconds`; ask again for a new one." }),
  filename: z.string(),
  expiresInSeconds: z.number().int(),
});
