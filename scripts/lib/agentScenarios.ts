import { prisma } from "../../src/lib/prisma";
import { hashPassword } from "../../src/lib/password";
import { checkWithAirwallex, type AirwallexCheck } from "../../src/investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import type { BankAccountShape } from "../../src/investors/bank/types";
import { seedDefaultTiers } from "../../src/commissions/seedTiers";
import { AUTO_CLEARING_HOLD_REASONS } from "../../src/commissions/holds";
import { startOfUtcDay } from "../../src/commissions/dates";
import { agentHoldMessage } from "../../src/lib/investorHoldReason";
import type { SeedSecrets } from "./devSeedGuard";
import { assertLocalDatabaseUrl } from "./localDbGuard";
import { moveClockTo, restoreClock } from "./movedClock";
import { ensureSeedPackage, loadActor, signAgreement, MATURITY_SEED_CHECKER_EMAIL, MATURITY_SEED_MAKER_EMAIL, type Actor } from "./maturityScenarios";

/**
 * Dev only: gives the development database an agent and the investors they brought in, one at each stage of the agent's pipeline, built by the REAL
 * services (the agent invitation, the agent's own bank-details entry, the sign-up referral-code link, commit, e-sign, funds received, the activation
 * approval, the early-exit steps, the commission batch build) and never by writing the commission rows. Re-runnable: whatever is already there is
 * reported and left alone.
 *
 *   agent       seed-agent@example.local - password DEV_SEED_PASSWORD (agents use no two-factor sign-in), a bank account Airwallex's sandbox validated,
 *               a licence that expires in 60 days
 *   investors   throwaway *@example.test, linked to the agent by their referral code, one per stage:
 *                 Lead             registered, nothing else
 *                 KYC in progress  a draft identity case
 *                 KYC approved     identity approved, bank account validated, no investment
 *                 Committed        a signed investment waiting for its payment                     $50,000
 *                 Funded           the money has arrived, the activation approval is waiting        $60,000
 *                 Active           activated: the commission accrues                               $300,000
 *                 Early exit       activated 30 days ago, then ended early inside the clawback
 *                                  period: its commission was taken back                           $250,000
 *   draft       the Active investor's commission built into the one draft commission batch (the build is the real one the daily job runs; it is left
 *               alone, with a note, when OTHER agents' commission is waiting to be built, because building would change their payments too)
 *   more        two more investors with the agent's two outcome flags: one whose KYC case was rejected, one whose account was closed (the real
 *               closure request and approval)
 *   a debt      Dara Debt ($260,000, activated 40 days ago, so above the commission floor on its own): her commission and the Active investor's are paid in one payment (the draft batch raised
 *               by the finance admin, approved by the admin, the transfer sent and its settlement notice handled in-process by the real handler), then
 *               her investment ends early inside the clawback period, so the commission already paid becomes a debt the agent owes back. Only done
 *               when the batch holds the seed agent's payments alone; otherwise left, with a note
 *   held        Hana Held ($320,000, active): her commission, less what is owed back, is built into a new draft payment that an admin holds, telling
 *               the agent a plain reason from the fixed list ("documents needed")
 *   notes       the agent's own notes: one overdue, one due today, one upcoming, one done
 *   agent 2     seed-agent-2@example.local (same password), lapsed by an admin with a reason; no investors
 *
 * The activation of the early-exit investor runs with a moved clock (scripts/lib/movedClock.ts), put back in a `finally`. Needs the seed accounts
 * (npm run dev:seed-test-accounts), the active agreement template (npm run dev:esign-template) and the SPVs (npm run db:seed).
 */

export const AGENT_SEED_EMAIL = "seed-agent@example.local";
export const AGENT_SEED_NAME = "Sam Seedagent";
export const AGENT_SEED_EMAIL_DOMAIN = "example.test";
export const AGENT_SEED_CATEGORY = "[Dev seed] Agent referrals";
export const AGENT_SEED_LICENCE_DAYS = 60;
export const EARLY_EXIT_ACTIVATED_DAYS_AGO = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const FREQUENCY = "quarterly" as const;
const BANK = { bankName: "NatWest", country: "GB", accountNumber: "31926819", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" };
const ADDRESS = { street: "12 Example Street", city: "London", state: null, postcode: "EC1A 1BB", country: "GB" };

export type SeedStage = "lead" | "kyc_in_progress" | "kyc_approved" | "committed" | "funded" | "active" | "early_exit" | "kyc_rejected" | "account_closed" | "debt" | "held";

interface InvestorSpec {
  key: SeedStage;
  email: string;
  fullName: string;
  firstName: string;
  lastName: string;
  identityDocumentNumber: string;
  kyc: "none" | "draft" | "approved" | "rejected";
  /** The investment to build, if any: its package and size. */
  invest?: { packageName: string; principal: string };
}

const PKG_PIPELINE = "[Dev seed] Agent referrals: signed and funded";
const PKG_ACTIVE = "[Dev seed] Agent referrals: active";
const PKG_EXIT = "[Dev seed] Agent referrals: early exit";

export const AGENT_SEED_INVESTORS: InvestorSpec[] = [
  { key: "lead", email: `agent-seed-lead@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Lena Lead", firstName: "Lena", lastName: "Lead", identityDocumentNumber: "AGSEED0001", kyc: "none" },
  { key: "kyc_in_progress", email: `agent-seed-kyc-progress@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Kofi Kycprogress", firstName: "Kofi", lastName: "Kycprogress", identityDocumentNumber: "AGSEED0002", kyc: "draft" },
  { key: "kyc_approved", email: `agent-seed-kyc-approved@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Amina Approved", firstName: "Amina", lastName: "Approved", identityDocumentNumber: "AGSEED0003", kyc: "approved" },
  { key: "committed", email: `agent-seed-committed@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Carlos Committed", firstName: "Carlos", lastName: "Committed", identityDocumentNumber: "AGSEED0004", kyc: "approved", invest: { packageName: PKG_PIPELINE, principal: "50000.00" } },
  { key: "funded", email: `agent-seed-funded@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Farah Funded", firstName: "Farah", lastName: "Funded", identityDocumentNumber: "AGSEED0005", kyc: "approved", invest: { packageName: PKG_PIPELINE, principal: "60000.00" } },
  { key: "active", email: `agent-seed-active@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Aiko Active", firstName: "Aiko", lastName: "Active", identityDocumentNumber: "AGSEED0006", kyc: "approved", invest: { packageName: PKG_ACTIVE, principal: "300000.00" } },
  { key: "early_exit", email: `agent-seed-early-exit@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Chidi Clawback", firstName: "Chidi", lastName: "Clawback", identityDocumentNumber: "AGSEED0007", kyc: "approved", invest: { packageName: PKG_EXIT, principal: "250000.00" } },
];

/** Investors added after the seven pipeline stages: the two outcome flags, a debt, and a held payment. */
export const AGENT_SEED_EXTRAS: InvestorSpec[] = [
  { key: "kyc_rejected", email: `agent-seed-kyc-rejected@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Rita Rejected", firstName: "Rita", lastName: "Rejected", identityDocumentNumber: "AGSEED0008", kyc: "rejected" },
  { key: "account_closed", email: `agent-seed-closed@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Colin Closed", firstName: "Colin", lastName: "Closed", identityDocumentNumber: "AGSEED0009", kyc: "none" },
  { key: "debt", email: `agent-seed-debt@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Dara Debt", firstName: "Dara", lastName: "Debt", identityDocumentNumber: "AGSEED0010", kyc: "approved", invest: { packageName: PKG_EXIT, principal: "260000.00" } },
  { key: "held", email: `agent-seed-held@${AGENT_SEED_EMAIL_DOMAIN}`, fullName: "Hana Held", firstName: "Hana", lastName: "Held", identityDocumentNumber: "AGSEED0011", kyc: "approved", invest: { packageName: PKG_ACTIVE, principal: "320000.00" } },
];
export const DEBT_ACTIVATED_DAYS_AGO = 40;
/** What the agent is told about the held payment (a pick from the fixed list in lib/investorHoldReason.ts). */
export const AGENT_SEED_HOLD_REASON = "documents_needed" as const;

export const AGENT_SEED_2_EMAIL = "seed-agent-2@example.local";
export const AGENT_SEED_2_NAME = "Lee Lapsed";
export const AGENT_SEED_2_LAPSE_NOTE = "Dev seed: lapsed so the lapsed-agent screens can be looked at. Reinstate it when a test needs a second agent who can take on investors.";

/** The agent's own notes, found again by their text. Days are counted from the day the note is first made. */
export const AGENT_SEED_NOTES: { key: "overdue" | "today" | "upcoming" | "done"; body: string; about: SeedStage; inDays: number; done: boolean }[] = [
  { key: "overdue", body: "[Dev seed] Overdue: call Carlos about his signed agreement", about: "committed", inDays: -3, done: false },
  { key: "today", body: "[Dev seed] Due today: send Farah the package brochure", about: "funded", inDays: 0, done: false },
  { key: "upcoming", body: "[Dev seed] Upcoming: check in with Amina about her first investment", about: "kyc_approved", inDays: 7, done: false },
  { key: "done", body: "[Dev seed] Done: welcome call with Aiko", about: "active", inDays: -10, done: true },
];

export function assertAgentSeedAllowed(env: { DATABASE_URL?: string; NODE_ENV?: string }): void {
  if ((env.NODE_ENV ?? "") !== "development") {
    throw new Error(`[agent-seed] Refusing to run unless NODE_ENV is exactly "development" (it is "${env.NODE_ENV ?? ""}"). The agent seed is for local development only.`);
  }
  assertLocalDatabaseUrl(env.DATABASE_URL);
}

export type ValidateAccount = (shape: BankAccountShape) => Promise<AirwallexCheck>;

function investorAccountShape(spec: InvestorSpec): BankAccountShape {
  return { kind: "individual", legalName: spec.fullName, firstName: spec.firstName, lastName: spec.lastName, address: ADDRESS, bankDetails: { ...BANK, localClearingCode: null, additionalDetails: null } };
}

function validationFields(check: AirwallexCheck, now: Date) {
  if (check.outcome === "validated") return { validationStatus: "validated" as const, validatedAt: now, validationMessage: null };
  if (check.outcome === "refused") return { validationStatus: "refused" as const, validatedAt: null, validationMessage: check.message };
  return { validationStatus: "not_validated" as const, validatedAt: null, validationMessage: null };
}

// ---------- the report ----------

export interface AgentReport {
  outcome: "created" | "already_exists";
  agentId: string;
  code: string;
  licenceExpiresOn: string | null;
  bank: string;
}

export interface InvestorReport {
  key: SeedStage;
  email: string;
  account: "created" | "already_exists";
  linked: boolean;
  stage: string;
  internalRef: string | null;
  investmentId: string | null;
  principal: string | null;
  status: string | null;
  investment: "built" | "already_there" | "left_unfinished" | "none";
  note?: string;
}

export interface AgentSeedReport {
  tiers: "created" | "already_there";
  agent: AgentReport;
  investors: InvestorReport[];
  /** The investors added after the pipeline stages: the two outcome flags, the debt and the held payment. */
  extras: InvestorReport[];
  commissions: { key: SeedStage; internalRef: string; amount: string; status: string; inDraftBatch: boolean }[];
  draft: { outcome: "built" | "already_there" | "not_built"; reference: string | null; note?: string };
  debt: { outcome: "opened" | "already_there" | "not_built"; amount: string | null; status?: string; note?: string };
  /** reason is the pick from the fixed list the agent is told; agentMessage its text, exactly as the agent reads it. */
  heldPayment: { outcome: "held" | "already_there" | "not_built"; reference: string | null; reason?: string | null; agentMessage?: string | null; note?: string };
  notes: { key: string; outcome: "created" | "already_there"; remindOn: string | null; done: boolean }[];
  secondAgent: { outcome: "created" | "already_exists"; code: string; lapsed: boolean; reason: string | null; note?: string };
}

export interface AgentSeedOptions {
  secrets: SeedSecrets;
  makerEmail?: string;
  checkerEmail?: string;
  validate?: ValidateAccount;
  /** Build the draft batch even when other agents' commission would be built into it as well. */
  buildDraftAnyway?: boolean;
  log?: (line: string) => void;
}

// ---------- the agent ----------

async function ensureAgent(checker: Actor, secrets: SeedSecrets, log: (line: string) => void): Promise<AgentReport & { userId: string }> {
  const existing = await prisma.user.findUnique({ where: { email: AGENT_SEED_EMAIL }, select: { id: true, agentProfile: { select: { id: true, agentCode: true, licenceExpiresOn: true } } } });
  if (existing && !existing.agentProfile) throw new Error(`${AGENT_SEED_EMAIL} exists but is not an agent, so this seed will not use it.`);
  if (existing?.agentProfile) {
    // Whatever is there stays exactly as it is: password, any authenticator set up earlier, bank account and licence are not read back into.
    return {
      outcome: "already_exists",
      userId: existing.id,
      agentId: existing.agentProfile.id,
      code: existing.agentProfile.agentCode,
      licenceExpiresOn: existing.agentProfile.licenceExpiresOn ? existing.agentProfile.licenceExpiresOn.toISOString().slice(0, 10) : null,
      bank: "left as it is",
    };
  }

  const { inviteAgent } = await import("../../src/agents/service");
  const { revokeInvitations } = await import("../../src/admins/invitations");
  const { submitAgentBankChange, settleAgentBankValidations } = await import("../../src/agents/bank");

  const licenceExpiresOn = new Date(startOfUtcDay(new Date()).getTime() + AGENT_SEED_LICENCE_DAYS * DAY_MS).toISOString().slice(0, 10);
  // The real invitation makes the account, the agent profile (and its BXA- code) and the audit entry; the dev seed then stands in for the agent following
  // the link with the shared dev password (agents sign in with a password only; no authenticator).
  const agentId = await inviteAgent(checker.id, { email: AGENT_SEED_EMAIL, name: AGENT_SEED_NAME, licenceNumber: "DEV-LIC-0001", licenceAuthority: "Dev Licensing Authority", licenceExpiresOn }, undefined);
  const profile = await prisma.agentProfile.findUniqueOrThrow({ where: { id: agentId }, select: { userId: true, agentCode: true } });
  const passwordHash = await hashPassword(secrets.password);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: profile.userId }, data: { password: passwordHash, passwordPending: false, emailVerified: true, updatedAt: now } });
    await revokeInvitations(tx, profile.userId, now);
  });

  const outcome = await submitAgentBankChange(
    { agentId, userId: profile.userId },
    { accountHolder: { firstName: "Sam", lastName: "Seedagent" }, accountAddress: { ...ADDRESS, state: undefined }, bankDetails: { ...BANK } },
  );
  await settleAgentBankValidations();
  const account = await prisma.agentBankAccount.findUnique({ where: { agentId }, select: { validationStatus: true } });
  const bank =
    outcome.status === "unchanged" || !account ? "no bank account saved" : account.validationStatus === "validated" ? "validated by Airwallex's sandbox" : account.validationStatus === "refused" ? "REFUSED by Airwallex" : "not validated (Airwallex could not be asked)";
  log(`  agent ${AGENT_SEED_EMAIL}: ${profile.agentCode}, licence to ${licenceExpiresOn}, bank ${bank}`);
  return { outcome: "created", userId: profile.userId, agentId, code: profile.agentCode, licenceExpiresOn, bank };
}

// ---------- an investor the agent brought in ----------

async function ensureInvestor(spec: InvestorSpec, passwordHash: string, agent: { id: string; code: string }, validate: ValidateAccount) {
  const existing = await prisma.user.findUnique({ where: { email: spec.email }, select: { id: true, investorProfile: { select: { id: true, referredByAgentId: true } } } });
  if (existing && !existing.investorProfile) throw new Error(`${spec.email} exists but is not an investor, so this seed will not use it.`);
  if (existing?.investorProfile) {
    return { userId: existing.id, investorId: existing.investorProfile.id, created: false, linked: existing.investorProfile.referredByAgentId === agent.id };
  }

  const wantsBank = spec.kyc === "approved";
  if (wantsBank) {
    const issues = evaluateBankAccount(investorAccountShape(spec));
    if (issues.length > 0) throw new Error(`[agent-seed] The seed's bank account no longer passes the bank-details rules: ${issues.map((i) => i.message).join(" ")}`);
  }
  const now = new Date();
  const check = wantsBank ? await validate(investorAccountShape(spec)) : null; // outside the transaction; unreachable is saved as not yet validated
  // The agent's code at sign-up links the new investor at once (the same rule the real sign-up applies), but only an agent who can take on investors.
  const { findLinkableAgentId, recordCodeLinkInTx } = await import("../../src/agents/referralLinks");
  const linkableAgentId = await findLinkableAgentId(agent.code);
  const kycStatus = spec.kyc === "none" ? null : spec.kyc;

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email: spec.email, password: passwordHash, status: "active", emailVerified: true, createdAt: now, updatedAt: now } });
    const investor = await tx.investorProfile.create({
      data: {
        userId: user.id,
        fullName: spec.fullName,
        phone: "+447700900125",
        country: "GB",
        nationality: "GB",
        address: "12 Example Street, London, EC1A 1BB, United Kingdom",
        identityDocumentType: "passport",
        identityDocumentNumber: spec.identityDocumentNumber,
        kycStatus,
        referredByAgentId: linkableAgentId ?? null,
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.userRole.create({ data: { userId: user.id, roleKey: "investor" } });
    if (linkableAgentId) await recordCodeLinkInTx(tx, { investorId: investor.id, agentId: linkableAgentId, now });
    if (spec.kyc !== "none") {
      const approved = spec.kyc === "approved";
      // A rejected case was submitted and decided, so it carries the same declaration and dates an approved one does, without the approval.
      const decided = approved || spec.kyc === "rejected";
      const kyc = await tx.kycProfile.create({
        data: {
          investorId: investor.id,
          kycType: "individual",
          status: spec.kyc,
          currentStep: decided ? "review" : "identity",
          fullLegalName: spec.fullName,
          dateOfBirth: new Date("1989-04-12"),
          nationality: "GB",
          countryOfResidence: "GB",
          countryOfCitizenship: "GB",
          expectedInvestmentAmount: "50000",
          declarationAccepted: decided,
          declarationAcceptedAt: decided ? now : null,
          submittedAt: decided ? now : null,
          approvedAt: approved ? now : null,
          lastReviewedAt: decided ? now : null,
          updatedAt: now,
        },
      });
      await tx.kycIndividualDetails.create({ data: { kycProfileId: kyc.id, residentialAddress: "12 Example Street, London, EC1A 1BB, United Kingdom" } });
    }
    if (wantsBank && check) {
      await tx.investingAccount.create({
        data: {
          investorId: investor.id,
          type: "individual",
          legalName: spec.fullName,
          firstName: spec.firstName,
          lastName: spec.lastName,
          addressStreet: ADDRESS.street,
          addressCity: ADDRESS.city,
          addressState: null,
          addressPostcode: ADDRESS.postcode,
          addressCountry: ADDRESS.country,
          bankDetails: BANK,
          detailsChangedAt: now,
          ...validationFields(check, now),
        },
      });
    }
    return { userId: user.id, investorId: investor.id };
  });
  return { ...created, created: true, linked: Boolean(linkableAgentId) };
}

// ---------- one investment's life ----------

/** Commit, sign, be shown the funding instructions; and, as far as `upTo` says, receive the money and have the activation approved. */
async function startInvestment(
  investor: { userId: string; fullName: string },
  pkgId: string,
  principal: string,
  upTo: "committed" | "funded" | "active",
  maker: Actor,
  checker: Actor,
  start?: Date,
) {
  const { commit, getFundingInstructions } = await import("../../src/investments/service");
  const { recordFundsReceived } = await import("../../src/investments/activation");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const at = (hour: number) => (start ? moveClockTo(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate(), hour))) : undefined);

  at(8);
  const { investment } = await commit(investor.userId, { packageId: pkgId, principal, payoutFrequency: FREQUENCY, professionalDeclarationAccepted: true, disclaimerAccepted: true });
  at(9);
  await signAgreement(investor.userId, investment.id, investor.fullName);
  await getFundingInstructions(investor.userId, investment.id);
  if (upTo === "committed") return investment.id;
  at(10);
  const funds = await recordFundsReceived(maker.id, maker.roles, investment.id, principal);
  if (upTo === "funded") return investment.id;
  if (!funds.approvalRequest) throw new Error(`The deposit of ${principal} did not raise an activation request (it was ${funds.blocked ? "blocked as a shortfall" : "not matched"}).`);
  at(11);
  await decideApprovalRequest(checker.id, checker.roles, funds.approvalRequest.id, "approved", { remarks: "Dev agent seed." });
  return investment.id;
}

/** Ends the investment early, through the investor's request, the company's decision, the deductions (none) and the second admin. Resumes from wherever a previous run stopped. */
async function endEarly(investor: { userId: string }, investmentId: string, maker: Actor, checker: Actor): Promise<string> {
  const { requestEarlyExit, decideEarlyExit, raiseEarlyExitSettlement } = await import("../../src/maturity/earlyExit");
  const { decideApprovalRequest } = await import("../../src/approvals/service");

  const latest = () => prisma.earlyExitRequest.findFirst({ where: { investmentId }, orderBy: { createdAt: "desc" } });
  let request = await latest();
  if (!request || ["rejected", "cancelled", "settled"].includes(request.status)) {
    await requestEarlyExit(investor.userId, investmentId, { message: "Dev seed: asking to end this investment early so the commission clawback can be looked at." });
    request = await latest();
  }
  if (request && request.status === "requested") {
    await decideEarlyExit({ adminId: checker.id, roles: checker.roles }, request.id, { decision: "approve", noteToInvestor: "Approved for the dev seed." });
    request = await latest();
  }
  if (!request || request.status !== "approved") throw new Error("The early exit request is not in a state this seed can carry on from. Look at it on the early exits screen.");

  let settlement = await prisma.maturitySettlement.findFirst({ where: { earlyExitRequestId: request.id, status: { in: ["pending_approval", "settled"] } } });
  if (!settlement) {
    await raiseEarlyExitSettlement({ adminId: maker.id, roles: maker.roles }, request.id, { deductions: [] });
    settlement = await prisma.maturitySettlement.findFirst({ where: { earlyExitRequestId: request.id, status: { in: ["pending_approval", "settled"] } } });
  }
  if (settlement?.approvalRequestId) {
    const pending = await prisma.approvalRequest.findFirst({ where: { id: settlement.approvalRequestId, status: "pending" }, select: { id: true } });
    if (pending) await decideApprovalRequest(checker.id, checker.roles, pending.id, "approved", { remarks: "Dev agent seed." });
  }
  return request.id;
}

/** Whether building the draft commission batch would also touch another agent's payments (the build covers every agent, as the daily job does). */
async function othersWouldBeBuilt(agentId: string): Promise<boolean> {
  const today = startOfUtcDay(new Date());
  const [due, held, scheduled] = await Promise.all([
    prisma.commission.findFirst({ where: { status: "accrued", paymentId: null, payableFrom: { lte: today }, agentId: { not: agentId } }, select: { id: true } }),
    prisma.commissionPayment.findFirst({ where: { status: "held", heldReason: { in: [...AUTO_CLEARING_HOLD_REASONS] }, agentId: { not: agentId } }, select: { id: true } }),
    prisma.commissionPayment.findFirst({ where: { status: "scheduled", batch: { status: "draft" }, agentId: { not: agentId } }, select: { id: true } }),
  ]);
  return Boolean(due || held || scheduled);
}

// ---------- the agent's notes, the second agent ----------

async function ensureNotes(agentUserId: string, investorIds: Map<SeedStage, string>): Promise<AgentSeedReport["notes"]> {
  const { createOwnNote, updateOwnNote, resolveOwnAgent } = await import("../../src/agents/portal");
  const agent = await resolveOwnAgent(agentUserId);
  const today = startOfUtcDay(new Date());
  const out: AgentSeedReport["notes"] = [];
  for (const spec of AGENT_SEED_NOTES) {
    const existing = await prisma.agentNote.findFirst({ where: { agentId: agent.id, body: spec.body } });
    if (existing) {
      out.push({ key: spec.key, outcome: "already_there", remindOn: existing.remindOn ? existing.remindOn.toISOString().slice(0, 10) : null, done: existing.doneAt !== null });
      continue;
    }
    // The agent's own service, as the agent: the note is about one of their own investors (it refuses anyone else's).
    const remindOn = new Date(today.getTime() + spec.inDays * DAY_MS).toISOString().slice(0, 10);
    const investorId = investorIds.get(spec.about);
    const { note } = await createOwnNote(agentUserId, { body: spec.body, remindOn, ...(investorId ? { investorId } : {}) });
    if (spec.done) await updateOwnNote(agentUserId, note.id, { done: true });
    out.push({ key: spec.key, outcome: "created", remindOn, done: spec.done });
  }
  return out;
}

async function ensureSecondAgent(checker: Actor, secrets: SeedSecrets, log: (line: string) => void): Promise<AgentSeedReport["secondAgent"]> {
  const existing = await prisma.user.findUnique({ where: { email: AGENT_SEED_2_EMAIL }, select: { id: true, agentProfile: { select: { id: true, agentCode: true, lapsedAt: true, lapseReason: true } } } });
  if (existing && !existing.agentProfile) throw new Error(`${AGENT_SEED_2_EMAIL} exists but is not an agent, so this seed will not use it.`);
  if (existing?.agentProfile) {
    const a = existing.agentProfile;
    return { outcome: "already_exists", code: a.agentCode, lapsed: a.lapsedAt !== null, reason: a.lapseReason, note: a.lapsedAt ? "left as it is" : "exists and is not lapsed (perhaps reinstated on purpose); left as it is" };
  }
  const { inviteAgent, lapseAgent } = await import("../../src/agents/service");
  const { revokeInvitations } = await import("../../src/admins/invitations");
  const licenceExpiresOn = new Date(startOfUtcDay(new Date()).getTime() + AGENT_SEED_LICENCE_DAYS * DAY_MS).toISOString().slice(0, 10);
  const agentId = await inviteAgent(checker.id, { email: AGENT_SEED_2_EMAIL, name: AGENT_SEED_2_NAME, licenceNumber: "DEV-LIC-0002", licenceAuthority: "Dev Licensing Authority", licenceExpiresOn }, undefined);
  const profile = await prisma.agentProfile.findUniqueOrThrow({ where: { id: agentId }, select: { userId: true, agentCode: true } });
  const passwordHash = await hashPassword(secrets.password);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: profile.userId }, data: { password: passwordHash, passwordPending: false, emailVerified: true, updatedAt: now } });
    await revokeInvitations(tx, profile.userId, now);
  });
  // Lapsed by an administrator, with the reason they gave: the real lapse (history row, audit entry, the agent's and the admins' notices).
  await lapseAgent(checker.id, agentId, { note: AGENT_SEED_2_LAPSE_NOTE }, undefined);
  const after = await prisma.agentProfile.findUniqueOrThrow({ where: { id: agentId }, select: { lapseReason: true } });
  log(`  agent ${AGENT_SEED_2_EMAIL}: ${profile.agentCode}, lapsed (${after.lapseReason})`);
  return { outcome: "created", code: profile.agentCode, lapsed: true, reason: after.lapseReason };
}

// ---------- a paid commission taken back: the debt ----------

/** The seed agent's commission paid end to end through the real batch, approval, transfer and settlement handler. Resumes from any step. */
async function payThroughBatch(agentId: string, commissionId: string, maker: Actor, checker: Actor, buildAnyway: boolean): Promise<string | null> {
  const { buildCommissionBatch, raiseCommissionBatch } = await import("../../src/commissions/batches");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const { sendOutboundPayment, handleTransferEvent } = await import("../../src/payments/outbound");
  const reload = () => prisma.commission.findUniqueOrThrow({ where: { id: commissionId }, include: { payment: { include: { batch: true } } } });

  let c = await reload();
  if (!c.payment || c.payment.status === "cancelled") {
    if (!buildAnyway && (await othersWouldBeBuilt(agentId))) return "other agents have commission waiting to be built, and building would change their payments too, so nothing was paid";
    await buildCommissionBatch({ source: "manual", actorId: maker.id });
    c = await reload();
    if (!c.payment) return "the build did not take the commission (it may be below the minimum payment, or not yet payable)";
  }
  if (c.payment!.batch.status === "draft") {
    // Raising pays every payment in the batch: only when the seed agent's are the only ones in it.
    const others = await prisma.commissionPayment.count({ where: { batchId: c.payment!.batchId, agentId: { not: agentId }, status: { not: "cancelled" } } });
    if (others > 0) return "the draft batch holds other agents' payments too, and approving it would pay them, so nothing was paid";
    if (c.payment!.status === "held") return "the seed agent's payment in the draft is held, so it was not raised";
    await raiseCommissionBatch({ id: maker.id, roles: maker.roles }, c.payment!.batchId, { remarks: "Dev agent seed." });
    c = await reload();
  }
  const batch = c.payment!.batch;
  if (batch.status === "pending_approval" && batch.approvalRequestId) {
    const pending = await prisma.approvalRequest.findFirst({ where: { id: batch.approvalRequestId, status: "pending" }, select: { id: true } });
    if (pending) await decideApprovalRequest(checker.id, checker.roles, pending.id, "approved", { remarks: "Dev agent seed." });
    c = await reload();
  }
  const payment = c.payment!;
  if (!payment.paymentTransactionId) return `the payment is ${payment.status.replace(/_/g, " ")} with no transfer, so it was not sent`;
  // The transfer, exactly as the running sender makes it (the sandbox in development), then the settlement notice the sandbox never sends by
  // itself, handled by the same code the webhook route calls.
  let tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.paymentTransactionId } });
  if (tx.status === "pending") await sendOutboundPayment(tx.id);
  tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.paymentTransactionId } });
  if (tx.status === "submitted" && tx.airwallexRef && tx.requestId) {
    await handleTransferEvent("payout.transfer.paid", { id: tx.airwallexRef, request_id: tx.requestId, status: "PAID", transfer_amount: tx.amount.toFixed(2), transfer_currency: tx.currency });
  }
  c = await reload();
  return c.status === "paid" ? null : `the commission is ${c.status.replace(/_/g, " ")} after sending (the transfer is ${tx.status}), so it was not taken back`;
}

async function ensureDebt(agentId: string, debtor: { userId: string } | null, investmentId: string | undefined, maker: Actor, checker: Actor, buildAnyway: boolean): Promise<AgentSeedReport["debt"]> {
  if (!debtor || !investmentId) return { outcome: "not_built", amount: null, note: "the debt investor has no investment" };
  const commission = await prisma.commission.findUnique({ where: { investmentId } });
  if (!commission) return { outcome: "not_built", amount: null, note: "the debt investor's investment carries no commission" };
  const existing = await prisma.commissionDebt.findUnique({ where: { commissionId: commission.id } });
  if (existing) return { outcome: "already_there", amount: existing.amount.toFixed(2), status: existing.status };
  if (commission.status === "clawed_back") return { outcome: "not_built", amount: null, note: "the commission was taken back before it was paid, so nothing is owed back" };
  if (commission.status !== "paid") {
    const why = await payThroughBatch(agentId, commission.id, maker, checker, buildAnyway);
    if (why) return { outcome: "not_built", amount: null, note: why };
  }
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
  if (investment.status === "active" && !investment.originalMaturityDate) await endEarly(debtor, investmentId, maker, checker);
  const debt = await prisma.commissionDebt.findUnique({ where: { commissionId: commission.id } });
  return debt ? { outcome: "opened", amount: debt.amount.toFixed(2), status: debt.status } : { outcome: "not_built", amount: null, note: "the investment ended early but no debt was opened (the exit may be outside the clawback period)" };
}

// ---------- a held payment ----------

async function ensureHeldPayment(agentId: string, investmentId: string | undefined, maker: Actor, checker: Actor, buildAnyway: boolean): Promise<AgentSeedReport["heldPayment"]> {
  if (!investmentId) return { outcome: "not_built", reference: null, note: "the held-payment investor has no investment" };
  const commission = await prisma.commission.findUnique({ where: { investmentId }, include: { payment: { include: { batch: { select: { reference: true } } } } } });
  if (!commission) return { outcome: "not_built", reference: null, note: "the held-payment investor's investment carries no commission" };
  let payment = commission.payment;
  if (payment?.status === "held") return { outcome: "already_there", reference: payment.batch.reference, reason: payment.heldAgentReason, agentMessage: agentHoldMessage(payment) };
  if (!payment || payment.status === "cancelled") {
    if (commission.status !== "accrued") return { outcome: "not_built", reference: null, note: `the commission is ${commission.status.replace(/_/g, " ")}` };
    if (!buildAnyway && (await othersWouldBeBuilt(agentId))) return { outcome: "not_built", reference: null, note: "other agents have commission waiting to be built, and building would change their payments too, so nothing was built" };
    const { buildCommissionBatch } = await import("../../src/commissions/batches");
    await buildCommissionBatch({ source: "manual", actorId: maker.id });
    payment = (await prisma.commission.findUniqueOrThrow({ where: { id: commission.id }, include: { payment: { include: { batch: { select: { reference: true } } } } } })).payment;
    if (!payment) return { outcome: "not_built", reference: null, note: "the build did not take the commission (it may be below the minimum payment, or not yet payable)" };
  }
  if (payment.status !== "scheduled") return { outcome: "not_built", reference: payment.batch.reference, note: `the payment is ${payment.status.replace(/_/g, " ")}, so it was not held` };
  // The admin's hold: a note for staff, and the plain reason the agent is shown, picked from the fixed list.
  const { holdPayment } = await import("../../src/commissions/paymentActions");
  await holdPayment(checker.id, payment.id, { agentReason: AGENT_SEED_HOLD_REASON, note: "Dev seed: held so the agent's held-payment screen can be looked at." });
  const held = await prisma.commissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
  return { outcome: "held", reference: payment.batch.reference, reason: held.heldAgentReason, agentMessage: agentHoldMessage(held) };
}

// ---------- entry point ----------

export async function seedAgentScenarios(options: AgentSeedOptions): Promise<AgentSeedReport> {
  const log = options.log ?? (() => undefined);
  const validate = options.validate ?? checkWithAirwallex;
  const maker = await loadActor(options.makerEmail ?? MATURITY_SEED_MAKER_EMAIL, "finance_admin");
  const checker = await loadActor(options.checkerEmail ?? MATURITY_SEED_CHECKER_EMAIL, "admin");
  if (!(await prisma.esignTemplate.findFirst({ where: { status: "active" }, select: { id: true } }))) {
    throw new Error("There is no active agreement template to sign. Set it up first (npm run dev:esign-template).");
  }
  // The same default tiers `npm run db:seed` writes, and only when there are none (a tier someone has edited is never touched).
  const tiers = (await seedDefaultTiers(prisma)) > 0 ? ("created" as const) : ("already_there" as const);

  const agent = await ensureAgent(checker, options.secrets, log);
  const passwordHash = await hashPassword(options.secrets.password);

  const investmentIds = new Map<SeedStage, string>();
  const investorIds = new Map<SeedStage, string>();
  const people = new Map<SeedStage, { userId: string }>();

  /** One investor: the account, the link by code, and the investment as far as its stage needs. */
  async function runSpec(spec: InvestorSpec, start?: Date): Promise<InvestorReport> {
    restoreClock(); // everything not explicitly moved happens in real time
    const who = await ensureInvestor(spec, passwordHash, { id: agent.agentId, code: agent.code }, validate);
    investorIds.set(spec.key, who.investorId);
    people.set(spec.key, { userId: who.userId });
    const stage = await stageOf(who.investorId);
    const base = { key: spec.key, email: spec.email, account: who.created ? ("created" as const) : ("already_exists" as const), linked: who.linked, principal: spec.invest?.principal ?? null };
    if (!who.linked) return { ...base, stage, internalRef: null, investmentId: null, status: null, investment: "none", note: who.created ? "the agent could not take on investors, so no link was made" : "exists but is not linked to the seed agent; left alone" };
    if (!spec.invest) return { ...base, stage, internalRef: null, investmentId: null, status: null, investment: "none" };

    const pkg = await ensureSeedPackage(spec.invest.packageName, { categoryName: AGENT_SEED_CATEGORY, about: "<p>A development package used only to demonstrate an agent's investors. It is not a real offering.</p>" });
    if (pkg.status !== "published") throw new Error(`The dev package "${spec.invest.packageName}" is ${pkg.status}, so nothing can be started on it.`);
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: who.investorId }, select: { fullName: true } });
    const person = { userId: who.userId, fullName: profile.fullName };

    let there = await prisma.investment.findFirst({ where: { investorId: who.investorId, packageId: pkg.id, status: { not: "cancelled" } }, orderBy: { createdAt: "asc" } });
    let outcome: InvestorReport["investment"] = "already_there";
    let note: string | undefined;
    if (!there) {
      const upTo = spec.key === "committed" ? "committed" : spec.key === "funded" ? "funded" : "active";
      const id = await startInvestment(person, pkg.id, spec.invest.principal, upTo, maker, checker, start);
      restoreClock();
      there = await prisma.investment.findUniqueOrThrow({ where: { id } });
      outcome = "built";
      log(`  ${spec.fullName}: ${there.internalRef} ${spec.invest.principal} ${there.status}`);
    } else if (!["active", "matured", "withdrawn", "docs_signed", "pending_funding", "funding_received", "pending_approval"].includes(there.status)) {
      outcome = "left_unfinished";
      note = "never signed: the investor's own unfinished work is not touched";
    }

    // The early-exit investor's last steps are resumable: a run that stopped part-way carries on from where it stopped.
    if (spec.key === "early_exit" && there.status === "active" && !there.originalMaturityDate) {
      await endEarly(person, there.id, maker, checker);
      there = await prisma.investment.findUniqueOrThrow({ where: { id: there.id } });
      outcome = outcome === "already_there" ? "built" : outcome;
      log(`  ${spec.fullName}: ended early, ${there.internalRef} is now ${there.status}`);
    }
    investmentIds.set(spec.key, there.id);
    return { ...base, stage: await stageOf(who.investorId), internalRef: there.internalRef, investmentId: there.id, status: there.status, investment: outcome, note: outcome === "already_there" ? "left as it is" : note };
  }

  const reports: InvestorReport[] = [];
  const extras: InvestorReport[] = [];
  const daysAgo = (n: number) => new Date(startOfUtcDay(new Date()).getTime() - n * DAY_MS);
  try {
    for (const spec of AGENT_SEED_INVESTORS) reports.push(await runSpec(spec, spec.key === "early_exit" ? daysAgo(EARLY_EXIT_ACTIVATED_DAYS_AGO) : undefined));
    // The two outcome flags, and the investor whose paid commission becomes a debt (activated in the past on the moved clock).
    for (const spec of AGENT_SEED_EXTRAS.filter((x) => x.key !== "held")) extras.push(await runSpec(spec, spec.key === "debt" ? daysAgo(DEBT_ACTIVATED_DAYS_AGO) : undefined));
  } finally {
    restoreClock();
  }

  // The closed account: the investor's own request and an admin's approval (nothing of theirs is live, so nothing blocks it).
  const closed = extras.find((r) => r.key === "account_closed")!;
  const closedPerson = people.get("account_closed");
  if (closedPerson && closed.linked && (await prisma.user.findUniqueOrThrow({ where: { id: closedPerson.userId }, select: { status: true } })).status !== "closed") {
    const { requestClosure } = await import("../../src/accountClosure/service");
    const { approveClosure } = await import("../../src/accountClosure/adminService");
    const { request } = await requestClosure({ actorId: closedPerson.userId }, { reason: "Dev seed: closing this account so the agent's closed-account flag can be looked at." });
    await approveClosure({ actorId: checker.id }, request.id);
    closed.stage = await stageOf(investorIds.get("account_closed")!);
    log("  Colin Closed: account closed");
  }

  // The Active investor's commission goes into the draft batch through the real build; the early-exit investor's was reversed before it could.
  const activeId = investmentIds.get("active");
  const draft: AgentSeedReport["draft"] = { outcome: "not_built", reference: null };
  const activeCommission = activeId ? await prisma.commission.findUnique({ where: { investmentId: activeId } }) : null;
  if (!activeCommission) {
    draft.note = "the Active investor has no commission to build";
  } else if (activeCommission.paymentId) {
    const payment = await prisma.commissionPayment.findUniqueOrThrow({ where: { id: activeCommission.paymentId }, include: { batch: { select: { reference: true } } } });
    draft.outcome = "already_there";
    draft.reference = payment.batch.reference;
    draft.note = "left as it is";
  } else if (activeCommission.status !== "accrued") {
    draft.note = `the commission is ${activeCommission.status.replace(/_/g, " ")}, so it is not built into a batch`;
  } else if (!options.buildDraftAnyway && (await othersWouldBeBuilt(agent.agentId))) {
    draft.note = "other agents have commission waiting to be built into the draft, and building would change their payments too, so nothing was built. Build it yourself when you want it (POST /admin/commissions/batches/build), or run this seed again with --build-draft-anyway";
  } else {
    const { buildCommissionBatch } = await import("../../src/commissions/batches");
    const built = await buildCommissionBatch({ source: "manual", actorId: maker.id });
    const after = await prisma.commission.findUniqueOrThrow({ where: { id: activeCommission.id }, include: { payment: { include: { batch: { select: { reference: true } } } } } });
    if (after.payment) {
      draft.outcome = "built";
      draft.reference = after.payment.batch.reference ?? built.batchReference;
    } else {
      draft.note = "the build ran but did not take the commission (it may be below the minimum payment, or not yet payable)";
    }
  }

  // Paid, then taken back: what the agent owes back. Then the held payment, which is built after it so the debt is deducted from it.
  let debt: AgentSeedReport["debt"];
  let heldPayment: AgentSeedReport["heldPayment"];
  try {
    debt = await ensureDebt(agent.agentId, people.get("debt") ?? null, investmentIds.get("debt"), maker, checker, options.buildDraftAnyway ?? false);
    if (debt.outcome === "opened") log(`  Dara Debt: paid, then ended early: ${debt.amount} owed back`);
    extras.push(await runSpec(AGENT_SEED_EXTRAS.find((x) => x.key === "held")!));
    heldPayment = await ensureHeldPayment(agent.agentId, investmentIds.get("held"), maker, checker, options.buildDraftAnyway ?? false);
    if (heldPayment.outcome === "held") log(`  Hana Held: payment held in ${heldPayment.reference}`);
  } finally {
    restoreClock();
  }
  for (const r of extras) {
    if (r.investmentId) {
      const fresh = await prisma.investment.findUniqueOrThrow({ where: { id: r.investmentId }, select: { status: true } });
      r.status = fresh.status;
    }
    r.stage = await stageOf(investorIds.get(r.key)!);
  }

  const notes = await ensureNotes(agent.userId, investorIds);
  const secondAgent = await ensureSecondAgent(checker, options.secrets, log);

  const commissions: AgentSeedReport["commissions"] = [];
  for (const key of ["active", "early_exit", "debt", "held"] as const) {
    const id = investmentIds.get(key);
    if (!id) continue;
    const c = await prisma.commission.findUnique({ where: { investmentId: id }, include: { investment: { select: { internalRef: true } } } });
    if (c) commissions.push({ key, internalRef: c.investment.internalRef, amount: c.amount.toFixed(2), status: c.status, inDraftBatch: Boolean(c.paymentId) && c.status === "accrued" });
  }

  return { tiers, agent, investors: reports, extras, commissions, draft, debt, heldPayment, notes, secondAgent };
}

/** The pipeline stage the agent sees for this investor, read the way the agent's own screens read it. */
async function stageOf(investorId: string): Promise<string> {
  const { derivePipeline } = await import("../../src/agents/pipeline");
  const i = await prisma.investorProfile.findUniqueOrThrow({
    where: { id: investorId },
    select: { user: { select: { status: true } }, kycProfile: { select: { status: true } }, investments: { select: { status: true } } },
  });
  return derivePipeline({ kycStatus: i.kycProfile?.status, userStatus: i.user.status, investmentStatuses: i.investments.map((x) => x.status) }).stage;
}
