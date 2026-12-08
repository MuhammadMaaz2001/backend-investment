import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { isLatinName } from "../lib/latinName";

/**
 * Names stored before the Latin-script rule (lib/latinName.ts) are never changed: they are listed for compliance instead, on the case page
 * (`nameScriptIssues`), as a flag on each queue row and as a count in the KYC/KYB compliance report. Which name, never its value.
 */
export interface NameScriptIssue {
  /** A stable key for the field. */
  field: string;
  /** What it is, in words, for the admin. */
  label: string;
  /** For a director, UBO or beneficial owner: which one. */
  subjectId: string | null;
}

const CASE_NAMES_INCLUDE = {
  investor: { select: { id: true, fullName: true, nextOfKinName: true } },
  individualDetails: { select: { fatherOrHusbandName: true } },
  companyKyc: { select: { companyName: true, directors: { select: { id: true, fullName: true } }, uboRecords: { select: { id: true, fullName: true } } } },
  beneficialOwners: { select: { id: true, fullName: true } },
} satisfies Prisma.KycProfileInclude;

type CaseNames = Prisma.KycProfileGetPayload<{ include: typeof CASE_NAMES_INCLUDE }>;

function issuesOf(c: CaseNames, holder: { firstName: string | null; lastName: string | null } | null): NameScriptIssue[] {
  const out: NameScriptIssue[] = [];
  const check = (value: string | null | undefined, field: string, label: string, subjectId: string | null = null) => {
    if (!isLatinName(value)) out.push({ field, label, subjectId });
  };
  check(c.investor.fullName, "investor.fullName", "Name on the account");
  check(c.fullLegalName, "kyc.fullLegalName", "Full legal name");
  check(c.individualDetails?.fatherOrHusbandName, "kyc.fatherOrHusbandName", "Father's or husband's name");
  check(c.companyKyc?.companyName, "company.companyName", "Company name");
  for (const d of c.companyKyc?.directors ?? []) check(d.fullName, "director.fullName", "Director's name", d.id);
  for (const u of c.companyKyc?.uboRecords ?? []) check(u.fullName, "ubo.fullName", "Ultimate beneficial owner's name", u.id);
  for (const b of c.beneficialOwners) check(b.fullName, "beneficialOwner.fullName", "Beneficial owner's name", b.id);
  check(c.investor.nextOfKinName, "investor.nextOfKinName", "Next of kin's name");
  check(holder?.firstName, "bankAccount.firstName", "Payout account holder's first name");
  check(holder?.lastName, "bankAccount.lastName", "Payout account holder's last name");
  return out;
}

/** The names on each of these cases that are not in Latin script, by case id (a case with none maps to an empty list). */
export async function nameScriptIssuesFor(kycIds: string[], db: Prisma.TransactionClient | typeof prisma = prisma): Promise<Map<string, NameScriptIssue[]>> {
  if (kycIds.length === 0) return new Map();
  const cases = await db.kycProfile.findMany({ where: { id: { in: kycIds } }, include: CASE_NAMES_INCLUDE });
  const accounts = await db.investingAccount.findMany({
    where: { investorId: { in: cases.map((c) => c.investorId) } },
    orderBy: { createdAt: "desc" },
    select: { investorId: true, firstName: true, lastName: true },
  });
  // The newest account per investor is the one in use (as buildAgreementPartySnapshot reads it).
  const holderOf = new Map<string, { firstName: string | null; lastName: string | null }>();
  for (const a of accounts) if (!holderOf.has(a.investorId)) holderOf.set(a.investorId, a);
  return new Map(cases.map((c) => [c.id, issuesOf(c, holderOf.get(c.investorId) ?? null)]));
}
