import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  accountIdParamSchema,
  accountPostingsQuerySchema,
  accountPostingsResponseSchema,
  journalQuerySchema,
  journalPeopleResponseSchema,
  journalResponseSchema,
  journalTypesResponseSchema,
  listAccountsQuerySchema,
  listAccountsResponseSchema,
  trialBalanceQuerySchema,
  trialBalanceResponseSchema,
} from "../ledger/generalLedger/schema";
import { BRAND } from "../config/brand";

// The general ledger (/admin/ledger/accounts, /journal, /accounts/{accountId}/postings, /trial-balance). Built with the same shared pieces as
// document.ts, passed in so this file stays a plain list.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
}

export function generalLedgerPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const COMMON =
    `role: finance_admin | admin | super_admin (a compliance admin has no access). Read-only. Amounts are USD with two decimals. A day is a UTC calendar day, and a transaction counts on the day it was posted. Accounts are grouped in six classes: assets and deployed cash, owed to investors, owed to agents, ${BRAND.companyLabel} income and equity, expenses, suspense and memo. No response carries an email, a bank detail or an identity number; an administrator is named by id and name.`;

  return {
    "/admin/ledger/accounts": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "Chart of accounts",
        description: `${COMMON} Every ledger account with its owner in words (an investor by name and RFID, a package, a category, an agent by name and code, or ${BRAND.companyLabel}), its stored balance and when it was last posted to, sorted by class, owner type, owner name and account. \`classes\` totals every class over everything the filters match; \`ledgerCheck\` is over the whole ledger and is always balanced. Paginated.`,
        security: [bearerAuth],
        requestParams: { query: listAccountsQuerySchema },
        responses: { "200": json("The accounts", listAccountsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/ledger/accounts/{accountId}/postings": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "One account's postings with a running balance",
        description: `${COMMON} The account's postings between \`from\` and \`to\` (both optional; \`to\` defaults to today), oldest first, each with its transaction, source and the balance after it. The opening balance is at the end of the day before \`from\`, the closing balance at the end of \`to\`; balances are in the account's normal side. Paginated; the running balance is right on every page. 404 for an account that does not exist.`,
        security: [bearerAuth],
        requestParams: { path: accountIdParamSchema, query: accountPostingsQuerySchema },
        responses: { "200": json("The postings", accountPostingsResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/ledger/journal/types": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "Transaction types in the journal",
        description: `${COMMON} Every transaction type that has been posted at least once, each with its plain label, sorted by label, for the journal's type filter (\`type\` takes the value).`,
        security: [bearerAuth],
        responses: { "200": json("The types", journalTypesResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/ledger/journal/people": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "Makers and checkers in the journal",
        description: `${COMMON} Every administrator recorded as maker or checker on at least one ledger booking, whatever their role (finance admins included), once each, as id and name, sorted by name, for the journal's \`maker\` and \`checker\` filters (they take the id; \`system\` finds the bookings with no maker or no checker).`,
        security: [bearerAuth],
        responses: { "200": json("The people", journalPeopleResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/ledger/journal": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "The journal",
        description: `${COMMON} Ledger transactions, newest first, each with its postings (the account in words, debit, credit), its source with the admin screen it opens (\`source.link\`: a kind and an id, plus the batch or investment it sits under), and the maker and checker where they were recorded (null for what a webhook or a job books on its own; a profit accrual carries the people who approved its period). Filters: a date range, transaction types, sources, a source id, an account, part of the reference, maker, checker (a user id, or \`system\` for the bookings with none recorded). \`totals\` covers every transaction the filters match. Paginated.`,
        security: [bearerAuth],
        requestParams: { query: journalQuerySchema },
        responses: { "200": json("The transactions", journalResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/ledger/trial-balance": {
      get: op({
        tags: ["Admin Ledger"],
        summary: "Trial balance as of a day",
        description: `${COMMON} Every account's balance at the end of \`asOf\` (today when left out; a future day is 422), read from postings: a debit balance in the Debit column, a credit balance in the Credit column, subtotals by class, and totals that are always equal. \`aum\` is the assets-under-management check from the same balances, as the dashboard shows it (for today, the same figures). For today, \`storedBalances.mismatches\` counts accounts whose stored balance differs from their postings (always 0). Paginated; the totals cover every account.`,
        security: [bearerAuth],
        requestParams: { query: trialBalanceQuerySchema },
        responses: { "200": json("The trial balance", trialBalanceResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
  };
}
