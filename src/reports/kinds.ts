import type { ReportKind } from "../generated/prisma/client";
import { AUDIT_LOG_ADMIN_ROLES, KYC_REPORT_ROLES, REPORT_ROLES } from "../config/constants";
import { generateAum } from "./generators/aum";
import { generateCommission } from "./generators/commission";
import { generatePayout } from "./generators/payout";
import { generateProfitDistribution } from "./generators/profitDistribution";
import { generateReconciliation } from "./generators/reconciliation";
import { generateWithdrawal } from "./generators/withdrawal";
import { generateInvestor } from "./generators/investor";
import { generateKycCompliance } from "./generators/kycCompliance";
import { generateAgentPerformance } from "./generators/agentPerformance";
import { generateLedgerExport } from "./generators/ledgerExport";
import { generateAuditLogExport } from "./generators/auditLogExport";
import { generatePackagePerformance } from "./generators/packagePerformance";
import { generateCategoryAllocation } from "./generators/categoryAllocation";
import type { GeneratedReport, ReportPeriod } from "./types";

/**
 * The reports that exist (Slice 7.6), one row each: what it is called, how it is asked for, what files it produces, who may ask for, list, open and
 * download it (each kind its own roles; anyone else gets 403), and whether the monthly job makes it. Adding a report is a value in the ReportKind
 * enum, a generator and a row here.
 */

export type ReportInput = "as_of" | "range";

export interface ReportKindDefinition {
  kind: ReportKind;
  title: string;
  description: string;
  /** `as_of`: a single day (the report is the state at the end of it). `range`: a month, or a from-to of at most 12 months. */
  input: ReportInput;
  formats: ("pdf" | "xlsx" | "csv")[];
  roles: readonly string[];
  /** Made by the monthly job for the month just ended, as well as on demand. */
  monthly: boolean;
  generate: (period: ReportPeriod) => Promise<GeneratedReport>;
}

export const REPORT_KINDS: readonly ReportKindDefinition[] = [
  {
    kind: "aum",
    title: "AUM report",
    description: "Assets under management at the end of a day, from the ledger: the identity that must balance, by category, by package and by investor.",
    input: "as_of",
    formats: ["pdf", "xlsx"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: (period) => generateAum(period.end),
  },
  {
    kind: "payout",
    title: "Payout report",
    description: "Payouts paid in the period, with what the ledger holds for the same payouts, and the lines still open.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generatePayout,
  },
  {
    kind: "profit_distribution",
    title: "Profit distribution report",
    description: "What each investment was credited for the profit periods that end in the period, dated by the period, with the day each was published.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateProfitDistribution,
  },
  {
    kind: "reconciliation",
    title: "Airwallex reconciliation report",
    description: "Deposits received in the period and how each was reconciled, the suspense account, what still needs a person, and the checks against Airwallex.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateReconciliation,
  },
  {
    kind: "commission",
    title: "Commission report",
    description: "Per agent: commission recorded, paid and taken back in the period, what is owed at the end of it, and the debts after a paid commission was taken back.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateCommission,
  },
  {
    kind: "withdrawal",
    title: "Withdrawal report",
    description: "Withdrawals asked for, approved, paid and returned in the period, with the ledger's figure for those paid, the ones still open, and the settlements made.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateWithdrawal,
  },
  {
    kind: "investor",
    title: "Investor report",
    description: "Every investor as they stood at the end of a day: their investments, ledger balances, agent and payouts paid, with KYC and account status as they are now.",
    input: "as_of",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: (period) => generateInvestor(period),
  },
  {
    kind: "kyc_compliance",
    title: "KYC/KYB compliance report",
    description: "Cases submitted and decided in the period, every open case and how long it has waited, screening results, risk overrides and documents about to expire.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: KYC_REPORT_ROLES,
    monthly: true,
    generate: generateKycCompliance,
  },
  {
    kind: "agent_performance",
    title: "Agent performance report",
    description: "Per agent: investors linked and where they stand, capital activated and counting toward the total, early exits, commission, and the latest capability review.",
    input: "range",
    formats: ["pdf", "xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateAgentPerformance,
  },
  {
    kind: "ledger_export",
    title: "Ledger export",
    description: "Every ledger posting dated in the period, with totals by transaction type and a trial balance. On demand only; CSV when the list is long.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: false,
    generate: generateLedgerExport,
  },
  {
    kind: "audit_log_export",
    title: "Audit log export",
    description: "Every audit log entry written in the period, details masked as the audit log shows them. On demand only; CSV when the list is long.",
    input: "range",
    formats: ["xlsx", "csv"],
    roles: AUDIT_LOG_ADMIN_ROLES,
    monthly: false,
    generate: generateAuditLogExport,
  },
  {
    kind: "package_performance",
    title: "Package performance report",
    description: "Per package: capital locked, activated and released, what its profit periods ending in the period produced, payouts paid, and the realised annual return to investors.",
    input: "range",
    formats: ["pdf", "xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generatePackagePerformance,
  },
  {
    kind: "category_allocation",
    title: "Category allocation report",
    description: "Capital deployed in each category and SPV at the start and end of the period, every movement by type, and each package's current target weights against what its capital deploys.",
    input: "range",
    formats: ["pdf", "xlsx", "csv"],
    roles: REPORT_ROLES,
    monthly: true,
    generate: generateCategoryAllocation,
  },
];

export const reportKind = (kind: string): ReportKindDefinition | undefined => REPORT_KINDS.find((k) => k.kind === kind);
export const REPORT_KIND_VALUES = REPORT_KINDS.map((k) => k.kind) as [ReportKind, ...ReportKind[]];

export const canReadKind = (def: ReportKindDefinition, roles: readonly string[]) => roles.some((r) => def.roles.includes(r));
export const kindsReadableBy = (roles: readonly string[]): ReportKind[] => REPORT_KINDS.filter((k) => canReadKind(k, roles)).map((k) => k.kind);
/** Everyone who may read at least one kind: what the router lets in. Every endpoint then holds the viewer to the kind's own roles. */
export const REPORT_ACCESS_ROLES: string[] = [...new Set(REPORT_KINDS.flatMap((k) => k.roles))];
