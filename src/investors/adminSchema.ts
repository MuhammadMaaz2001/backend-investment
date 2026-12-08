import { z } from "zod";
import { PayoutFrequency, InvestmentStatus } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { maturityKindSchema } from "../maturity/kind";
import { bankAccountEntity, bankReadinessEntity } from "./bank/schema";

// ==========================================================
// Admin-facing investor directory and summary (investors/adminService.ts). Read-only; money figures only,
// no returns, profit or payouts.
// ==========================================================

export const DIRECTORY_KYC_STATUSES = ["not_started", "draft", "pending", "under_review", "awaiting_second_approval", "more_info_requested", "approved", "rejected"] as const;
export type DirectoryKycStatus = (typeof DIRECTORY_KYC_STATUSES)[number];

const BANK_STATUSES = ["none", "validated", "not_validated", "refused"] as const;

export const listInvestorsAdminQuerySchema = z.object({
  search: optionalString(z.string().trim().min(1).max(100)).meta({ description: "Part of a name, an email address or an RFID (with or without the BX-RFID- prefix); not case sensitive." }),
  kycStatus: optionalString(z.enum(DIRECTORY_KYC_STATUSES)).meta({ description: "The KYC case's status, in the compliance queue's words (pending = submitted and not yet opened). not_started = no case at all." }),
  premium: optionalString(z.enum(["true", "false"])).meta({ description: "true = only premium investors, false = only those who are not." }),
  bankStatus: optionalString(z.enum(BANK_STATUSES)).meta({ description: "The stored state of the investor's newest payout account. none = no account on file." }),
  sort: z.enum(["capital", "joined"]).default("joined").meta({ description: "capital = active (deployed) capital from the ledger; joined = when the investor registered." }),
  order: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListInvestorsAdminQueryInput = z.infer<typeof listInvestorsAdminQuerySchema>;

// ---------- Response shapes ----------

const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);
const investmentStatusEnum = z.enum(Object.values(InvestmentStatus) as [InvestmentStatus, ...InvestmentStatus[]]);

const totalsFields = {
  investmentCount: z.number().int().meta({ description: "Investments that are signed and still stand: docs_signed, pending_funding, funding_received, funding_shortfall, pending_approval, active or matured. Drafts, cancelled, withdrawn and funding_reversed ones are not counted." }),
  activeInvestmentCount: z.number().int().meta({ description: "How many of those are active." }),
  committedTotal: z.string().meta({ description: "Sum of the principal of those investments, in USD to two decimal places." }),
  activeCapital: z.string().meta({ description: "Capital deployed and locked for this investor: their `locked_principal` ledger balance, in USD to two decimal places. Read from the ledger, never summed from investment rows." }),
  packages: z.array(z.object({ id: z.string().uuid(), name: z.string() })).meta({ description: "The distinct packages those investments are in." }),
  payoutFrequencies: z.array(payoutFrequencyEnum).meta({ description: "The distinct payout frequencies chosen on those investments." }),
};

const bankStatusEnum = z.enum(BANK_STATUSES).meta({ description: "none = no payout account; otherwise whether Airwallex has accepted the newest account's details." });
const kycStatusEnum = z.enum(DIRECTORY_KYC_STATUSES);

export const investorDirectoryRowEntity = z
  .object({
    id: z.string().uuid(),
    fullName: z.string(),
    email: z.string(),
    rfid: z.string().nullable().meta({ description: "BX-RFID-xxxxxx, assigned at the investor's first activation; null until then." }),
    kycStatus: kycStatusEnum,
    isPremium: z.boolean(),
    ...totalsFields,
    bankStatus: bankStatusEnum,
    joinedAt: z.string(),
  })
  .meta({ id: "InvestorDirectoryRow" });

export const listInvestorsAdminResponseSchema = z.object({
  investors: z.array(investorDirectoryRowEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

const apiLink = z.object({ method: z.literal("GET"), path: z.string(), query: z.record(z.string(), z.string()).optional() });

export const investorSummaryResponseSchema = z.object({
  investor: z.object({
    id: z.string().uuid(),
    fullName: z.string(),
    email: z.string(),
    phone: z.string(),
    country: z.string().meta({ description: "ISO 3166-1 alpha-2: the KYC country of residence, or the one given at sign-up while KYC has none; empty where neither exists." }),
    nationality: z.string(),
    rfid: z.string().nullable(),
    isPremium: z.boolean(),
    accountStatus: z.string(),
    emailVerified: z.boolean(),
    referredByAgentId: z.string().uuid().nullable(),
    joinedAt: z.string(),
  }),
  kyc: z.object({
    status: kycStatusEnum,
    kycId: z.string().uuid().nullable(),
    kycType: z.string().nullable(),
    submittedAt: z.string().nullable(),
    approvedAt: z.string().nullable(),
    link: apiLink.nullable().meta({ description: "The compliance case (compliance roles only); null when there is no case." }),
  }),
  bank: z.object({
    status: bankStatusEnum,
    bankAccount: bankAccountEntity.nullable().meta({ description: "The same masked view as GET /admin/investors/{investorId}/bank-account. The account number and IBAN are never returned whole." }),
    readiness: bankReadinessEntity,
    pendingChange: z.object({ expiresAt: z.string() }).nullable(),
    history: apiLink.meta({ description: "Where the masked change history is." }),
  }),
  totals: z.object(totalsFields),
  investments: z.array(
    z.object({
      id: z.string().uuid(),
      internalRef: z.string(),
      status: investmentStatusEnum,
      maturityKind: maturityKindSchema.nullable(),
      package: z.object({ id: z.string().uuid(), name: z.string() }),
      principal: z.string(),
      amountReceived: z.string().nullable(),
      currency: z.string(),
      payoutFrequency: payoutFrequencyEnum.nullable(),
      createdAt: z.string(),
      links: z.object({ detail: apiLink, ledger: apiLink.meta({ description: "The investment's ledger entries." }) }),
    }),
  ).meta({ description: "Every investment past draft, newest first (including cancelled ones, which the totals leave out)." }),
});
