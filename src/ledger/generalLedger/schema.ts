import { z } from "zod";
import {
  LedgerAccountType,
  LedgerOwnerType,
  LedgerSourceType,
} from "../../generated/prisma/client";
import { optionalString } from "../../lib/zod";
import { ACCOUNT_CLASSES } from "./chart";
import { BRAND } from "../../config/brand";

// ==========================================================
// The general ledger (/admin/ledger/accounts, /journal, /accounts/{accountId}/postings, /trial-balance): read-only views of the double-entry
// ledger for finance_admin | admin | super_admin. Every amount is USD with two decimals as a string. Days are UTC calendar days: a transaction
// counts on the day it was posted. No response carries an email, a bank detail or an identity number; an administrator is named by id and name.
// ==========================================================

const ownerTypeEnum = z.enum(
  Object.values(LedgerOwnerType) as [LedgerOwnerType, ...LedgerOwnerType[]],
);
const accountTypeEnum = z.enum(
  Object.values(LedgerAccountType) as [
    LedgerAccountType,
    ...LedgerAccountType[],
  ],
);
const sourceTypeEnum = z.enum(
  Object.values(LedgerSourceType) as [LedgerSourceType, ...LedgerSourceType[]],
);
const classEnum = z.enum(ACCOUNT_CLASSES);
const sideEnum = z.enum(["debit", "credit"]);

const todayUtc = () => new Date().toISOString().slice(0, 10);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be a date such as 2027-03-31")
  .refine(
    (s) =>
      !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
      new Date(`${s}T00:00:00Z`).toISOString().startsWith(s),
    "Must be a real date",
  );

const page = z.coerce.number().int().min(1).default(1);
const pageSize = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

/** `a,b,c` -> a list (one value is a list of one). */
const commaList = z.string().transform((s) =>
  s
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean),
);

const from = optionalString(day).meta({
  description: "First day (UTC), inclusive.",
});
const to = optionalString(day).meta({
  description: "Last day (UTC), inclusive.",
});
const fromNotAfterTo = [(q: { from?: string; to?: string }) => !q.from || !q.to || q.from <= q.to, { message: "The first day must not be after the last day", path: ["from"] }] as [
  (q: { from?: string; to?: string }) => boolean,
  { message: string; path: string[] },
];

/** A person's user id, or `system`: the bookings recorded against no one. */
const personOrSystem = z.union([z.literal("system"), z.string().uuid()]);

// ---------- Queries ----------

export const listAccountsQuerySchema = z.object({
  class: optionalString(classEnum).meta({
    description: "Only accounts of this class.",
  }),
  ownerType: optionalString(ownerTypeEnum),
  accountType: optionalString(accountTypeEnum),
  search: optionalString(z.string().trim().min(1).max(100)).meta({
    description:
      `Part of an investor's name or RFID, a package or category name, an agent's name or code, or ${BRAND.companyLabel}. Never an email.`,
  }),
  hideZero: optionalString(z.enum(["true", "false"])).meta({
    description: "true leaves out accounts whose balance is zero.",
  }),
  page,
  pageSize: pageSize(200, 50),
});
export type ListAccountsQuery = z.infer<typeof listAccountsQuerySchema>;

export const journalQuerySchema = z
  .object({
    from,
    to,
    type: optionalString(
      commaList.pipe(
        z
          .array(
            z
              .string()
              .regex(/^[a-z_]+$/)
              .max(64),
          )
          .min(1),
      ),
    ).meta({
      description:
        "Transaction types, comma-separated (e.g. `profit_accrual,payout_paid`).",
    }),
    sourceType: optionalString(
      commaList.pipe(z.array(sourceTypeEnum).min(1)),
    ).meta({
      description:
        "Sources, comma-separated: investment, payout, withdrawal, refund, commission, distribution, reconciliation, manual (a manual correction), settlement (maturity or early exit).",
    }),
    sourceId: optionalString(z.string().uuid()),
    accountId: optionalString(z.string().uuid()).meta({
      description: "Only transactions with a posting to this account.",
    }),
    reference: optionalString(z.string().trim().min(1).max(64)).meta({
      description:
        "Part of the transaction's reference (an investment, batch or correction reference).",
    }),
    maker: optionalString(personOrSystem).meta({
      description:
        "The administrator recorded as maker (user id), or `system` for the bookings with no maker (a webhook's, a job's, a request the system raised).",
    }),
    checker: optionalString(personOrSystem).meta({
      description:
        "The administrator recorded as checker (user id), or `system` for the bookings with no checker.",
    }),
    page,
    pageSize: pageSize(100, 25),
  })
  .refine(...fromNotAfterTo);
export type JournalQuery = z.infer<typeof journalQuerySchema>;

export const accountIdParamSchema = z.object({ accountId: z.string().uuid() });

export const accountPostingsQuerySchema = z
  .object({ from, to, page, pageSize: pageSize(200, 50) })
  .refine(...fromNotAfterTo);
export type AccountPostingsQuery = z.infer<typeof accountPostingsQuerySchema>;

export const trialBalanceQuerySchema = z.object({
  asOf: optionalString(
    day.refine((s) => s <= todayUtc(), "Cannot be in the future"),
  ).meta({
    description:
      "The day (UTC) whose closing balances are shown; today when left out. A future day is refused (422).",
  }),
  page,
  pageSize: pageSize(500, 100),
});
export type TrialBalanceQuery = z.infer<typeof trialBalanceQuerySchema>;

// ---------- Response shapes ----------

const money = z.string().meta({ description: "USD, two decimals." });

export const glActorEntity = z.object({
  id: z.string().uuid(),
  name: z
    .string()
    .meta({
      description:
        'The administrator\'s name; "An administrator" when they have none; "System" for the automated actor.',
    }),
});

const ownerEntity = z.object({
  type: ownerTypeEnum,
  id: z.string().uuid(),
  name: z.string(),
  rfid: z.string().nullable(),
  agentCode: z.string().nullable(),
  label: z
    .string()
    .meta({
      description:
        `One line: "Chika Obi (BX-RFID-123456)", "Ngozi Eze (BXA-92UV8V)", "${BRAND.companyLabel}".`,
    }),
  link: z
    .object({
      kind: z.enum(["investor", "package", "category", "agent"]),
      id: z.string().uuid(),
    })
    .nullable()
    .meta({
      description:
        `The admin screen for this owner; null for ${BRAND.company}, and for a package or category when the viewer's role cannot open it.`,
    }),
});

const accountRefEntity = z.object({
  id: z.string().uuid(),
  accountType: accountTypeEnum,
  label: z
    .string()
    .meta({ description: "The account in words, e.g. `Locked principal`." }),
  class: classEnum,
  normalSide: sideEnum.meta({
    description:
      "The side that increases it: a debit-normal account's balance is debits less credits, a credit-normal one's credits less debits.",
  }),
  owner: ownerEntity,
});

const sourceEntity = z.object({
  type: sourceTypeEnum,
  id: z.string().uuid(),
  label: z.string(),
  link: z
    .object({
      kind: z.enum([
        "investment",
        "settlement",
        "payout",
        "withdrawal",
        "refund",
        "profit_period",
        "reconciliation",
        "ledger_correction",
        "commission",
        "commission_payment",
      ]),
      id: z.string().uuid(),
      parentId: z
        .string()
        .uuid()
        .nullable()
        .meta({
          description:
            "The record it sits under: a payout's or commission payment's batch, a settlement's investment.",
        }),
    })
    .nullable(),
});

const classTotalEntity = z.object({
  class: classEnum,
  label: z.string(),
  normalSide: sideEnum,
  accountCount: z.number().int(),
  balance: money.meta({
    description: "The sum of the balances, in the class's normal side.",
  }),
  debit: money,
  credit: money,
});

export const listAccountsResponseSchema = z.object({
  currency: z.string(),
  readAt: z.string().datetime(),
  classes: z
    .array(classTotalEntity)
    .meta({
      description:
        "Every class, totals over every account the filters match (not only this page).",
    }),
  accounts: z.array(
    accountRefEntity.extend({
      balance: money.meta({
        description: "The stored balance, in the account's normal side.",
      }),
      debit: money.meta({
        description:
          "The balance as a trial balance prints it: in the Debit column when debits exceed credits.",
      }),
      credit: money,
      lastPostedAt: z.string().datetime().nullable(),
    }),
  ),
  ledgerCheck: z
    .object({ debit: money, credit: money, balanced: z.boolean() })
    .meta({
      description:
        "Over every account, whatever the filters: the debit and credit balances, which are always equal.",
    }),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

const postingEntity = z.object({
  id: z.string().uuid(),
  account: accountRefEntity,
  debit: money.nullable(),
  credit: money.nullable(),
});

export const journalResponseSchema = z.object({
  currency: z.string(),
  transactions: z.array(
    z.object({
      id: z.string().uuid(),
      type: z.string(),
      typeLabel: z.string(),
      reference: z.string().nullable(),
      transactionDate: z.string().datetime(),
      createdAt: z.string().datetime(),
      remarks: z.string().nullable(),
      source: sourceEntity.nullable(),
      maker: glActorEntity.nullable(),
      checker: glActorEntity.nullable(),
      postings: z.array(postingEntity).meta({ description: "Debits first." }),
      totals: z.object({ debit: money, credit: money }),
    }),
  ),
  totals: z
    .object({ debit: money, credit: money })
    .meta({
      description:
        "Over every transaction the filters match (not only this page).",
    }),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

export const accountPostingsResponseSchema = z.object({
  currency: z.string(),
  account: accountRefEntity.extend({
    balance: money.meta({ description: "The stored balance now." }),
  }),
  from: z.string().nullable(),
  to: z.string(),
  openingBalance: money.meta({
    description:
      "At the end of the day before `from` (zero when `from` is left out), in the account's normal side.",
  }),
  closingBalance: money.meta({ description: "At the end of `to`." }),
  periodTotals: z.object({ debit: money, credit: money }),
  postings: z
    .array(
      z.object({
        id: z.string().uuid(),
        transactionId: z.string().uuid(),
        transactionDate: z.string().datetime(),
        type: z.string(),
        typeLabel: z.string(),
        reference: z.string().nullable(),
        remarks: z.string().nullable(),
        source: sourceEntity.nullable(),
        debit: money.nullable(),
        credit: money.nullable(),
        runningBalance: money.meta({
          description:
            "The balance after this posting, in the account's normal side.",
        }),
      }),
    )
    .meta({
      description: "Oldest first; the running balance is right on every page.",
    }),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

export const trialBalanceResponseSchema = z.object({
  currency: z.string(),
  asOf: z.string(),
  readAt: z.string().datetime(),
  classes: z.array(
    classTotalEntity.omit({ accountCount: true, balance: true }),
  ),
  rows: z
    .array(
      z.object({
        account: accountRefEntity,
        balance: money.meta({ description: "In the account's normal side." }),
        debit: money,
        credit: money,
      }),
    )
    .meta({
      description:
        "Every account with a balance that day, by class, then owner, then account.",
    }),
  totals: z.object({
    debit: money,
    credit: money,
    difference: money.meta({ description: "Debit less credit. Always 0.00." }),
  }),
  storedBalances: z
    .object({
      mismatches: z
        .number()
        .int()
        .meta({
          description:
            "Accounts whose stored balance differs from their postings. Always 0.",
        }),
    })
    .nullable()
    .meta({
      description:
        "Only for today: the balances read from postings compared with the balances the ledger stores.",
    }),
  aum: z
    .object({
      identity: z.object({
        left: z.object({ capitalDeployed: money, payoutAdvance: money }),
        right: z.object({
          capitalLocked: money,
          profitAccrued: money,
          profitPayable: money,
          profitBuffer: money,
          bricketxShare: money,
          bricketxFunding: money,
          withdrawable: money,
          pendingWithdrawal: money,
          commissionPayable: money,
        }),
      }),
      reconciled: z.boolean(),
      difference: money,
    })
    .meta({
      description:
        "The assets-under-management check from the same balances, as the dashboard shows it (for today, the same figures).",
    }),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
});

export const journalTypesResponseSchema = z.object({
  types: z.array(
    z.object({
      type: z.string().meta({ description: "The value the journal's `type` filter takes." }),
      label: z.string().meta({ description: "The type in plain words, as the journal shows it." }),
    }),
  ).meta({ description: "Every transaction type that has been posted at least once, sorted by label." }),
});

export const journalPeopleResponseSchema = z.object({
  people: z.array(glActorEntity).meta({
    description: "Every administrator recorded as maker or checker on at least one booking, once each, sorted by name.",
  }),
});
