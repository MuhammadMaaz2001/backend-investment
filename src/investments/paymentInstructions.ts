import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { resolveOwnInvestorProfile } from "../investors/service";
import { FUNDING_ROUTING_NOTE, findOwnInvestmentOrThrow, resolveFundingInstructions } from "./service";
import { UnsupportedCharactersError } from "../errors/AppError";
import { investorEventActor } from "./events";
import { UnsupportedTextError, isPrintable } from "../lib/pdfFonts";
import { UNPRINTABLE_PLACEHOLDER, renderPaymentInstructionsPdf } from "./paymentInstructionsPdf";
import { BRAND } from "../config/brand";

// ==========================================================
// The downloadable "Payment Instructions" document (deliberately NOT called an invoice — an
// invoice is a bill for a sale, and this is the investor's own transfer to us).
//
// Generated on demand, never stored: a stored copy would go stale the moment the package's bank
// account changes, and would be a second copy to keep, secure and clean up. Nothing about it is a
// legal record the way the signed agreement is. Between two downloads the "issued" date and, if an
// admin has changed the package's account, the bank details can differ.
//
// The bank details come from resolveFundingInstructions — the very same call the JSON
// funding-instructions endpoint makes — so they are the package's CURRENT account, read live on
// every download. As with the JSON endpoint, asking for the document is "being shown the
// instructions": it records the account on the investment (investments.funding_bank_details, only
// a record of what was last shown) and moves docs_signed -> pending_funding.
// ==========================================================

function formatAmount(amount: { toFixed(dp: number): string }, currency: string): string {
  const [whole, fraction] = amount.toFixed(2).split(".");
  return `${currency} ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}

// Who-it's-for text that can't be printed (Arabic/Urdu names, etc. — see lib/pdfFonts.ts) is left
// as a plainly-worded gap rather than "?": the document is still fully usable at the bank without
// it, and the bank matches the transfer on the reference. Everything the transfer depends on is
// never approximated — see the refusal below.
async function printableOrGap(text: string): Promise<string> {
  return (await isPrintable(text)) ? text : UNPRINTABLE_PLACEHOLDER;
}

function formatIssuedDate(d: Date): string {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

export async function generatePaymentInstructions(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await findOwnInvestmentOrThrow(investor.id, investmentId);
  const funding = await resolveFundingInstructions(investment, investorEventActor(userId));

  // A business investor is addressed by its company name (the contact person is shown beneath);
  // an individual by their own name. Falls back to the investor's name if a business case has no
  // company name recorded.
  const kyc = await prisma.kycProfile.findUnique({
    where: { investorId: investor.id },
    include: { companyKyc: true },
  });
  const companyName = kyc?.kycType === "business" ? kyc.companyKyc?.companyName?.trim() || null : null;

  // A shortfall investment has had part of its money already: the investor owes only the
  // difference, so that is the amount to send, with the agreement's full figure and what arrived
  // shown beside it. Anything else is the whole agreement amount.
  const outstanding =
    investment.status === "funding_shortfall" && investment.amountReceived
      ? investment.principal.minus(investment.amountReceived)
      : null;
  const amountToSend = outstanding && outstanding.greaterThan(0) ? outstanding : null;

  const bank = funding.bankDetails;
  const hasBothRoutingNumbers = Boolean(bank.achRoutingNumber && bank.fedwireRoutingNumber);
  // The "which routing number to use" advice only makes sense when there are two to choose between.
  const notes = funding.notes.filter((n) => n !== FUNDING_ROUTING_NOTE || hasBothRoutingNumbers);
  if (amountToSend) {
    notes.unshift(
      `We have already received ${formatAmount(investment.amountReceived!, investment.currency)} of your ${formatAmount(investment.principal, investment.currency)} investment. Please send only the remaining ${formatAmount(amountToSend, investment.currency)}, using the same payment reference.`,
    );
  }

  const now = new Date();
  const investorName = await printableOrGap(companyName ?? investor.fullName);
  const contactName = companyName ? await printableOrGap(investor.fullName) : null;
  const packageName = await printableOrGap(investment.package.name);

  let bytes: Uint8Array;
  try {
    bytes = await renderPaymentInstructionsPdf({
      investorName,
      contactName,
      packageName,
      amount: formatAmount(amountToSend ?? investment.principal, investment.currency),
      alreadyReceived: amountToSend
        ? {
            agreementAmount: formatAmount(investment.principal, investment.currency),
            received: formatAmount(investment.amountReceived!, investment.currency),
          }
        : null,
      reference: funding.reference,
      bank,
      notes,
      issuedOn: formatIssuedDate(now),
      supportEmail: env.SUPPORT_EMAIL,
    });
  } catch (err) {
    if (!(err instanceof UnsupportedTextError)) throw err;
    // The payment reference, amount or the company's own bank details contain a character this
    // document can't print. Never approximate those. The on-screen instructions are unaffected.
    const fields = [...new Set(err.items.map((i) => i.label ?? "Payment details"))];
    throw new UnsupportedCharactersError(
      `We can't produce the printable payment instructions because some of the payment details use characters the document can't print (${fields.join(", ")}). Your payment instructions are still available in your ${BRAND.name} account. Please contact us at ${env.SUPPORT_EMAIL} if you need a printed copy.`,
      { fields },
    );
  }

  return { bytes, filename: `${BRAND.fileName}-payment-instructions-${funding.reference}.pdf` };
}
