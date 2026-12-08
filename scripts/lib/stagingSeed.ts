import { prisma } from "../../src/lib/prisma";
import { hashPassword } from "../../src/lib/password";
import { normalizeEmail } from "../../src/lib/email";
import { assignRoles } from "../../src/users/roles";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { checkWithAirwallex, type AirwallexCheck } from "../../src/investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../../src/investors/bank/evaluate";
import type { BankAccountShape } from "../../src/investors/bank/types";
import type { PayoutFrequency } from "../../src/generated/prisma/client";
import { AGREEMENT_FIELDS } from "./agreementTemplateFields";
import { AGREEMENT_PDF_PATH, draftAgreementTemplate } from "./agreementTemplateSeed";

/**
 * The staging demo set (scripts/seed-staging.ts): a small, safe data set so the portals and the mobile app have something to show on a
 * fresh staging server. Admins (two `admin`s so one can raise and the other approve, a finance admin, a compliance admin; NEVER the super
 * admin, who is created by hand with `admin:bootstrap`), three investors with KYC approved and a complete payout account, one agent who
 * referred one of them, three published packages, and the agreement template published through maker-checker. No investment, no money.
 *
 * Idempotent: everything is found by its email or name first and, when it exists, left exactly as it is (passwords, MFA, roles and records
 * are never read back into or changed). Passwords come from the environment only and are never printed.
 *
 * Every address is a plus-address of ONE real mailbox (STAGING_SEED_EMAIL, e.g. qa@example.com -> qa+investor1@...): staging
 * really sends email, and a seeded address that bounces would harm the sending domain.
 */

export interface StagingSeedSecrets {
  /** Every seeded investor's and the agent's password. */
  password: string;
  /** Every seeded admin's password. */
  adminPassword: string;
  /** A base32 authenticator secret every seeded admin is enrolled with, or null: each then enrols at first sign-in (an emailed code). */
  totpSecret: string | null;
  /** The real mailbox every seeded address is a plus-address of. */
  mailbox: { local: string; domain: string };
}

/** Only on a staging server: NODE_ENV production with APP_ENV staging (config/env.ts holds such a server to the Airwallex sandbox). */
export function assertStagingSeedAllowed(env: { NODE_ENV?: string; APP_ENV?: string }): void {
  if (env.NODE_ENV !== "production" || (env.APP_ENV ?? "").trim() !== "staging") {
    throw new Error(
      `[staging-seed] Refusing to run: this seed runs only on a staging server (NODE_ENV=production and APP_ENV=staging; it is NODE_ENV=${env.NODE_ENV ?? ""}, APP_ENV=${env.APP_ENV ?? ""}).`,
    );
  }
}

const MIN_PASSWORD = 16;

/** Reads the secrets from the environment, never from source, and refuses weak or malformed ones (without echoing them). */
export function readStagingSeedSecrets(env: Record<string, string | undefined>): StagingSeedSecrets {
  const password = env.STAGING_SEED_PASSWORD ?? "";
  const adminPassword = env.STAGING_SEED_ADMIN_PASSWORD ?? "";
  if (password.length < MIN_PASSWORD) throw new Error(`[staging-seed] Set STAGING_SEED_PASSWORD (at least ${MIN_PASSWORD} characters): the seeded investors' and agent's password.`);
  if (adminPassword.length < MIN_PASSWORD) throw new Error(`[staging-seed] Set STAGING_SEED_ADMIN_PASSWORD (at least ${MIN_PASSWORD} characters): the seeded admins' password.`);
  if (adminPassword === password) throw new Error("[staging-seed] STAGING_SEED_ADMIN_PASSWORD must differ from STAGING_SEED_PASSWORD: an investor's password must never open an admin account.");

  const rawTotp = (env.STAGING_SEED_TOTP_SECRET ?? "").replace(/\s+/g, "").toUpperCase();
  if (rawTotp && !/^[A-Z2-7]{16,}$/.test(rawTotp)) throw new Error("[staging-seed] STAGING_SEED_TOTP_SECRET must be a base32 secret of at least 16 characters (A-Z, 2-7), or unset.");

  const mailbox = normalizeEmail(env.STAGING_SEED_EMAIL ?? "");
  const match = /^([^@\s+]+)@([^@\s]+\.[^@\s]+)$/.exec(mailbox);
  if (!match) throw new Error("[staging-seed] Set STAGING_SEED_EMAIL to one real mailbox without a + (e.g. qa@example.com); every seeded account gets a plus-address of it.");
  return { password, adminPassword, totpSecret: rawTotp || null, mailbox: { local: match[1], domain: match[2] } };
}

export const seedAddress = (mailbox: StagingSeedSecrets["mailbox"], tag: string) => `${mailbox.local}+${tag}@${mailbox.domain}`;

// ---------- the data set ----------

export const STAGING_ADMINS = [
  { tag: "admin-maker", role: "admin", name: "Staging Admin (maker)" },
  { tag: "admin-checker", role: "admin", name: "Staging Admin (checker)" },
  { tag: "finance-admin", role: "finance_admin", name: "Staging Finance Admin" },
  { tag: "compliance-admin", role: "compliance_admin", name: "Staging Compliance Admin" },
] as const;

export const STAGING_AGENT = { tag: "agent", name: "Sara Stagingagent", firstName: "Sara", lastName: "Stagingagent" };

export const STAGING_INVESTORS = [
  { tag: "investor1", firstName: "Amelia", lastName: "Staging", n: 1, referred: false },
  { tag: "investor2", firstName: "Benjamin", lastName: "Staging", n: 2, referred: false },
  { tag: "investor3", firstName: "Charlotte", lastName: "Staging", n: 3, referred: true },
] as const;

const DEMO_NOTE = "Staging demo data. Nothing here is a real investment or offering.";

export const STAGING_CATEGORIES: { name: string; payoutCadence: PayoutFrequency }[] = [
  { name: "Gold trading", payoutCadence: "half_yearly" },
  { name: "E-commerce trading", payoutCadence: "quarterly" },
];

export const STAGING_PACKAGES = [
  { name: "Gold Trading Fund (staging demo)", tenureYears: 1, roiMin: "14", roiMax: "17", weights: { "Gold trading": "1.0000" } },
  { name: "E-commerce Growth Fund (staging demo)", tenureYears: 2, roiMin: "16", roiMax: "19", weights: { "E-commerce trading": "1.0000" } },
  { name: "Balanced Fund (staging demo)", tenureYears: 3, roiMin: "15", roiMax: "18", weights: { "Gold trading": "0.5000", "E-commerce trading": "0.5000" } },
] as const;

// A UK account in the shapes the real validators accept: the standard published example IBAN and a real-format BIC. Test data only.
const BANK = { bankName: "NatWest", country: "GB", accountNumber: "31926819", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" };
const ADDRESS = { street: "12 Example Street", city: "London", postcode: "EC1A 1BB", country: "GB" };
const ADDRESS_LINE = "12 Example Street, London, EC1A 1BB, United Kingdom";

// ---------- report ----------

export interface StagingSeedLine {
  what: string;
  outcome: "created" | "already_exists" | "published" | "skipped";
  note?: string;
}

/** Asks Airwallex whether it would accept an account (the sandbox, on staging). Injected so a test never reaches it. */
export type ValidateAccount = (shape: BankAccountShape) => Promise<AirwallexCheck>;

export interface StagingSeedOptions {
  secrets: StagingSeedSecrets;
  validate?: ValidateAccount;
  /** The agreement PDF (defaults to the repository's; the image carries a copy at the same relative place). */
  agreementPdfPath?: string;
  log?: (line: string) => void;
}

interface Actor {
  id: string;
  roles: string[];
}

function validationFields(check: AirwallexCheck, now: Date) {
  if (check.outcome === "validated") return { validationStatus: "validated" as const, validatedAt: now, validationMessage: null };
  if (check.outcome === "refused") return { validationStatus: "refused" as const, validatedAt: null, validationMessage: check.message };
  return { validationStatus: "not_validated" as const, validatedAt: null, validationMessage: null };
}

async function ensureAdmin(entry: (typeof STAGING_ADMINS)[number], secrets: StagingSeedSecrets): Promise<StagingSeedLine & { actor: Actor }> {
  const email = seedAddress(secrets.mailbox, entry.tag);
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, userRoles: { select: { roleKey: true } } } });
  if (existing) {
    const roles = existing.userRoles.map((r) => r.roleKey);
    return { what: `${entry.role} ${email}`, outcome: "already_exists", note: "left as it is", actor: { id: existing.id, roles } };
  }
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email,
      password: await hashPassword(secrets.adminPassword),
      status: "active",
      emailVerified: true,
      displayName: entry.name,
      // Enrolled up front when a shared secret is given; otherwise the admin enrols at first sign-in with an emailed code.
      ...(secrets.totpSecret ? { twoFactorEnabled: true, twoFactorSecret: secrets.totpSecret } : {}),
      createdAt: now,
      updatedAt: now,
    },
  });
  await assignRoles(user.id, [entry.role]);
  return {
    what: `${entry.role} ${email}`,
    outcome: "created",
    note: secrets.totpSecret ? "authenticator enrolled from STAGING_SEED_TOTP_SECRET" : "enrols an authenticator at first sign-in",
    actor: { id: user.id, roles: [entry.role] },
  };
}

async function ensureAgent(secrets: StagingSeedSecrets): Promise<StagingSeedLine & { agent: { id: string; code: string } }> {
  const email = seedAddress(secrets.mailbox, STAGING_AGENT.tag);
  const existing = await prisma.user.findUnique({ where: { email }, select: { agentProfile: { select: { id: true, agentCode: true } } } });
  if (existing && !existing.agentProfile) throw new Error(`[staging-seed] ${email} exists but is not an agent, so this seed will not use it.`);
  if (existing?.agentProfile) {
    return { what: `agent ${email}`, outcome: "already_exists", note: `${existing.agentProfile.agentCode}, left as it is`, agent: { id: existing.agentProfile.id, code: existing.agentProfile.agentCode } };
  }

  const { createAgentAccountInTx } = await import("../../src/agents/service");
  const { submitAgentBankChange, settleAgentBankValidations } = await import("../../src/agents/bank");
  const now = new Date();
  const licenceExpiresOn = new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
  const passwordHash = await hashPassword(secrets.password);
  const { agent, user } = await prisma.$transaction((tx) =>
    createAgentAccountInTx(
      tx,
      { email, name: STAGING_AGENT.name, passwordHash, passwordPending: false, emailVerified: true, licenceNumber: "STAGING-LIC-0001", licenceAuthority: "Staging Licensing Authority", licenceExpiresOn },
      now,
    ),
  );
  // The agent's own payout account, as the agent would save it (first details apply at once; validated in the background).
  await submitAgentBankChange(
    { agentId: agent.id, userId: user.id },
    { accountHolder: { firstName: STAGING_AGENT.firstName, lastName: STAGING_AGENT.lastName }, accountAddress: { ...ADDRESS }, bankDetails: { ...BANK } },
  );
  await settleAgentBankValidations();
  return { what: `agent ${email}`, outcome: "created", note: `${agent.agentCode}, licence to ${licenceExpiresOn}`, agent: { id: agent.id, code: agent.agentCode } };
}

function investorShape(spec: (typeof STAGING_INVESTORS)[number]): BankAccountShape {
  return {
    kind: "individual",
    legalName: `${spec.firstName} ${spec.lastName}`,
    firstName: spec.firstName,
    lastName: spec.lastName,
    address: { ...ADDRESS, state: null },
    bankDetails: { ...BANK, localClearingCode: null, additionalDetails: null },
  };
}

/** An investor with KYC approved (applicant screened clear for sanctions and PEP) and a complete payout account; referred by the agent when asked. */
async function ensureInvestor(spec: (typeof STAGING_INVESTORS)[number], secrets: StagingSeedSecrets, passwordHash: string, agentCode: string, validate: ValidateAccount, compliance: Actor) {
  const email = seedAddress(secrets.mailbox, spec.tag);
  const existing = await prisma.user.findUnique({ where: { email }, select: { investorProfile: { select: { id: true } } } });
  if (existing && !existing.investorProfile) throw new Error(`[staging-seed] ${email} exists but is not an investor, so this seed will not use it.`);
  if (existing) return { what: `investor ${email}`, outcome: "already_exists" as const, note: "left as it is" };

  const shape = investorShape(spec);
  const issues = evaluateBankAccount(shape);
  if (issues.length > 0) throw new Error(`[staging-seed] The seed's bank account no longer passes the bank-details rules: ${issues.map((i) => i.message).join(" ")}`);
  const check = await validate(shape); // outside the transaction; an unreachable sandbox is saved as not yet validated
  const { findLinkableAgentId, recordCodeLinkInTx } = await import("../../src/agents/referralLinks");
  const agentId = spec.referred ? await findLinkableAgentId(agentCode) : undefined;
  const fullName = `${spec.firstName} ${spec.lastName}`;
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email, password: passwordHash, status: "active", emailVerified: true, createdAt: now, updatedAt: now } });
    const investor = await tx.investorProfile.create({
      data: {
        userId: user.id,
        fullName,
        phone: `+44770090013${spec.n}`,
        country: "GB",
        nationality: "GB",
        address: ADDRESS_LINE,
        identityDocumentType: "passport",
        identityDocumentNumber: `STAGING000${spec.n}`,
        kycStatus: "approved",
        referredByAgentId: agentId ?? null,
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.userRole.create({ data: { userId: user.id, roleKey: "investor" } });
    if (agentId) await recordCodeLinkInTx(tx, { investorId: investor.id, agentId, now });
    const kyc = await tx.kycProfile.create({
      data: {
        investorId: investor.id,
        kycType: "individual",
        status: "approved",
        currentStep: "review",
        fullLegalName: fullName,
        dateOfBirth: new Date(Date.UTC(1980 + spec.n * 3, spec.n, 10 + spec.n)),
        nationality: "GB",
        countryOfResidence: "GB",
        countryOfCitizenship: "GB",
        expectedInvestmentAmount: "50000",
        declarationAccepted: true,
        declarationAcceptedAt: now,
        submittedAt: now,
        approvedAt: now,
        lastReviewedAt: now,
        updatedAt: now,
      },
    });
    await tx.kycIndividualDetails.create({ data: { kycProfileId: kyc.id, residentialAddress: ADDRESS_LINE } });
    for (const screeningType of ["sanctions", "pep"] as const) {
      await tx.screeningResult.create({
        data: { kycProfileId: kyc.id, subjectType: "applicant", subjectId: null, screeningType, provider: "staging seed", result: "clear", reviewedBy: compliance.id, reviewedAt: now, createdAt: now },
      });
    }
    await tx.investingAccount.create({
      data: {
        investorId: investor.id,
        type: "individual",
        legalName: fullName,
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
  });
  const bank = check.outcome === "validated" ? "bank validated" : check.outcome === "refused" ? "bank REFUSED by Airwallex" : "bank not validated (Airwallex could not be asked)";
  return { what: `investor ${email}`, outcome: "created" as const, note: `KYC approved, ${bank}${agentId ? ", referred by the agent" : ""}` };
}

async function ensureCategories(): Promise<Map<string, string>> {
  const { createCategory } = await import("../../src/categories/service");
  const spv = await prisma.spv.findFirst({ where: { active: true }, orderBy: { name: "asc" } });
  if (!spv) throw new Error("[staging-seed] There is no SPV to put the packages under. Seed the reference data first (the image's seed-reference command).");
  const ids = new Map<string, string>();
  for (const c of STAGING_CATEGORIES) {
    const found = await prisma.category.findFirst({ where: { name: { equals: c.name, mode: "insensitive" }, spvId: spv.id }, select: { id: true } });
    ids.set(c.name, found?.id ?? (await createCategory({ spvId: spv.id, name: c.name, payoutCadence: c.payoutCadence })).category.id);
  }
  return ids;
}

async function ensurePackage(spec: (typeof STAGING_PACKAGES)[number], categories: Map<string, string>, admin: Actor): Promise<StagingSeedLine> {
  const existing = await prisma.package.findFirst({ where: { name: spec.name }, select: { status: true } });
  if (existing) return { what: `package "${spec.name}"`, outcome: "already_exists", note: `${existing.status}, left as it is` };

  const packages = await import("../../src/packages/service");
  const { createPackageSchema, setAllocationsSchema, upsertContentSchema } = await import("../../src/packages/schema");
  const actor = { id: admin.id, ip: null, userAgent: "staging seed" };
  const { package: created } = await packages.createPackage(
    createPackageSchema.parse({
      name: spec.name,
      subtitle: DEMO_NOTE,
      isDynamic: false,
      tenureYears: spec.tenureYears,
      minInvestment: "50000.00",
      roiMin: spec.roiMin,
      roiMax: spec.roiMax,
      defaultInvestorSharePct: "70",
      disclaimerText: `<p>${DEMO_NOTE}</p>`,
      bankDetails: {
        bankName: "TEST Bank (staging)",
        accountName: "TEST Staging",
        accountNumber: "TEST-STAGING-0001",
        iban: "GB29NWBK60161331926819",
        swiftBic: "NWBKGB2L",
        bankAddress: "1 Test Street, London",
        city: "London",
        country: "GB",
        currency: "USD",
      },
    }),
    actor,
  );
  const allocations = Object.entries(spec.weights).map(([name, weight]) => ({ categoryId: categories.get(name) as string, weight }));
  await packages.setAllocations(created.id, setAllocationsSchema.parse({ allocations }), actor);
  await packages.upsertContent(
    created.id,
    upsertContentSchema.parse({ sections: [{ blockType: "richtext", content: `<h2>About this package</h2><p>${DEMO_NOTE} It exists so the portals and the mobile app have a package to show.</p>` }] }),
    actor,
  );
  await packages.publishPackage(created.id, {}, actor);
  return { what: `package "${spec.name}"`, outcome: "published" };
}

/** The agreement investors sign: drafted by the maker, raised by the maker, approved by the checker (esign_template:publish). */
async function ensureAgreement(maker: Actor, checker: Actor, pdfPath: string): Promise<StagingSeedLine> {
  const what = `agreement template ${PRIMARY_AGREEMENT_TEMPLATE_NAME}`;
  const live = await prisma.esignTemplate.findFirst({ where: { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, status: "active" }, select: { version: true } });
  if (live) return { what, outcome: "already_exists", note: `version ${live.version} is live, left as it is` };
  const draft = await prisma.esignTemplate.findFirst({ where: { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, status: "draft" }, select: { version: true } });
  if (draft) return { what, outcome: "skipped", note: `a draft (version ${draft.version}) exists: publish or discard it in admin-web` };

  const { raiseTemplatePublish } = await import("../../src/esign/templatePublish");
  const { decideApprovalRequest } = await import("../../src/approvals/service");
  const template = await draftAgreementTemplate(maker.id, pdfPath, "staging-seed");
  const { approvalRequest } = await raiseTemplatePublish(maker, template.id, { actorId: maker.id, ip: null, userAgent: "staging seed" });
  await decideApprovalRequest(checker.id, checker.roles, approvalRequest.id, "approved", { remarks: "Staging demo agreement." });
  return { what, outcome: "published", note: `version ${template.version}, ${AGREEMENT_FIELDS.length} fields, raised and approved by the two seeded admins` };
}

export async function seedStaging(options: StagingSeedOptions): Promise<StagingSeedLine[]> {
  const { secrets } = options;
  const validate = options.validate ?? checkWithAirwallex;
  const log = options.log ?? (() => undefined);
  const lines: StagingSeedLine[] = [];
  const note = (line: StagingSeedLine) => {
    lines.push(line);
    log(`${line.outcome.padEnd(15)} ${line.what}${line.note ? `  - ${line.note}` : ""}`);
  };

  const admins: Actor[] = [];
  for (const entry of STAGING_ADMINS) {
    const { actor, ...line } = await ensureAdmin(entry, secrets);
    admins.push(actor);
    note(line);
  }
  const [maker, checker, , compliance] = admins;
  for (const [actor, role] of [[maker, "admin"], [checker, "admin"], [compliance, "compliance_admin"]] as const) {
    if (!actor.roles.includes(role)) throw new Error(`[staging-seed] A seeded admin no longer holds the ${role} role this seed needs it to act as.`);
  }

  const { agent, ...agentLine } = await ensureAgent(secrets);
  note(agentLine);

  const passwordHash = await hashPassword(secrets.password);
  for (const spec of STAGING_INVESTORS) note(await ensureInvestor(spec, secrets, passwordHash, agent.code, validate, compliance));

  const categories = await ensureCategories();
  for (const spec of STAGING_PACKAGES) note(await ensurePackage(spec, categories, maker));

  note(await ensureAgreement(maker, checker, options.agreementPdfPath ?? AGREEMENT_PDF_PATH));
  return lines;
}
