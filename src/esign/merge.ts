import { prisma } from "../lib/prisma";
import { displayCountry } from "../lib/country";
import { formatPayoutFrequency } from "../lib/payoutFrequency";
import { NotFoundError } from "../errors/AppError";
import {
  CompanyKyc,
  Investment,
  InvestorProfile,
  KycIndividualDetails,
  KycProfile,
  Package,
} from "../generated/prisma/client";
import { AgreementPartySnapshot, buildAgreementPartySnapshot } from "../investments/service";
import { formatRoiRange, resolveRoiRange, type RoiRange } from "../returns/terms";

// ==========================================================
// The merge-data mechanism (Slice 3, 6.4 item 2). A field's `dataBinding` (esign_fields.
// data_binding) is a dot-path KEY into ESIGN_DATA_BINDINGS below — never a hardcoded value
// inside the filling code. Adding a new auto-fillable fact anywhere in the system means adding
// one entry here; nothing about the PDF-filling code (pdf.ts) or the field-creation admin
// endpoint changes. See CLAUDE.md's e-sign entry for the registry-vs-hardcoding rationale.
// ==========================================================

export interface MergeContext {
  investor: InvestorProfile;
  userEmail: string;
  kycProfile: KycProfile | null;
  individualDetails: KycIndividualDetails | null;
  companyKyc: CompanyKyc | null;
  investment: Investment;
  pkg: Package;
  partySnapshot: AgreementPartySnapshot;
  // The ROI range this investment's agreement prints and signing freezes onto it: the range already frozen when
  // there is one, otherwise what its package gives it right now (a fixed package's range, or a dynamic package's
  // tier for the tenure chosen). Null when the package has none - the line prints blank and signing refuses.
  roi: RoiRange | null;
  // The instant merge data was computed — used for date_signed/effective-date bindings. Always
  // fresh (never cached/persisted) so a field bound to it reflects the actual moment of
  // preview or signing, not some earlier point — see CLAUDE.md on why the party snapshot (and
  // this) freeze at SIGNING, not at commit.
  now: Date;
}

function isBusiness(ctx: MergeContext): boolean {
  return ctx.kycProfile?.kycType === "business";
}

// The amount only — no currency. The agreement's own rows already print "USD" in front of the
// blank ("USD ______"), so adding it here printed it twice. (The platform is USD-only; the
// investment's currency column always says so.)
function formatAmount(amount: { toNumber(): number } | null | undefined): string | null {
  if (amount == null) return null;
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount.toNumber());
}

function formatLockInPeriod(ctx: MergeContext): string | null {
  if (ctx.pkg.isDynamic) {
    if (ctx.investment.chosenTenureYears == null) return null;
    return `${ctx.investment.chosenTenureYears} year${ctx.investment.chosenTenureYears === 1 ? "" : "s"} (Investor Choice)`;
  }
  if (ctx.pkg.tenureYears == null) return null;
  return `${ctx.pkg.tenureYears} year${ctx.pkg.tenureYears === 1 ? "" : "s"}`;
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// The party details on the agreement (name, nationality, identity number, tax id, address,
// email, phone, bank account, next of kin) are all read from the party snapshot — built by
// buildAgreementPartySnapshot from investors/partyFacts.ts — never from the raw tables. That is
// what guarantees the document and the snapshot stored at signing are the same values: the
// snapshot IS what the document was merged from. Row 1 on the agreement ("Passport /
// Registration No.") is the primary identity or company-registration reference; row 2 ("UAE ID /
// National ID / Tax ID") binds to tax id only — see CLAUDE.md's e-sign entry for why this
// template row is ambiguous (it conflates three different document concepts) and how this
// mapping resolves it; flagged there as worth confirming once the final legal text replaces this
// draft.

function formatBankAccount(ctx: MergeContext): string | null {
  const bank = ctx.partySnapshot.bankDetails;
  if (!bank) return null;
  const parts: string[] = [bank.legalName];
  const details = bank.details as Record<string, unknown> | null;
  if (details && typeof details === "object") {
    if (typeof details.bankName === "string" && details.bankName) parts.push(details.bankName);
    if (typeof details.iban === "string" && details.iban) parts.push(`IBAN ${details.iban}`);
    else if (typeof details.accountNumber === "string" && details.accountNumber) {
      parts.push(`Acct ${details.accountNumber}`);
    }
    if (typeof details.swiftBic === "string" && details.swiftBic) parts.push(`SWIFT ${details.swiftBic}`);
  }
  return parts.filter(Boolean).join(" — ");
}

function formatNextOfKin(ctx: MergeContext): string | null {
  const nok = ctx.partySnapshot.nextOfKin;
  if (!nok) return null;
  const parts = [nok.name];
  if (nok.relationship) parts.push(`(${nok.relationship})`);
  if (nok.phone) parts.push(nok.phone);
  return parts.join(" ");
}

export interface DataBindingDef {
  label: string;
  resolve(ctx: MergeContext): string | null;
}

export const ESIGN_DATA_BINDINGS: Record<string, DataBindingDef> = {
  "investor.fullName": { label: "Investor / Signatory full name", resolve: (c) => c.partySnapshot.fullName },
  "investor.nationalityOrJurisdiction": {
    label: "Nationality (individual) or jurisdiction of incorporation (company)",
    resolve: (c) => displayCountry(c.partySnapshot.nationalityOrJurisdiction),
  },
  "investor.email": { label: "Email address", resolve: (c) => c.partySnapshot.email },
  "investor.phone": { label: "Phone / WhatsApp", resolve: (c) => c.partySnapshot.phone },
  "investor.address": { label: "Residential or registered address", resolve: (c) => c.partySnapshot.address },
  "investor.primaryIdentityNumber": {
    label: "Passport number or company registration number",
    resolve: (c) => c.partySnapshot.primaryIdentityNumber,
  },
  "investor.taxId": { label: "Tax ID", resolve: (c) => c.partySnapshot.taxId },
  "investor.bankAccountSummary": { label: "Bank account for distributions", resolve: formatBankAccount },
  "investor.nextOfKinSummary": { label: "Beneficiary / next of kin", resolve: formatNextOfKin },
  "company.name": { label: "Company name", resolve: (c) => (isBusiness(c) ? c.companyKyc?.companyName ?? null : null) },
  "company.jurisdiction": {
    label: "Company jurisdiction",
    resolve: (c) => (isBusiness(c) ? displayCountry(c.companyKyc?.jurisdiction) : null),
  },
  "company.regNumber": {
    label: "Company registration number",
    resolve: (c) => (isBusiness(c) ? c.companyKyc?.regNumber ?? null : null),
  },
  "package.name": { label: "Selected package name", resolve: (c) => c.pkg.name },
  "package.roiRange": { label: "Target ROI range", resolve: (c) => formatRoiRange(c.roi) },
  "package.payoutFrequency": {
    label: "Payout frequency (as chosen for this investment)",
    resolve: (c) => formatPayoutFrequency(c.investment.payoutFrequency),
  },
  "package.lockInPeriod": { label: "Lock-in / tenure period", resolve: formatLockInPeriod },
  // Made in the investor's first activation (investors/rfid.ts), so blank on their first agreement: a box showing it is never required.
  "investor.rfid": { label: "Investor reference (RFID; blank until the first investment is activated)", resolve: (c) => c.investor.investorRfid },
  "investment.principal": {
    label: "Investment amount (the figure only — the template prints the currency)",
    resolve: (c) => formatAmount(c.investment.principal),
  },
  // The payment reference. Deliberately NOT bound by the real agreement template: the agreement's
  // own "Agreement Reference" (BX-INV-2026-____) is a different number that stays blank. Kept as a
  // binding only because a template configured before that was decided may still use it.
  "investment.internalRef": { label: "Payment reference (not the agreement's own reference number)", resolve: (c) => c.investment.internalRef },
  // The signature block's signing date. The cover's own "Effective Date" is not bound to anything:
  // the investor writes it by hand.
  "agreement.effectiveDate": { label: "Effective / signing date", resolve: (c) => formatDate(c.now) },
};

export function isKnownDataBinding(key: string): boolean {
  return key in ESIGN_DATA_BINDINGS;
}

export function listDataBindings(): { key: string; label: string }[] {
  return Object.entries(ESIGN_DATA_BINDINGS).map(([key, def]) => ({ key, label: def.label }));
}

/**
 * Loads everything a template's auto-bound fields might need for ONE investment, always
 * fresh (no caching) — every call re-reads the investor's CURRENT profile/investing-account
 * data via buildAgreementPartySnapshot, which is exactly what lets an investor who corrects
 * their bank details between preview and signing see the corrected value right up until the
 * moment they actually sign (see CLAUDE.md).
 */
export async function buildMergeContext(investorId: string, investmentId: string): Promise<MergeContext> {
  const investment = await prisma.investment.findFirst({
    where: { id: investmentId, investorId },
    include: { package: true },
  });
  if (!investment) throw new NotFoundError("Investment");

  const investor = await prisma.investorProfile.findUniqueOrThrow({
    where: { id: investorId },
    include: { user: true, kycProfile: { include: { individualDetails: true, companyKyc: true } } },
  });

  const partySnapshot = await buildAgreementPartySnapshot(investorId);
  const roi: RoiRange | null =
    investment.roiMinAnnual !== null && investment.roiMaxAnnual !== null
      ? { min: investment.roiMinAnnual, max: investment.roiMaxAnnual }
      : await resolveRoiRange(prisma, investment.package, investment.chosenTenureYears);

  return {
    investor,
    userEmail: investor.user.email,
    kycProfile: investor.kycProfile,
    individualDetails: investor.kycProfile?.individualDetails ?? null,
    companyKyc: investor.kycProfile?.companyKyc ?? null,
    investment,
    pkg: investment.package,
    partySnapshot,
    roi,
    now: new Date(),
  };
}

/** Resolves every registered binding against a context — a flat {key: value|null} map. */
export function resolveMergeValues(ctx: MergeContext): Record<string, string | null> {
  const values: Record<string, string | null> = {};
  for (const [key, def] of Object.entries(ESIGN_DATA_BINDINGS)) {
    values[key] = def.resolve(ctx);
  }
  return values;
}
