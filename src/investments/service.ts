import { decidePooling, poolingColumns } from "../pools/investor";
import { resolveAgentIdAtCommit } from "../agents/referralLinks";
import { prisma } from "../lib/prisma";
import { maturityKindOf } from "../maturity/kind";
import { MATURITY_OUTCOME_INCLUDE, maturityOutcomeOf } from "../maturity/outcome";
import { PayoutFrequency, Prisma } from "../generated/prisma/client";
import { bankDetailsForRead, resolveOwnInvestorProfile } from "../investors/service";
import { maskBankDetailsRecord } from "../investors/bank/account";
import { resolvePartyFacts } from "../investors/partyFacts";
import { getPackagePayoutOptions } from "../packages/service";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors/AppError";
import { CommitInvestmentInput, UpdateDraftInvestmentInput } from "./schema";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { fieldsFromRow, recordedBankDetailsMatch, shapeBankDetails } from "../packages/bankDetails";
import { newestInvestingAccountId } from "./investingAccountLink";
import { InvestmentEventActor, investorEventActor, recordInvestmentCreated, transitionInvestment } from "./events";
import { PACKAGE_TERMS_INCOMPLETE_MESSAGE, resolveRoiRange } from "../returns/terms";
import { assertMayCommitWhileRescreening } from "../kyc/rescreen";

// ==========================================================
// Slice 3, 6.2 "Invest flow data" — generateInvestmentReference/buildAgreementPartySnapshot
// were built as data-layer pieces for the future commit endpoint. 6.3 (below, commit/list/
// get/updateDraft) is that endpoint. buildAgreementPartySnapshot is still unused by commit on
// purpose — the party snapshot freezes at SIGNING (6.4, not built yet), not at commit, so an
// investor who corrects their bank details before signing gets the corrected values on the
// document. See CLAUDE.md's invest-flow-data and commit entries for the full design writeup.
// ==========================================================

/**
 * Generates the unique payment/agreement reference every investment gets at commit.
 *
 * Backed by a plain Postgres sequence (`investment_reference_seq`, created in this task's
 * migration) rather than e.g. `COUNT(*) + 1` or a max-lookup — a sequence's `nextval()` is
 * atomic under concurrent access by construction (Postgres guarantees no two callers ever
 * receive the same value, with no explicit locking needed), which is exactly what "unique,
 * sequential, and safe under concurrent commits" requires. Values are strictly increasing and
 * never repeat; a rolled-back transaction "burns" the value it drew (a gap), the same
 * accepted tradeoff every invoice-numbering system using a DB sequence makes — sequencing
 * itself (uniqueness + strict ordering) is never broken, only occasionally not gap-free.
 */
export async function generateInvestmentReference(): Promise<string> {
  const rows = await prisma.$queryRaw<{ nextval: bigint }[]>`SELECT nextval('investment_reference_seq') AS nextval`;
  return `BX-${rows[0].nextval.toString()}`;
}

// Slice 3, 6.7 "Airwallex inbound" — the exact shape generateInvestmentReference() above
// produces. Exported so payments/service.ts's reconciliation matching can tell "a reference
// that isn't ours" (any string not matching this — including the sandbox's own literal "test"
// placeholder for a deposit with no reference at all, confirmed live) apart from "a reference
// in our own format that just doesn't match any real investment" — two different unmatched
// cases the task asks for, not one. See CLAUDE.md's payments-webhook entry.
export const OUR_REFERENCE_PATTERN = /^BX-\d+$/;

export function looksLikeOurReference(reference: string): boolean {
  return OUR_REFERENCE_PATTERN.test(reference.trim());
}

export interface AgreementPartySnapshot {
  // The party details the agreement prints, as they stood at signing — including any the investor
  // corrected on the document (see CLAUDE.md's agreement-corrections entry). Resolved by
  // investors/partyFacts.ts, the same place the merged document reads from.
  partyType: "individual" | "business";
  fullName: string;
  email: string;
  phone: string;
  nationalityOrJurisdiction: string | null;
  primaryIdentityNumber: string | null;
  taxId: string | null;
  address: string | null;
  identityDocumentType: string | null;
  identityDocumentNumber: string | null;
  nextOfKin: {
    name: string;
    relationship: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
  } | null;
  bankDetails: {
    legalName: string;
    details: Prisma.JsonValue;
    // The account holder's names and address (investor bank details, 6.2). Absent on a snapshot
    // frozen before they existed; the agreement itself never prints them.
    firstName?: string | null;
    lastName?: string | null;
    address?: { street: string | null; city: string | null; state: string | null; postcode: string | null; country: string | null } | null;
  } | null;
}

// A snapshot frozen before the party details were included has none of the keys below.
const PARTY_FACT_KEYS = [
  "partyType",
  "fullName",
  "email",
  "phone",
  "nationalityOrJurisdiction",
  "primaryIdentityNumber",
  "taxId",
  "address",
] as const;
export type StoredAgreementPartySnapshot = Omit<AgreementPartySnapshot, (typeof PARTY_FACT_KEYS)[number]> &
  Partial<Pick<AgreementPartySnapshot, (typeof PARTY_FACT_KEYS)[number]>>;

/**
 * Builds a frozen copy of whatever the investor's CURRENT party details are (name, contact,
 * nationality, identity, address, next of kin, bank account), for signing to store on
 * investments.agreement_party_snapshot.
 *
 * This is a pure read — it never writes anything itself. The freeze happens by the CALLER
 * persisting the returned object onto a specific investment row at signing; editing the
 * investor's profile or investing account afterward can never reach back and change that
 * already-stored copy, which is the whole point (see CLAUDE.md's no-retrospective-change
 * rule). investments.investing_account_id (the live FK) is a separate, deliberately NOT
 * frozen concern — see the schema comment on Investment.agreementPartySnapshot.
 *
 * `db` lets signing and corrections read inside their own transaction.
 */
export async function buildAgreementPartySnapshot(
  investorId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<AgreementPartySnapshot> {
  const investor = await db.investorProfile.findUniqueOrThrow({
    where: { id: investorId },
    include: { user: true, kycProfile: { include: { individualDetails: true, companyKyc: true } } },
  });
  const investingAccount = await db.investingAccount.findFirst({
    where: { investorId },
    orderBy: { createdAt: "desc" },
  });

  return {
    ...resolvePartyFacts({ investor, kycProfile: investor.kycProfile }),
    identityDocumentType: investor.identityDocumentType,
    identityDocumentNumber: investor.identityDocumentNumber,
    nextOfKin: investor.nextOfKinName
      ? {
          name: investor.nextOfKinName,
          relationship: investor.nextOfKinRelationship,
          phone: investor.nextOfKinPhone,
          email: investor.nextOfKinEmail,
          address: investor.nextOfKinAddress,
        }
      : null,
    bankDetails: investingAccount
      ? {
          legalName: investingAccount.legalName,
          details: bankDetailsForRead(investingAccount.bankDetails) as Prisma.JsonValue,
          firstName: investingAccount.firstName,
          lastName: investingAccount.lastName,
          address: {
            street: investingAccount.addressStreet,
            city: investingAccount.addressCity,
            state: investingAccount.addressState,
            postcode: investingAccount.addressPostcode,
            country: investingAccount.addressCountry,
          },
        }
      : null,
  };
}

// ==========================================================
// Slice 3, 6.3 — Commit. An approved investor commits to a published package; the investment
// is created in draft. No ledger postings here (MoneyFlow §1) — money only moves later.
// ==========================================================

const INVESTMENT_INCLUDE = {
  package: { select: { id: true, name: true, isDynamic: true, tenureYears: true } },
  investor: { select: { investorRfid: true } },
  // The investment a matured one was reinvested into (one live reinvestment per source, by a unique index); a cancelled draft no longer counts.
  reinvestments: { where: { status: { not: "cancelled" } }, select: { id: true, investorId: true }, take: 1 },
  // What `maturityOutcome` is worked out from (maturity/outcome.ts).
  ...MATURITY_OUTCOME_INCLUDE,
} satisfies Prisma.InvestmentInclude;

// A snapshot frozen while the bank form still asked for a currency may carry one (two signed
// agreements hold a value that isn't a currency). The record is left exactly as signed — the
// agreement never printed it — but it is not shown: every account is USD (PLATFORM_CURRENCY). The account
// number and IBAN are shown masked to their last four characters, for the investor and for an admin alike: the
// whole values stay in the stored snapshot and on the signed PDF only.
export function snapshotForRead(stored: Prisma.JsonValue | null): StoredAgreementPartySnapshot | null {
  if (!stored) return null;
  const snapshot = stored as unknown as StoredAgreementPartySnapshot;
  if (!snapshot.bankDetails) return snapshot;
  return {
    ...snapshot,
    bankDetails: { ...snapshot.bankDetails, details: maskBankDetailsRecord(bankDetailsForRead(snapshot.bankDetails.details)) as Prisma.JsonValue },
  };
}

// Explicit pick, not a raw-row spread. disclaimerAcceptedText and agreementPartySnapshot are
// included: they are the investor's own agreement (what they accepted, and the identity,
// next-of-kin and bank details printed on the document they signed), all already readable by
// them through their own profile endpoints. agreementPartySnapshot is null until signing.
export function shapeInvestment(row: Prisma.InvestmentGetPayload<{ include: typeof INVESTMENT_INCLUDE }>) {
  return {
    id: row.id,
    investorId: row.investorId,
    // The investor's own RFID — null until their first investment has been activated.
    investorRfid: row.investor.investorRfid,
    packageId: row.packageId,
    agentId: row.agentId,
    maturityKind: maturityKindOf(row),
    // What became of the money once all of it was dealt with: withdrawn, reinvested or partial; null while running or settling, and for an early exit (maturityKind).
    maturityOutcome: maturityOutcomeOf(row),
    // A reinvestment names the matured investment its money came from; the matured one names the reinvestment (null while none is started).
    // Both are the same investor's own: a reinvestment is only ever created for the owner of its source, and the second is checked again here.
    reinvestedFromInvestmentId: row.reinvestedFromInvestmentId,
    reinvestedIntoInvestmentId: row.reinvestments.find((r) => r.investorId === row.investorId)?.id ?? null,
    principal: row.principal,
    // amountReceived/shortfall — short-deposit work (CLAUDE.md's short-deposit entry). shortfall
    // is derived here (principal - amountReceived), not stored, so it can never drift from the
    // two figures it's computed from.
    amountReceived: row.amountReceived,
    shortfall: row.amountReceived === null ? null : row.principal.minus(row.amountReceived),
    currency: row.currency,
    payoutFrequency: row.payoutFrequency,
    chosenTenureYears: row.chosenTenureYears,
    internalRef: row.internalRef,
    status: row.status,
    // When the investor said they had sent their payment — a statement, not proof (see
    // investments/paymentSent.ts). Null if they haven't said so.
    paymentSentAt: row.paymentSentAt,
    // Same, for the difference on a funding_shortfall investment.
    topUpSentAt: row.topUpSentAt,
    professionalDeclarationAccepted: row.professionalDeclarationAccepted,
    professionalDeclarationAcceptedAt: row.professionalDeclarationAcceptedAt,
    disclaimerAcceptedAt: row.disclaimerAcceptedAt,
    disclaimerAcceptedText: row.disclaimerAcceptedText,
    // Only that this is a pooled investment and whether it has been placed; never the pool's id, reference or other members.
    poolInvestment: row.poolingAcceptedAt ? { state: row.poolId ? ("in_pool" as const) : ("waiting_for_pool" as const) } : null,
    poolingAcceptedAt: row.poolingAcceptedAt,
    poolingAcceptedText: row.poolingAcceptedText,
    agreementPartySnapshot: snapshotForRead(row.agreementPartySnapshot),
    startDate: row.startDate,
    maturityDate: row.maturityDate,
    // The date the signed agreement named, kept when an early exit moved `maturityDate` to the exit date; null for an investment whose date never moved. Read only.
    originalMaturityDate: row.originalMaturityDate,
    lockInEnd: row.lockInEnd,
    createdAt: row.createdAt,
    package: row.package,
  };
}

export async function findOwnInvestmentOrThrow(investorId: string, investmentId: string) {
  const investment = await prisma.investment.findFirst({
    where: { id: investmentId, investorId },
    include: INVESTMENT_INCLUDE,
  });
  // 404, not 403 — same anti-enumeration discipline as C2's published-package gate: investor A
  // can't tell "doesn't exist" from "belongs to investor B" for an id they guessed.
  if (!investment) throw new NotFoundError("Investment");
  return investment;
}

export async function commit(userId: string, input: CommitInvestmentInput) {
  const investor = await resolveOwnInvestorProfile(userId);

  if (investor.kycStatus !== "approved") {
    throw new ForbiddenError(
      `Your KYC must be approved before you can invest (current status: ${investor.kycStatus ?? "not started"})`,
    );
  }
  // While compliance must screen the investor again (kyc/rescreen.ts), no new investment starts; the message says nothing about why.
  await assertMayCommitWhileRescreening(investor.id);

  // Published only, 404 otherwise — a draft/archived package must be indistinguishable from a
  // non-existent one, same discipline as C2 (packages/service.ts's getPublishedPackage).
  const pkg = await prisma.package.findUnique({ where: { id: input.packageId } });
  if (!pkg || pkg.status !== "published") throw new NotFoundError("Package");

  // Resume: an investor who already has an unsigned draft for THIS package gets it back
  // as-is — POST is idempotent per (investor, package) while status stays "draft". The
  // submitted body is intentionally not re-validated or applied here; PATCH is what changes
  // an existing draft's fields (see updateDraft below). A second, distinct subscription to the
  // same package is still allowed once the first one has moved past draft (docs_signed
  // onward) — this check is scoped to status="draft" specifically, not "any investment in
  // this package".
  const existingDraft = await prisma.investment.findFirst({
    where: { investorId: investor.id, packageId: pkg.id, status: "draft" },
    include: INVESTMENT_INCLUDE,
  });
  if (existingDraft) return { investment: shapeInvestment(existingDraft), resumed: true };

  // Under the package minimum is allowed only by accepting the pooling disclaimer (pools/investor.ts); the same error as before otherwise.
  const pooling = await decidePooling(prisma, pkg, input.principal, input, null);

  const payoutOptions = await getPackagePayoutOptions(pkg.id);
  if (!payoutOptions.includes(input.payoutFrequency)) {
    throw new ValidationError({
      field: "payoutFrequency",
      message: `Must be one of this package's payout options: ${payoutOptions.join(", ") || "(none configured)"}`,
      allowed: payoutOptions,
      provided: input.payoutFrequency,
    });
  }

  if (pkg.isDynamic) {
    if (input.chosenTenureYears === undefined) {
      throw new ValidationError({
        field: "chosenTenureYears",
        message: "Required for a dynamic package — choose a tenure between 1 and 5 years",
      });
    }
  } else if (input.chosenTenureYears !== undefined) {
    throw new ValidationError({
      field: "chosenTenureYears",
      message: "Not accepted for a fixed-tenure package — this package's own tenureYears applies",
    });
  }

  // Package-configuration precondition, not an investor-input problem — checked before the
  // investor's own acceptance flag, so a package with no disclaimer authored yet reports the
  // same 409 regardless of what disclaimerAccepted was sent. Same "whitespace/markup-only
  // counts as missing" rule assertPublishReady (packages/service.ts) now enforces at publish
  // time, kept here too since a package published before that check existed could still be
  // whitespace-only, or (now that the field holds HTML) markup-only (e.g. "<p></p>").
  if (isRichTextEffectivelyEmpty(pkg.disclaimerText)) {
    throw new ConflictError("This package has no disclaimer configured yet and cannot be invested in");
  }
  // Package-configuration precondition too: a package whose return terms are not set up cannot be signed
  // (the agreement freezes the investment's range), so it cannot be committed to either.
  if (!(await resolveRoiRange(prisma, pkg, input.chosenTenureYears ?? null))) {
    throw new ConflictError(PACKAGE_TERMS_INCOMPLETE_MESSAGE);
  }
  if (!input.disclaimerAccepted) {
    throw new BadRequestError("Package disclaimer must be accepted");
  }
  if (!input.professionalDeclarationAccepted) {
    throw new BadRequestError("Professional investor declaration must be accepted");
  }

  const now = new Date();
  const internalRef = await generateInvestmentReference();

  try {
    const investment = await prisma.$transaction(async (tx) => {
      const created = await tx.investment.create({
      data: {
        investorId: investor.id,
        packageId: pkg.id,
        // The account payouts and refunds will go to: the investor's newest, the same one the
        // agreement snapshot names at signing. Null if they have none yet — signing sets it then.
        investingAccountId: await newestInvestingAccountId(tx, investor.id),
        // Snapshot, not a live reference — a later change to the investor's agent never moves
        // an already-committed investment's commission (commissions read this column, not
        // investor_profiles.referred_by_agent_id). The investor's current link, after applying any due today.
        agentId: await resolveAgentIdAtCommit(tx, investor.id),
        principal: input.principal,
        payoutFrequency: input.payoutFrequency,
        chosenTenureYears: input.chosenTenureYears,
        status: "draft",
        internalRef,
        professionalDeclarationAccepted: true,
        professionalDeclarationAcceptedAt: now,
        disclaimerAcceptedText: pkg.disclaimerText,
        disclaimerAcceptedAt: now,
        ...poolingColumns(pooling),
        createdAt: now,
      },
      include: INVESTMENT_INCLUDE,
      });
      await recordInvestmentCreated(tx, created, investorEventActor(userId), {
        principal: input.principal,
        payoutFrequency: input.payoutFrequency,
      });
      return created;
    });

    return { investment: shapeInvestment(investment), resumed: false };
  } catch (err) {
    // Lost a create race against a concurrent commit for the same (investor, package) — the
    // existingDraft check above is only safe-by-convention until two requests both pass it at
    // once; the partial unique index from this task's migration
    // (investments_one_draft_per_investor_package) is what actually prevents two draft rows,
    // and this is where the loser recovers instead of surfacing a raw 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await prisma.investment.findFirstOrThrow({
        where: { investorId: investor.id, packageId: pkg.id, status: "draft" },
        include: INVESTMENT_INCLUDE,
      });
      return { investment: shapeInvestment(winner), resumed: true };
    }
    throw err;
  }
}

export async function listMine(userId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const rows = await prisma.investment.findMany({
    where: { investorId: investor.id },
    include: INVESTMENT_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  return { investments: rows.map(shapeInvestment) };
}

export async function getMine(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await findOwnInvestmentOrThrow(investor.id, investmentId);
  return { investment: shapeInvestment(investment) };
}

// Amount/payout frequency/MAF tenure are editable up to signing — once an investment leaves
// draft (docs_signed onward), these are fixed because they're printed on the agreement (see
// CLAUDE.md's invest-flow-data entry and the Slice3 plan's "resume where they left off" note).
// Re-validates whichever fields are present against the SAME rules commit() applies, using the
// merged existing+incoming state (same pattern as packages/service.ts's updatePackage) — e.g.
// sending only a new payoutFrequency still checks it against the package's real options, and
// switching chosenTenureYears on a fixed package (impossible via commit, since it's rejected
// there) can't be reintroduced through here either, since isDynamic can't change on a package
// mid-flight and the merged state is always evaluated against the actual package row.
export async function updateDraft(userId: string, investmentId: string, input: UpdateDraftInvestmentInput) {
  const investor = await resolveOwnInvestorProfile(userId);
  const existing = await findOwnInvestmentOrThrow(investor.id, investmentId);
  return { investment: shapeInvestment(await applyDraftUpdate(prisma, existing, input)) };
}

/**
 * The one place a draft investment's terms are validated and changed — the terms step
 * (updateDraft above) and the investor correcting the terms on the agreement itself
 * (esign/service.ts's correctAgreementTerms) both go through it, so the payout frequency must
 * always be one the package offers and the tenure is always required for a dynamic package and
 * refused for a fixed one, wherever the change is made. `db` lets the agreement correction run it
 * inside its own transaction, under the envelope lock. Ownership and the "which investment"
 * question are the caller's: it passes in the investment it already resolved as the caller's own.
 */
export async function applyDraftUpdate(
  db: Prisma.TransactionClient | typeof prisma,
  existing: { id: string; status: string; packageId: string; principal: Prisma.Decimal; payoutFrequency: string | null; chosenTenureYears: number | null; reinvestedFromInvestmentId?: string | null },
  input: UpdateDraftInvestmentInput,
) {
  // A reinvestment's amount, package, term and payout schedule were agreed with the investor before it was created; changing one here would sign something else.
  if (existing.reinvestedFromInvestmentId) {
    throw new ConflictError("The terms of a reinvestment were agreed with you in advance and cannot be changed here. If something is wrong, tell us and we will change them.");
  }
  if (existing.status !== "draft") {
    throw new ConflictError(`Cannot edit an investment once it has moved past draft (current status: ${existing.status})`);
  }

  const pkg = await db.package.findUniqueOrThrow({ where: { id: existing.packageId } });

  const principal = input.principal ?? existing.principal.toString();
  // Under the package minimum needs the pooling consent (kept, given or withdrawn here); raised to the minimum it is dropped (pools/investor.ts).
  const current = await db.investment.findUniqueOrThrow({ where: { id: existing.id }, select: { poolingAcceptedAt: true } });
  const pooling = await decidePooling(db, pkg, principal, input, current);

  const payoutFrequency = input.payoutFrequency ?? existing.payoutFrequency;
  if (payoutFrequency) {
    const payoutOptions = await getPackagePayoutOptions(pkg.id);
    if (!payoutOptions.includes(payoutFrequency as PayoutFrequency)) {
      throw new ValidationError({
        field: "payoutFrequency",
        message: `Must be one of this package's payout options: ${payoutOptions.join(", ") || "(none configured)"}`,
        allowed: payoutOptions,
        provided: payoutFrequency,
      });
    }
  }

  const chosenTenureYears = input.chosenTenureYears !== undefined ? input.chosenTenureYears : existing.chosenTenureYears;
  if (pkg.isDynamic && chosenTenureYears == null) {
    throw new ValidationError({
      field: "chosenTenureYears",
      message: "Required for a dynamic package — choose a tenure between 1 and 5 years",
    });
  }
  if (!pkg.isDynamic && chosenTenureYears != null) {
    throw new ValidationError({
      field: "chosenTenureYears",
      message: "Not accepted for a fixed-tenure package — this package's own tenureYears applies",
    });
  }

  // A tenure the package has no terms for cannot be chosen (a dynamic package's range is per tenure).
  if (input.chosenTenureYears !== undefined && !(await resolveRoiRange(db, pkg, chosenTenureYears))) {
    throw new ConflictError(PACKAGE_TERMS_INCOMPLETE_MESSAGE);
  }

  return db.investment.update({
    where: { id: existing.id },
    data: {
      principal: input.principal,
      payoutFrequency: input.payoutFrequency,
      chosenTenureYears: input.chosenTenureYears,
      ...poolingColumns(pooling),
    },
    include: INVESTMENT_INCLUDE,
  });
}

// ==========================================================
// Slice 3, 6.5 — Funding instructions. Once an investment is signed, the investor needs
// somewhere to send their principal and a reference so the incoming wire can be matched back
// to it. No ledger postings here (MoneyFlow §1) — this is a status change and a read.
//
// The account to pay into belongs to the investment's PACKAGE (package_bank_details, see CLAUDE.md's
// package bank details entry) and is read live on every request, so nobody is sent to an account
// the company has since replaced. The investment only RECORDS the account it was last shown
// (investments.funding_bank_details, rewritten when it differs) for the admin manual-payment
// options; that record never decides what is shown.
//
// docs_signed -> pending_funding happens HERE, on first read, not inside esign's sign() —
// mirrors the existing "first admin open" idiom (kyc/adminService.ts's getCase, submitted ->
// under_review). This was a deliberate choice over transitioning inline at signing:
//   1. Signing (esign/service.ts) has no reason to know about funding config or the
//      pending_funding status at all — keeping the transition here keeps that module's only
//      concern "is this document correctly executed", not "is the investor now ready to pay".
//   2. It's what the existing tests already assert: esign's own suite checks the investment is
//      docs_signed immediately after signing completes.
//   3. It's naturally idempotent and race-safe the same way the KYC precedent is: the guard
//      condition (status === "docs_signed") is also the WHERE clause of the write, so two
//      concurrent reads can't both "win" the transition — see below.
// ==========================================================

/**
 * docs_signed -> pending_funding, idempotently and race-safely (an updateMany guarded by the
 * WHERE, not a plain update — see the module-header comment above for why). Factored out of
 * getFundingInstructions so payments/service.ts's webhook handler can call the exact same
 * transition for an investment the investor never got around to loading this page for yet —
 * a deposit having genuinely arrived, with a reference that matches, is itself strong enough
 * evidence that this investment is awaiting funds; the webhook shouldn't fail just because
 * nobody happened to GET /funding-instructions first.
 *
 * Takes an optional `client` (defaults to the bare `prisma` export) so a caller that needs this
 * write to commit atomically alongside its own — payments/service.ts's manual-reconciliation-
 * match confirm step, which runs entirely inside a maker-checker approval's own transaction —
 * can pass that `tx` through instead of this statement opening a separate connection.
 */
export async function ensurePendingFunding(
  investmentId: string,
  client: Prisma.TransactionClient | typeof prisma,
  actor: InvestmentEventActor,
  metadata: Prisma.InputJsonObject = {},
): Promise<void> {
  const run = async (tx: Prisma.TransactionClient) => {
    await transitionInvestment(tx, { investmentId, from: ["docs_signed"], to: "pending_funding", type: "funding_instructions_shown", actor, metadata });
  };
  if ("$transaction" in client) await client.$transaction(run);
  else await run(client);
}

// Fixed wording, shared by the funding-instructions response and the downloadable payment
// instructions document so the two can never say different things.
export const FUNDING_CHARGES_NOTE =
  "Your bank, and any intermediary bank the transfer passes through, may deduct charges along the way, so the amount received can be slightly less than the amount sent. How any shortfall is treated will be communicated separately.";
export const FUNDING_ROUTING_NOTE =
  "If both an ACH routing number and a Fedwire routing number are shown, use the one that matches how you are sending the transfer — ACH for a domestic ACH transfer, Fedwire for a domestic wire. Using the wrong one can delay or misroute your payment.";

export function buildFundingNotes(reference: string): string[] {
  return [
    `Include the reference "${reference}" with your transfer — it is how your payment is matched to this investment. A transfer sent without it cannot be matched automatically.`,
    FUNDING_CHARGES_NOTE,
    FUNDING_ROUTING_NOTE,
  ];
}

/**
 * The one place funding instructions are resolved for an investment — reads the package's CURRENT
 * bank details, records them on the investment as what it was last shown, and moves
 * docs_signed -> pending_funding. Shared by GET /funding-instructions and the payment instructions
 * PDF so both always show the same account, and so asking for the document counts as "being shown
 * the instructions" exactly like asking for the JSON does.
 */
export async function resolveFundingInstructions(
  investment: {
    id: string;
    status: string;
    internalRef: string;
    packageId: string;
    fundingBankDetails: Prisma.JsonValue | null;
    reinvestedFromInvestmentId?: string | null;
  },
  actor: InvestmentEventActor,
) {
  // A reinvestment is paid for from the matured investment's principal inside the company: there is no account to send money to.
  if (investment.reinvestedFromInvestmentId) throw new ConflictError("This investment is funded from your matured investment, so there is no payment for you to make.");
  if (investment.status === "draft") {
    throw new ConflictError(
      "This investment hasn't been signed yet — funding instructions aren't available until then",
    );
  }

  // Always the package's account as it is NOW: read on every request, never the record below.
  // Done before the status moves, so a package with no account leaves the investment as it was.
  const current = await prisma.packageBankDetails.findUnique({ where: { packageId: investment.packageId } });
  if (!current) {
    throw new ConflictError("The payment details for this package haven't been set up yet. Please contact us.");
  }
  const shown = fieldsFromRow(current);

  // Record what this investor was last shown (the admin manual-payment options list it). Written
  // only when it differs; it is never read back to decide what to show.
  if (!recordedBankDetailsMatch(investment.fundingBankDetails, shown)) {
    await prisma.investment.update({ where: { id: investment.id }, data: { fundingBankDetails: shown } });
  }

  if (investment.status === "docs_signed") {
    await ensurePendingFunding(investment.id, prisma, actor);
  }

  return {
    reference: investment.internalRef,
    bankDetails: shapeBankDetails(shown),
    notes: buildFundingNotes(investment.internalRef),
  };
}

export async function getFundingInstructions(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await findOwnInvestmentOrThrow(investor.id, investmentId);
  return resolveFundingInstructions(investment, investorEventActor(userId));
}
