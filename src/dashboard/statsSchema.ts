import { z } from "zod";
import { BRAND } from "../config/brand";

// Response shapes for GET /admin/dashboard/stats and GET /dashboard/stats (dashboard/stats.ts).

const money = z.string().meta({ description: "USD to two decimal places." });
const month = z.string().regex(/^\d{4}-\d{2}$/).meta({ description: "YYYY-MM (UTC)." });
const range = z.object({ min: money, max: money });

const kycRow = z.object({ draft: z.number().int(), submitted: z.number().int(), under_review: z.number().int(), awaiting_second_approval: z.number().int(), approved: z.number().int(), rejected: z.number().int(), more_info_requested: z.number().int() });

export const adminStatsResponseSchema = z
  .object({
    generatedAt: z.string(),
    money: z
      .object({
        currency: z.literal("USD"),
        committed: z.object({ amount: money, investments: z.number().int() }).meta({ description: "Signed investments that still stand (signed up to matured): their principal." }),
        received: z.object({ amount: money }).meta({ description: "What has actually arrived for those investments." }),
        pendingFunding: z.object({ amount: money, investments: z.number().int() }).meta({ description: "Signed and waiting on their money: the part of the principal that has not arrived yet." }),
      })
      .nullable()
      .meta({ description: "Null unless the viewer holds finance_admin, admin or super_admin." }),
    aumByMonth: z
      .array(z.object({ month, asOf: z.string().meta({ description: "The day the figure is as of: the month's last day, or today for the month still running." }), amount: money.meta({ description: "The sum of every investor's locked_principal ledger balance at that day, from postings." }) }))
      .nullable()
      .meta({ description: "The last 12 months, oldest first. Null for roles without ledger access." }),
    payoutsDueThisQuarter: z
      .object({ quarterStart: z.string(), quarterEnd: z.string(), count: z.number().int(), amount: money, notYetPaid: z.object({ count: z.number().int(), amount: money }) })
      .nullable()
      .meta({ description: "Payout lines whose payment date (the day after the period they cover) falls in the current calendar quarter, cancelled ones left out." }),
    agentIntroducedCapital: z
      .object({
        currency: z.literal("USD"),
        activePrincipal: money.meta({ description: "The principal of active investments that carry an agent (the agent frozen when the investor committed). Matured, withdrawn and early-exited investments are not counted." }),
        investments: z.number().int(),
        investors: z.number().int(),
        agents: z.number().int().meta({ description: "Agents with at least one active investment." }),
        totalActivePrincipal: money.meta({ description: "The principal of all active investments, with or without an agent." }),
        shareOfActivePrincipal: z.string().nullable().meta({ description: "activePrincipal as a percentage of totalActivePrincipal, to two decimals; null when nothing is active." }),
      })
      .nullable()
      .meta({ description: "Null unless the viewer holds finance_admin, admin or super_admin." }),
    commissionPayable: z
      .object({
        currency: z.literal("USD"),
        payable: z.object({ amount: money, commissions: z.number().int() }).meta({ description: "Commission recorded and not yet paid or taken back: what the ledger's agent commission_payable accounts hold." }),
        dueNow: z.object({ amount: money, commissions: z.number().int(), agents: z.number().int() }).meta({ description: "The part past its payable date and not yet in a batch under decision: what the next batch build picks up (or what is already in the draft). `commissions` is the size of GET /admin/commissions?dueNow=true, and `amount` its total." }),
        inBatches: z.object({ amount: money, commissions: z.number().int() }).meta({ description: "The part in a batch waiting for approval or approved and on its way to be paid." }),
        owedBack: z.object({ amount: money, debts: z.number().int() }).meta({ description: `What agents owe ${BRAND.company} after a paid commission was taken back, still open.` }),
      })
      .nullable()
      .meta({ description: "Null unless the viewer holds finance_admin, admin or super_admin." }),
    investorsByCountry: z.array(z.object({ country: z.string(), investors: z.number().int(), approved: z.number().int() })).nullable().meta({ description: "Investors with a KYC/KYB case, by country: the country of residence on the KYC form (an individual), or the country of incorporation (a business); only a case with no such answer yet falls back to the country the account was opened with. ISO code where the text can be placed, \"unknown\" where nothing is on file. Null unless the viewer holds compliance_admin, admin or super_admin." }),
    kycByStatus: z.object({ individual: kycRow, business: kycRow }).nullable().meta({ description: "KYC (individual) and KYB (business) cases by status (awaiting_second_approval = a High-risk case approved by one person, waiting for a second). Null unless the viewer holds compliance_admin, admin or super_admin." }),
    highRiskInvestors: z.number().int().nullable().meta({ description: "Cases whose effective risk level is high. Null unless the viewer holds compliance_admin, admin or super_admin." }),
  })
  .meta({ id: "AdminDashboardStats" });

export const investorStatsResponseSchema = z
  .object({
    asOf: z.string(),
    memberSince: z.string().meta({ description: "The day the account was created." }),
    upcomingPayouts: z
      .array(
        z.object({
          investmentId: z.string().uuid(),
          internalRef: z.string(),
          packageName: z.string(),
          state: z.enum(["scheduled", "being_prepared", "on_its_way"]),
          expectedDate: z.string(),
          periodEnd: z.string(),
          range,
          amount: money.nullable().meta({ description: "Only once the payout has been prepared for sending; otherwise the estimate is `range`." }),
          holdMessage: z.string().nullable().meta({ description: "Plain text when we have paused this payout and chose to tell you why; null otherwise. It is the whole message: there is nothing more to show." }),
        }),
      )
      .meta({ description: "Each paying investment's next payout, soonest first: the same as `nextPayout` in the portfolio." }),
    upcomingByMonth: z
      .array(
        z.object({
          month,
          min: money,
          max: money,
          amount: money.nullable().meta({ description: "The month's total, only once every payout in it has been raised for approval or sent; null otherwise (the estimate is `min`..`max`)." }),
          count: z.number().int().meta({ description: "How many payouts are expected in the month." }),
        }),
      )
      .meta({
        description:
          "This month and the eleven after it, oldest first, every month listed. Every payout still expected on every investment (not only the next one), by the month it is expected in; a payout being prepared after its expected day counts in this month. Each range is worked out as the portfolio's next payout and remaining range are (from the range signed for, in whole dollars, the minimum rounded down and the maximum up). An estimate, not a promise.",
      }),
    allocationByCategory: z
      .array(
        z.object({
          categoryId: z.string().uuid(),
          name: z.string(),
          amount: money.meta({ description: "What the investor's running investments deployed into this category when each was activated." }),
          share: z.string().meta({ description: "This category's part of the total, as a fraction to four decimals (\"0.4000\" = 40%). Rounded, so the shares can add up to a hair over or under 1." }),
        }),
      )
      .meta({
        description:
          "Where the investor's running capital sits, largest first: the amounts each running investment (active, or matured and not yet settled) put into each category at activation, from the ledger, added up. They add up to the capital still locked in those investments. A later change to a package's mix does not change them; profit is never in them.",
      }),
    paidToDate: money.meta({ description: "Every payout paid so far on all the investor's investments, closed ones included - the same figure as `/portfolio`'s `totals.paidToDate`. The months below add up to this, or to less when something was paid more than 12 months ago." }),
    paidByMonth: z.array(z.object({ month, amount: money })).meta({ description: "Payouts really paid, by the month they were paid, for the last 12 months, oldest first." }),
    projectedAtMaturity: z.object({
      investments: z.array(z.object({ investmentId: z.string().uuid(), internalRef: z.string(), packageName: z.string(), maturityDate: z.string().nullable(), principal: money, min: money, max: money })),
      total: z.object({ principal: money, min: money, max: money }),
    }).meta({ description: "Principal plus the lowest and highest of the payouts still to come, worked out from the return range signed for. An estimate, not a promise." }),
  })
  .meta({ id: "InvestorDashboardStats" });

export const assignableAdminsResponseSchema = z.object({ admins: z.array(z.object({ id: z.string().uuid(), name: z.string() })) }).meta({ id: "AssignableAdmins" });
