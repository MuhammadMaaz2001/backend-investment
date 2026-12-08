import { z } from "zod";
import { optionalString } from "../lib/zod";
import { BRAND } from "../config/brand";

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date in the form YYYY-MM-DD")
  .refine((v) => !Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, "That is not a real date")
  .transform((v) => new Date(`${v}T00:00:00Z`))
  .meta({ type: "string", description: "A calendar day, YYYY-MM-DD (UTC)." });

export const createStatementSchema = z.object({
  from: day,
  to: day,
  investmentId: optionalString(z.string().uuid()).meta({ description: "Limit the statement to one of your investments; leave out for all of them." }),
});
export type CreateStatementInput = z.infer<typeof createStatementSchema>;

export const statementIdParamsSchema = z.object({ id: z.string().uuid() });

const moneyString = z.string().meta({ description: "A USD amount with two decimals." });

export const statementEntity = z.object({
  id: z.string().uuid(),
  kind: z.literal("statement"),
  title: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  investmentId: z.string().uuid().nullable(),
  internalRef: z.string().nullable(),
  generatedAt: z.string(),
});

export const statementTotalsEntity = z
  .object({
    deposits: moneyString,
    depositsReversed: moneyString,
    chargesCovered: moneyString.meta({ description: `Bank charges ${BRAND.company} covered, so the full amount was deployed.` }),
    deployed: moneyString,
    refunds: moneyString,
    refundsReturned: moneyString,
    payouts: moneyString,
    payoutsReturned: moneyString,
    capitalNet: moneyString.meta({ description: "deposits + charges covered + refunds returned - deposits reversed - deployed - refunds: money received that is not yet deployed or refunded." }),
    payoutsNet: moneyString,
    withdrawals: moneyString.meta({ description: "Principal paid to your bank when an investment matured or was exited early." }),
    withdrawalsReturned: moneyString,
    withdrawalsNet: moneyString,
  })
  .meta({ description: "Sums of the ledger postings the statement lists, for the same days." });

export const createStatementResponseSchema = z.object({ statement: statementEntity, totals: statementTotalsEntity });
export const listStatementsResponseSchema = z.object({ statements: z.array(statementEntity) });
