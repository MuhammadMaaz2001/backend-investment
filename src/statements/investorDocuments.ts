import type { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { deleteObject, putObject } from "../lib/s3";
import { enqueueDispatch, notify } from "../notifications/service";
import type { NotificationEventType } from "../notifications/events";
import type { OutboundDestination } from "../payments/outbound";
import { formatPayoutFrequency } from "../lib/payoutFrequency";
import { formatRoiRange } from "../returns/terms";
import { INVESTMENT_CONFIRMATION_WORDING, SIGNING_CERTIFICATE_WORDING, WITHDRAWAL_CONFIRMATION_WORDING } from "./documentWording";
import { detailsFor, longDate, newKey, printable, render, sha256, usd, whoIs, type Money, type Who } from "./service";
import type { StatementDocument } from "./pdf";
import { additionalSigners, signerKeyOf, signerLabelOf } from "../lib/esignSigners";
import { BRAND } from "../config/brand";

/**
 * Three documents written for the investor (master spec 5.3), each a PDF kept privately under a random key with the SHA-256 of the stored
 * bytes, written once and never changed, by a background job after the transaction that caused it has committed (jobs/statements.ts),
 * with a sweep behind it:
 *   - the investment confirmation (kind `investment_certificate`): one per activated investment - who, which investment, the signed
 *     principal, tenure, dates, payout frequency and target return range;
 *   - the withdrawal confirmation: one per PAYMENT that paid a withdrawal - the amount, the day, why (maturity or early exit) and the last
 *     four characters of the account; the investor sees it only while that payment still stands (a bank return hides it);
 *   - the signing certificate: one per signed envelope - who signed, when, from which IP address, who else signed with them, the hash of
 *     the signed file and the envelope reference (the template version is not printed: the envelope keeps it, shown to admins). It has no
 *     bell of its own (the signing already told the investor).
 * None carries a figure of the returns engine, a pool, an agent, an email address or a whole account number.
 */

export type InvestorDocumentOutcome = "created" | "exists" | "not_ready";

type StatementRow = Omit<Prisma.StatementCreateManyInput, "fileKey" | "contentHash" | "generatedAt">;

/** Stores the file, then its row. False when another run wrote the row first: this run's file is removed again. */
async function store(row: StatementRow, bytes: Uint8Array, now: Date): Promise<boolean> {
  const key = newKey();
  await putObject(key, Buffer.from(bytes), "application/pdf");
  const created = await prisma.statement.createMany({ data: [{ ...row, fileKey: key, contentHash: sha256(bytes), generatedAt: now }], skipDuplicates: true });
  if (created.count === 0) {
    await deleteObject(key).catch(() => undefined);
    return false;
  }
  return true;
}

/** The bell entry, written by the one run that wrote the document. A missed one must not make the job run again: the document is listed anyway. */
async function tellInvestor(type: NotificationEventType, userId: string, statementId: string, investmentId: string): Promise<void> {
  try {
    const { notificationIds } = await prisma.$transaction((tx) => notify(tx, { type, userId, payload: { statementId, investmentId } }));
    await enqueueDispatch(notificationIds);
  } catch (err) {
    console.error("[statements] could not write the 'document ready' notice:", err instanceof Error ? err.name : "unknown");
  }
}

function addYearsUtc(d: Date, years: number): Date {
  const out = new Date(d);
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

const years = (n: number) => `${n} year${n === 1 ? "" : "s"}`;

/** The tenure between the start and the signed maturity date, in whole years (as activation set them); the agreed tenure when the dates are not a whole number of years apart. */
function tenureText(start: Date, signedMaturity: Date, agreed: number | null): string {
  for (let n = 1; n <= 50; n += 1) if (addYearsUtc(start, n).getTime() === signedMaturity.getTime()) return years(n);
  return agreed ? years(agreed) : `${longDate(start)} to ${longDate(signedMaturity)}`;
}

// ---------------------------------------------------------------- the investment confirmation

export async function generateInvestmentCertificate(investmentId: string, options: { notify?: boolean } = {}): Promise<InvestorDocumentOutcome> {
  if (await prisma.statement.findFirst({ where: { investmentId, kind: "investment_certificate" }, select: { id: true } })) return "exists";
  const investment = await prisma.investment.findUnique({ where: { id: investmentId }, include: { package: { select: { name: true, tenureYears: true } }, investor: true } });
  // Not activated, or signed before the range was frozen and not yet supplied by the super admin: the sweep finds it once it is.
  if (!investment?.startDate || !investment.maturityDate || investment.roiMinAnnual === null || investment.roiMaxAnnual === null) return "not_ready";

  const start = investment.startDate;
  // An early exit moves `maturityDate`; the confirmation records the date the agreement named.
  const signedMaturity = investment.originalMaturityDate ?? investment.maturityDate;
  const who = await whoIs(investment.investor);
  const now = new Date();
  const bytes = await render(
    investmentConfirmationDocument({
      who,
      internalRef: investment.internalRef,
      packageName: await printable(investment.package.name),
      principal: investment.principal,
      tenure: tenureText(start, signedMaturity, investment.chosenTenureYears ?? investment.package.tenureYears),
      startDate: start,
      signedMaturityDate: signedMaturity,
      payoutFrequency: formatPayoutFrequency(investment.payoutFrequency) ?? "Not set",
      roiRange: formatRoiRange({ min: investment.roiMinAnnual, max: investment.roiMaxAnnual }) ?? "",
      now,
    }),
    now,
  );

  const written = await store({ investorId: investment.investorId, kind: "investment_certificate", periodStart: start, periodEnd: signedMaturity, investmentId }, bytes, now);
  if (!written) return "exists";
  if (options.notify !== false) {
    const row = await prisma.statement.findFirst({ where: { investmentId, kind: "investment_certificate" }, select: { id: true } });
    if (row) await tellInvestor("investor.investment_certificate_ready", investment.investor.userId, row.id, investmentId);
  }
  return "created";
}

/** The investment confirmation's document, from what was read for it: no database, no clock. `packageName` is already printable. */
export function investmentConfirmationDocument(input: {
  who: Who;
  internalRef: string;
  packageName: string;
  principal: Money;
  tenure: string;
  startDate: Date;
  signedMaturityDate: Date;
  payoutFrequency: string;
  /** The signed range as formatRoiRange prints it. */
  roiRange: string;
  now: Date;
}): StatementDocument {
  const { who } = input;
  const wording = INVESTMENT_CONFIRMATION_WORDING;
  return {
    title: wording.title,
    issuedOn: longDate(input.now),
    subject: `Investment confirmation for investment ${input.internalRef}`,
    intro: wording.intro,
    details: [...detailsFor(who, Boolean(who.contact)), { label: "Investment", value: input.internalRef }, { label: "Package", value: input.packageName }],
    highlight: { label: "Principal", value: usd(input.principal), hint: "The amount on your signed agreement." },
    sections: [
      {
        kind: "details",
        heading: "Your investment",
        rows: [
          { label: "Tenure", value: input.tenure },
          { label: "Start date", value: longDate(input.startDate) },
          { label: "Maturity date", value: longDate(input.signedMaturityDate) },
          { label: "Payout frequency", value: input.payoutFrequency },
          { label: "Target annual return range", value: `${input.roiRange} a year` },
          { label: "Date issued", value: longDate(input.now) },
        ],
      },
    ],
    notes: [...wording.notes],
    supportEmail: env.SUPPORT_EMAIL,
  };
}

/** Activated investments with no confirmation and a signed range to print, oldest first: what the sweep hands back to the job. */
export async function findInvestmentCertificatesMissing(limit = 200): Promise<{ id: string }[]> {
  return prisma.investment.findMany({
    where: { startDate: { not: null }, maturityDate: { not: null }, roiMinAnnual: { not: null }, roiMaxAnnual: { not: null }, statements: { none: { kind: "investment_certificate" } } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
}

// ---------------------------------------------------------------- the withdrawal confirmation

/** The last four characters of the account the transfer was really sent to (never more of it). */
function accountEnding(destination: unknown): string | null {
  const value = ((destination as OutboundDestination | null)?.beneficiary?.iban ?? (destination as OutboundDestination | null)?.beneficiary?.accountNumber ?? "").replace(/\s+/g, "");
  return value.length > 4 ? value.slice(-4) : null;
}

/** A withdrawal confirmation the investor may see: its payment still stands (one the bank sent back after paying it is no longer `completed`). */
export const VISIBLE_WITHDRAWAL_CONFIRMATION = { kind: "withdrawal_confirmation" as const, paymentTransaction: { is: { status: "completed" as const } } };

export async function generateWithdrawalConfirmation(paymentId: string, options: { notify?: boolean } = {}): Promise<InvestorDocumentOutcome> {
  if (await prisma.statement.findUnique({ where: { paymentTransactionId: paymentId }, select: { id: true } })) return "exists";
  const payment = await prisma.paymentTransaction.findUnique({ where: { id: paymentId } });
  if (!payment || payment.settlesType !== "withdrawal" || payment.status !== "completed" || !payment.settlesId) return "not_ready";
  const withdrawal = await prisma.withdrawal.findUnique({
    where: { id: payment.settlesId },
    include: { settlement: { select: { kind: true } }, investment: { include: { package: { select: { name: true } }, investor: true } } },
  });
  // Only the payment that paid it: a withdrawal the bank returned and that was sent again is paid by its newer payment.
  if (!withdrawal || withdrawal.status !== "paid" || !withdrawal.paidDate || withdrawal.paymentTransactionId !== payment.id) return "not_ready";

  const investment = withdrawal.investment;
  const who = await whoIs(investment.investor);
  const now = new Date();
  const bytes = await render(
    withdrawalConfirmationDocument({
      who,
      internalRef: investment.internalRef,
      packageName: await printable(investment.package.name),
      amount: withdrawal.amount,
      paidDate: withdrawal.paidDate,
      earlyExit: withdrawal.settlement.kind === "early_exit",
      accountEnding: accountEnding(payment.destination),
      now,
    }),
    now,
  );

  const written = await store(
    { investorId: investment.investorId, kind: "withdrawal_confirmation", periodStart: withdrawal.paidDate, periodEnd: withdrawal.paidDate, investmentId: investment.id, withdrawalId: withdrawal.id, paymentTransactionId: payment.id },
    bytes,
    now,
  );
  if (!written) return "exists";
  if (options.notify !== false) {
    const row = await prisma.statement.findUnique({ where: { paymentTransactionId: payment.id }, select: { id: true } });
    if (row) await tellInvestor("investor.withdrawal_confirmation_ready", investment.investor.userId, row.id, investment.id);
  }
  return "created";
}

/** The withdrawal confirmation's document, from what was read for it: no database, no clock. `packageName` is already printable. */
export function withdrawalConfirmationDocument(input: {
  who: Who;
  internalRef: string;
  packageName: string;
  amount: Money;
  paidDate: Date;
  earlyExit: boolean;
  /** The last four characters of the account it was sent to, if known. */
  accountEnding: string | null;
  now: Date;
}): StatementDocument {
  const { who, accountEnding: ending } = input;
  const wording = WITHDRAWAL_CONFIRMATION_WORDING;
  return {
    title: wording.title,
    issuedOn: longDate(input.now),
    subject: `Withdrawal confirmation for investment ${input.internalRef}`,
    intro: wording.intro,
    details: [...detailsFor(who, Boolean(who.contact)), { label: "Investment", value: input.internalRef }, { label: "Package", value: input.packageName }],
    highlight: { label: "Amount paid", value: usd(input.amount), hint: `Paid to the bank account you have on file with ${BRAND.company}.` },
    sections: [
      {
        kind: "details",
        heading: "Withdrawal details",
        rows: [
          { label: "Paid on", value: longDate(input.paidDate) },
          { label: "Reason", value: input.earlyExit ? "Early exit" : "Maturity" },
          { label: "Paid to", value: ending ? `Bank account ending in ${ending}` : "Your bank account on file" },
          { label: "Bank charges", value: `Paid by ${BRAND.company}` },
          { label: "Amount paid", value: usd(input.amount), bold: true },
        ],
      },
    ],
    notes: [...wording.notes],
    supportEmail: env.SUPPORT_EMAIL,
  };
}

/** The payments of paid withdrawals with no confirmation, oldest first. */
export async function findWithdrawalConfirmationsMissing(limit = 200): Promise<{ id: string }[]> {
  const rows = await prisma.withdrawal.findMany({
    where: { status: "paid", paymentTransaction: { is: { status: "completed", withdrawalConfirmation: { is: null } } } },
    select: { paymentTransactionId: true },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  return rows.map((r) => ({ id: r.paymentTransactionId! }));
}

// ---------------------------------------------------------------- the signing certificate

/** The time of a signature as the certificate prints it: day, month, year and the time to the second, in UTC. */
export function signedAtText(d: Date): string {
  return `${longDate(d)}, ${d.toISOString().slice(11, 19)} UTC`;
}

/** An IPv4 address the server saw through an IPv6 socket (::ffff:203.0.113.5) is printed as the IPv4 address it is. */
export function printableIp(ip: string | null): string {
  if (!ip) return "Not recorded";
  return ip.replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i, "$1");
}

export async function generateSigningCertificate(envelopeId: string): Promise<InvestorDocumentOutcome> {
  if (await prisma.statement.findUnique({ where: { envelopeId }, select: { id: true } })) return "exists";
  const envelope = await prisma.esignEnvelope.findUnique({
    where: { id: envelopeId },
    include: { template: { select: { name: true, displayName: true, roles: true } }, recipients: true, investment: { include: { investor: true } } },
  });
  if (!envelope || envelope.status !== "completed" || !envelope.documentHash || !envelope.investment) return "not_ready";
  const signer = envelope.recipients.find((r) => r.role === "investor" && r.status === "signed");
  if (!signer?.signedDate) return "not_ready";

  const investment = envelope.investment;
  // No RFID: a first-time investor has none until their first activation, and this document never changes.
  const who = await whoIs(investment.investor);
  const signedBy = await printable(signer.displayName ?? investment.investor.fullName);
  // One line per signer besides the investor, in signing order: who signed with them, or "No" for one who didn't.
  const otherSignerRows: { label: string; value: string }[] = [];
  for (const role of additionalSigners(envelope.template.roles)) {
    const recipient = envelope.recipients.find((r) => r.role === signerKeyOf(role) && r.status === "signed");
    const name = recipient?.displayName ? await printable(recipient.displayName) : null;
    otherSignerRows.push({
      label: await printable(signerLabelOf(role)),
      value: recipient ? (name ? `Yes – ${name}, in the same signing session` : "Yes, in the same signing session") : "No",
    });
  }
  const now = new Date();
  const bytes = await render(
    signingCertificateDocument({
      who,
      internalRef: investment.internalRef,
      agreementName: await printable(envelope.template.displayName ?? envelope.template.name),
      envelopeId: envelope.id,
      documentHash: envelope.documentHash,
      signedBy,
      signedAt: signer.signedDate,
      ipAddress: signer.ipAddress,
      otherSignerRows,
      now,
    }),
    now,
  );

  const day = new Date(signer.signedDate.toISOString().slice(0, 10) + "T00:00:00.000Z");
  const written = await store({ investorId: investment.investorId, kind: "signing_certificate", periodStart: day, periodEnd: day, investmentId: investment.id, envelopeId: envelope.id }, bytes, now);
  return written ? "created" : "exists";
}

/** The signing certificate's document, from what was read for it: no database, no clock. Names and labels are already printable. */
export function signingCertificateDocument(input: {
  who: Who;
  internalRef: string;
  agreementName: string;
  envelopeId: string;
  documentHash: string;
  signedBy: string;
  signedAt: Date;
  ipAddress: string | null;
  /** One row per signer besides the investor, in signing order. */
  otherSignerRows: { label: string; value: string }[];
  now: Date;
}): StatementDocument {
  const { who, documentHash } = input;
  const wording = SIGNING_CERTIFICATE_WORDING;
  return {
    title: wording.title,
    issuedOn: longDate(input.now),
    subject: `Signing certificate for investment ${input.internalRef}`,
    intro: wording.intro,
    details: [{ label: who.contact ? "Company" : "Investor", value: who.name }, ...(who.contact ? [{ label: "Contact", value: who.contact }] : [])],
    sections: [
      {
        kind: "details",
        heading: "The agreement",
        // The template version is not printed: the envelope keeps it, and admins see it on the investment.
        rows: [
          { label: "Agreement", value: input.agreementName },
          { label: "Investment", value: input.internalRef },
          // Two halves of 32 so the line breaks between them, never inside one.
          { label: "Document fingerprint (SHA-256)", value: `${documentHash.slice(0, 32)} ${documentHash.slice(32)}` },
          { label: "Envelope reference", value: input.envelopeId, fine: true },
        ],
      },
      {
        kind: "details",
        heading: "The signature",
        rows: [
          { label: "Signed by", value: input.signedBy },
          ...(who.contact ? [{ label: "On behalf of", value: who.name }] : []),
          { label: "Signed at", value: signedAtText(input.signedAt) },
          { label: "IP address", value: printableIp(input.ipAddress) },
          ...input.otherSignerRows,
        ],
      },
    ],
    notes: [...wording.notes],
    supportEmail: env.SUPPORT_EMAIL,
  };
}

/** Signed envelopes with no signing certificate, oldest first. */
export async function findSigningCertificatesMissing(limit = 200): Promise<{ id: string }[]> {
  return prisma.esignEnvelope.findMany({
    where: { status: "completed", documentHash: { not: null }, investmentId: { not: null }, signingCertificate: { is: null } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
}
