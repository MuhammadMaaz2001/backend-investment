import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { STATEMENT_MAX_RANGE_YEARS, STATEMENT_MAX_REQUESTS_PER_HOUR } from "../config/constants";
import { AppError, NotFoundError, TooManyRequestsError, UnsupportedCharactersError } from "../errors/AppError";
import { getRedis } from "../lib/redis";
import { deleteObject, putObject } from "../lib/s3";
import { UnsupportedTextError, isPrintable } from "../lib/pdfFonts";
import { resolveOwnInvestorProfile } from "../investors/service";
import { UNPRINTABLE_PLACEHOLDER } from "../investments/paymentInstructionsPdf";
import { isoDay } from "../payouts/cadence";
import { getDocumentDownload } from "../portfolio/documents";
import { enqueueDispatch, notify } from "../notifications/service";
import { loadCashStatement, type CashEntry, type StatementTotals } from "./entries";
import { cashStatementDocument, longDate, usd } from "./document";
import { ACCOUNT_STATEMENT_TITLE, PAYOUT_ADVICE_TITLE, renderStatementPdf, type StatementDocument } from "./pdf";
import { BRAND } from "../config/brand";

/**
 * Statements (Slice 4, 6.5). Two kinds, both PDFs kept privately under a RANDOM key (never derived from an id), with
 * the SHA-256 of exactly the stored bytes in the `statements` row, written once and never changed:
 *   - a payout advice, one per paid payout, generated after the payout is marked paid (jobs/statements.ts, with a
 *     sweep behind it) - the unique `payout_id` makes a second one impossible however often it is asked for;
 *   - an account statement for any date range the investor asks for (at most 5 years, at most 10 an hour), cash entries
 *     only, read from ledger postings (statements/entries.ts) so its totals are the ledger's.
 * Both print the investor's RFID. Neither carries any figure of the returns engine.
 */

export { usd, longDate } from "./document";
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const newKey = () => `statements/${randomBytes(24).toString("base64url")}.pdf`;

export const printable = async (text: string) => ((await isPrintable(text)) ? text : UNPRINTABLE_PLACEHOLDER);

/** The investor as the documents name them: a company by its registered name, a person by their own, and their RFID. */
export async function whoIs(investor: { id: string; fullName: string; investorRfid: string | null }) {
  const kyc = await prisma.kycProfile.findUnique({ where: { investorId: investor.id }, include: { companyKyc: true } });
  const company = kyc?.kycType === "business" ? kyc.companyKyc?.companyName?.trim() || null : null;
  return {
    name: await printable(company ?? investor.fullName),
    contact: company ? await printable(investor.fullName) : null,
    rfid: investor.investorRfid ?? "Not issued yet",
  };
}

export type Who = Awaited<ReturnType<typeof whoIs>>;
/** An amount as `usd` prints it. */
export type Money = Parameters<typeof usd>[0];

export function detailsFor(who: Who, company: boolean) {
  return [
    { label: company ? "Company" : "Investor", value: who.name },
    ...(who.contact ? [{ label: "Contact", value: who.contact }] : []),
    { label: "Your RFID", value: who.rfid, bold: true },
  ];
}

export async function render(doc: StatementDocument, createdAt: Date): Promise<Uint8Array> {
  try {
    return await renderStatementPdf(doc, createdAt);
  } catch (err) {
    if (!(err instanceof UnsupportedTextError)) throw err;
    const fields = [...new Set(err.items.map((i) => i.label ?? "Statement"))];
    throw new UnsupportedCharactersError(
      `We can't produce this document because some of the details use characters it can't print (${fields.join(", ")}). Please contact us at ${env.SUPPORT_EMAIL}.`,
      { fields },
    );
  }
}

// ---------------------------------------------------------------- account statement

export interface AccountStatementInput {
  from: Date;
  to: Date;
  investmentId?: string;
}

function addYearsUtc(d: Date, years: number): Date {
  const out = new Date(d);
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

export function checkStatementRange(from: Date, to: Date): void {
  if (from.getTime() > to.getTime()) {
    throw new AppError(422, "STATEMENT_RANGE_INVALID", "The start date must be on or before the end date.");
  }
  if (to.getTime() > addYearsUtc(from, STATEMENT_MAX_RANGE_YEARS).getTime()) {
    throw new AppError(422, "STATEMENT_RANGE_TOO_LONG", `A statement can cover at most ${STATEMENT_MAX_RANGE_YEARS} years. Please choose a shorter range.`);
  }
}

async function takeRequestSlot(investorId: string): Promise<void> {
  const key = `statement_requests:${investorId}`;
  const redis = getRedis();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 3600);
  if (count > STATEMENT_MAX_REQUESTS_PER_HOUR) {
    throw new TooManyRequestsError("You have asked for statements too many times in the last hour. Please try again later.", await redis.ttl(key));
  }
}

function statementView(s: { id: string; periodStart: Date | null; periodEnd: Date | null; investmentId: string | null; generatedAt: Date }, internalRef: string | null) {
  return { id: s.id, kind: "statement" as const, title: "Account statement", periodStart: isoDay(s.periodStart ?? s.generatedAt), periodEnd: isoDay(s.periodEnd ?? s.generatedAt), investmentId: s.investmentId, internalRef, generatedAt: s.generatedAt.toISOString() };
}

/** The account statement's document, from what was read for it: no database, no clock. */
export function accountStatementDocument(input: { who: Who; from: Date; to: Date; internalRef: string | null; entries: CashEntry[]; totals: StatementTotals; now: Date }): StatementDocument {
  const { who, internalRef } = input;
  return cashStatementDocument({
    title: ACCOUNT_STATEMENT_TITLE,
    issuedOn: longDate(input.now),
    subject: `Account statement ${isoDay(input.from)} to ${isoDay(input.to)}`,
    intro: "Your cash entries for the period below: deposits, the activation of your investment, payouts and refunds. All amounts are in USD. This statement does not show profit or returns.",
    details: [
      ...detailsFor(who, Boolean(who.contact)),
      { label: "Period", value: `${longDate(input.from)} to ${longDate(input.to)}` },
      ...(internalRef ? [{ label: "Investment", value: internalRef }] : [{ label: "Covers", value: "All your investments" }]),
    ],
    entries: input.entries,
    totals: input.totals,
    supportEmail: env.SUPPORT_EMAIL,
  });
}

export async function generateAccountStatement(userId: string, input: AccountStatementInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  checkStatementRange(input.from, input.to);
  let internalRef: string | null = null;
  if (input.investmentId) {
    const own = await prisma.investment.findFirst({ where: { id: input.investmentId, investorId: investor.id }, select: { internalRef: true } });
    if (!own) throw new NotFoundError("Investment");
    internalRef = own.internalRef;
  }
  await takeRequestSlot(investor.id);

  const { entries, totals } = await loadCashStatement(investor.id, { from: input.from, to: input.to, investmentId: input.investmentId });
  const who = await whoIs(investor);
  const now = new Date();
  const bytes = await render(accountStatementDocument({ who, from: input.from, to: input.to, internalRef, entries, totals, now }), now);

  const key = newKey();
  await putObject(key, Buffer.from(bytes), "application/pdf");
  try {
    const row = await prisma.statement.create({
      data: { investorId: investor.id, kind: "transaction_ledger", periodStart: input.from, periodEnd: input.to, fileKey: key, contentHash: sha256(bytes), investmentId: input.investmentId ?? null, generatedAt: now },
    });
    return { statement: statementView(row, internalRef), totals };
  } catch (err) {
    await deleteObject(key).catch(() => undefined);
    throw err;
  }
}

export async function listStatements(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const rows = await prisma.statement.findMany({
    where: { investorId: investor.id, kind: "transaction_ledger" },
    include: { investment: { select: { internalRef: true } } },
    orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
  });
  return { statements: rows.map((s) => statementView(s, s.investment?.internalRef ?? null)) };
}

export function getStatementDownload(userId: string, id: string) {
  return getDocumentDownload(userId, "statement", id);
}

// ---------------------------------------------------------------- payout advice

/** The payout advice's document, from what was read for it: no database, no clock. `packageName` is already printable. */
export function payoutAdviceDocument(input: {
  who: Who;
  internalRef: string;
  packageName: string;
  payout: { netAmount: Money; taxWithheld: Money; paidDate: Date; coveredFrom: Date; coveredThrough: Date };
  now: Date;
}): StatementDocument {
  const { who, payout } = input;
  return {
    title: PAYOUT_ADVICE_TITLE,
    issuedOn: longDate(input.now),
    subject: `Payout advice for investment ${input.internalRef}`,
    intro: "This is to tell you that a payout on your investment has been paid to your bank account on file. It is not an invoice.",
    details: [...detailsFor(who, Boolean(who.contact)), { label: "Investment", value: input.internalRef }, { label: "Package", value: input.packageName }],
    highlight: { label: "Amount paid", value: usd(payout.netAmount), hint: `Paid to the bank account you have on file with ${BRAND.company}.` },
    sections: [
      {
        kind: "details",
        heading: "Payout details",
        rows: [
          { label: "Paid on", value: longDate(payout.paidDate) },
          { label: "Period covered", value: `${longDate(payout.coveredFrom)} to ${longDate(payout.coveredThrough)}` },
          { label: "Tax withheld", value: usd(payout.taxWithheld) },
          { label: "Net amount paid", value: usd(payout.netAmount), bold: true },
        ],
      },
    ],
    notes: [`Your bank may take a little time to show the payment. ${BRAND.Company} pays any bank charges for sending it.`],
    supportEmail: env.SUPPORT_EMAIL,
  };
}

/**
 * The advice for one paid payout. Idempotent and safe to run twice at once: a payout that already has one is left
 * alone, and if two runs race the unique `payout_id` keeps one row and the loser removes the file it wrote. A payout that
 * is not paid has none. (A payout the bank returned and that was paid again keeps its first advice, which stays an
 * accurate record of what was told to the investor then.)
 */
export async function generatePayoutAdvice(payoutId: string): Promise<"created" | "exists" | "not_paid"> {
  const payout = await prisma.payout.findUnique({
    where: { id: payoutId },
    include: { statement: { select: { id: true } }, investment: { include: { package: { select: { name: true } }, investor: true } } },
  });
  if (!payout || payout.status !== "paid" || !payout.paidDate) return "not_paid";
  if (payout.statement) return "exists";

  const investor = payout.investment.investor;
  const who = await whoIs(investor);
  const now = new Date();
  const bytes = await render(
    payoutAdviceDocument({ who, internalRef: payout.investment.internalRef, packageName: await printable(payout.investment.package.name), payout: { ...payout, paidDate: payout.paidDate }, now }),
    now,
  );

  const key = newKey();
  await putObject(key, Buffer.from(bytes), "application/pdf");
  const created = await prisma.statement.createMany({
    data: [{ investorId: payout.investment.investorId, kind: "payout_advice", periodStart: payout.coveredFrom, periodEnd: payout.coveredThrough, fileKey: key, contentHash: sha256(bytes), investmentId: payout.investmentId, payoutId: payout.id, generatedAt: now }],
    skipDuplicates: true,
  });
  if (created.count === 0) {
    await deleteObject(key).catch(() => undefined);
    return "exists";
  }
  // The investor is told in the app that a document is ready (by the one run that wrote it, so never twice).
  const written = await prisma.statement.findUnique({ where: { payoutId: payout.id }, select: { id: true } });
  if (written) {
    try {
      const { notificationIds } = await prisma.$transaction((tx) => notify(tx, { type: "investor.statement_ready", userId: investor.userId, payload: { statementId: written.id, investmentId: payout.investmentId } }));
      await enqueueDispatch(notificationIds);
    } catch (err) {
      // The document exists and is in their documents list; a missed bell entry must not make the job run again.
      console.error("[statements] could not write the 'statement ready' notice:", err instanceof Error ? err.name : "unknown");
    }
  }
  return "created";
}

/** Paid payouts that have no advice yet, oldest first: what the sweep hands back to the job. */
export async function findPaidPayoutsWithoutAdvice(limit = 200): Promise<{ id: string }[]> {
  return prisma.payout.findMany({ where: { status: "paid", statement: null }, select: { id: true }, orderBy: { updatedAt: "asc" }, take: limit });
}
