import type { StatementDocument, DetailRow } from "./pdf";
import type { CashEntry, StatementTotals } from "./entries";
import { BRAND } from "../config/brand";

/**
 * The document of a cash statement, built from entries read out of ledger postings: ONE builder for the account statement an investor asks for and
 * the monthly statement the batch job issues, so the two cannot disagree about what a line or a total means. A pure function: no database, no clock.
 * It carries no figure of the returns engine.
 */

export const usd = (value: string | { toFixed(dp: number): string }) => {
  const [whole, fraction] = (typeof value === "string" ? value : value.toFixed(2)).split(".");
  return `USD ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
};
export const longDate = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export const shortDate = (d: Date) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

export const CASH_STATEMENT_NOTES = [
  `Bank charges covered by ${BRAND.company} are charges that took a deposit below the amount you invested; ${BRAND.company} covered the difference, so the full amount was deployed.`,
  "If you paid more than you invested, the extra amount is not deployed; it appears as a refund once it has been sent back to you.",
];

const entryRow = (e: CashEntry) => ({
  cells: [shortDate(e.at), e.label, e.internalRef ?? "", `${e.signedAmount.isNeg() ? "-" : ""}${usd(e.amount)}`],
});

export interface CashStatementInput {
  title: string;
  issuedOn: string;
  subject: string;
  intro: string;
  /** Who and what the statement is for (investor, RFID, period...). */
  details: DetailRow[];
  entries: CashEntry[];
  totals: StatementTotals;
  /** Extra rows at the end of the capital totals, e.g. the capital held at the end of a month. */
  extraCapitalTotals?: DetailRow[];
  notes?: string[];
  supportEmail: string;
}

export function cashStatementDocument(input: CashStatementInput): StatementDocument {
  const { entries, totals } = input;
  const capital = entries.filter((e) => e.section === "capital");
  const payouts = entries.filter((e) => e.section === "payouts");
  const withdrawals = entries.filter((e) => e.section === "withdrawals");
  // Sized so a date, an investment reference and a twelve-digit amount each stay on one line; a long description wraps.
  const columns = [
    { title: "Date", width: 15 },
    { title: "Description", width: 42 },
    { title: "Investment", width: 17 },
    { title: "Amount", width: 26, align: "right" as const },
  ];

  return {
    title: input.title,
    issuedOn: input.issuedOn,
    subject: input.subject,
    intro: input.intro,
    details: input.details,
    sections: [
      { kind: "table", heading: "Your money in and out", columns, rows: capital.map((e) => entryRow(e)), emptyText: "There are no entries of this kind in this period." },
      {
        kind: "details",
        heading: "Totals",
        amounts: true,
        rows: [
          { label: "Deposits received", value: usd(totals.deposits) },
          { label: `Bank charges covered by ${BRAND.company}`, value: usd(totals.chargesCovered) },
          { label: "Deposits reversed by the bank", value: usd(totals.depositsReversed) },
          { label: "Capital deployed into your investment", value: usd(totals.deployed) },
          { label: "Refunds sent to you", value: usd(totals.refunds) },
          { label: "Refunds returned by the bank", value: usd(totals.refundsReturned) },
          { label: "Not yet deployed or refunded", value: usd(totals.capitalNet), bold: true },
          ...(input.extraCapitalTotals ?? []),
        ],
      },
      { kind: "table", heading: "Payouts", columns, rows: payouts.map((e) => entryRow(e)), emptyText: "No payouts were paid in this period." },
      {
        kind: "details",
        heading: "Payout totals",
        amounts: true,
        rows: [
          { label: "Payouts paid to you", value: usd(totals.payouts) },
          { label: "Payouts returned by the bank", value: usd(totals.payoutsReturned) },
          { label: "Net paid to you", value: usd(totals.payoutsNet), bold: true },
        ],
      },
      ...(withdrawals.length > 0
        ? [
            { kind: "table" as const, heading: "Principal withdrawn", columns, rows: withdrawals.map((e) => entryRow(e)), emptyText: "" },
            {
              kind: "details" as const,
              heading: "Withdrawal totals",
              amounts: true,
              rows: [
                { label: "Principal paid to your bank", value: usd(totals.withdrawals) },
                { label: "Withdrawals returned by the bank", value: usd(totals.withdrawalsReturned) },
                { label: "Net paid to you", value: usd(totals.withdrawalsNet), bold: true },
              ],
            },
          ]
        : []),
    ],
    notes: input.notes ?? CASH_STATEMENT_NOTES,
    supportEmail: input.supportEmail,
  };
}
