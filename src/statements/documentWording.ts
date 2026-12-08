import { BRAND } from "../config/brand";

/**
 * DRAFT WORDING, PENDING LEGAL REVIEW. The fixed text of the three investor documents written in statements/investorDocuments.ts: the
 * title, the opening paragraph and the notes printed under "Please note". One constant per document, so legal's text replaces it here and
 * nowhere else. A document already issued keeps the words it was written with (statements never change).
 */

export interface DocumentWording {
  title: string;
  intro: string;
  notes: readonly string[];
}

/** Issued when an investment is activated. Called a "confirmation", not a certificate, until legal confirms a name. */
export const INVESTMENT_CONFIRMATION_WORDING: DocumentWording = {
  title: "Investment Confirmation",
  intro: "This confirms that your investment is active. It records the terms of your signed agreement on the day it was issued. All amounts are in USD.",
  notes: [
    "Your signed Master Investment Management and Participation Agreement governs your investment. If anything in this confirmation differs from the agreement, the agreement applies.",
    "The target annual return range is a target. Returns are not guaranteed, and what you receive may be lower.",
  ],
};

/** Issued when a withdrawal of principal is paid to the investor's bank account. */
export const WITHDRAWAL_CONFIRMATION_WORDING: DocumentWording = {
  title: "Withdrawal Confirmation",
  intro: "This confirms that a withdrawal from your investment has been paid to your bank account. It is not an invoice. All amounts are in USD.",
  notes: [
    `Your bank may take a little time to show the payment. ${BRAND.Company} pays any bank charges for sending it.`,
    "Your signed Master Investment Management and Participation Agreement governs your investment and this withdrawal.",
  ],
};

/**
 * DRAFT TITLES, PENDING LEGAL REVIEW. The quarterly and annual statements of one investment (statements/periodic.ts). The body is the cash statement's
 * own (statements/document.ts), so only the titles and the opening paragraph are here.
 */
export const PERIODIC_STATEMENT_WORDING = {
  quarterly: { title: "Quarterly Statement", correctedTitle: "Quarterly Statement (Corrected)" },
  annual: { title: "Annual Statement", correctedTitle: "Annual Statement (Corrected)" },
  intro: "Your cash entries for this investment over the period below: deposits, the activation of your investment, payouts, withdrawals and refunds. All amounts are in USD. This statement does not show profit or returns.",
} as const;

/** Issued for every agreement signed on the portal: the record of how and when it was signed. */
export const SIGNING_CERTIFICATE_WORDING: DocumentWording = {
  title: "Signing Certificate",
  intro: `This certificate records how and when your investment agreement was signed electronically on ${BRAND.name}. All times are in UTC.`,
  notes: [
    `The document fingerprint is the SHA-256 hash of the signed agreement file exactly as ${BRAND.company} stores it. The agreement you download from your documents is that same file, so the two can be compared.`,
    `Only the investor signs the agreement electronically. ${BRAND.Company} signs a printed copy.`,
    "Where anyone signed with the investor (such as a witness or a guarantor), they signed on the same device, in the same signing session.",
  ],
};
