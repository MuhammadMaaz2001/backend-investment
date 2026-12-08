import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { allowBankHistoryDelete, allowKycHistoryDelete } from "../../src/deletion/historyAllowance";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { createValidatedAccount } from "../factories/bank";
import { postLedgerTransaction, uniqueIdempotencyKey } from "../helpers/ledger";

// PERMANENT GUARD of the append-only triggers' one exception (migration 20261022101700_permanent_delete): a DELETE of KYC history goes through
// only for the case this transaction named, while that case has no decision, was never approved and never matched; a DELETE of bank-details
// history only for the investor named, while they have no ledger account. Every UPDATE is refused, always, and the setting ends with its transaction.

type HistoryTable = "kycRescreenFlag" | "riskLevelOverride" | "screeningResultChange";

/** A case with one row in each of the three KYC history tables that hold undecided cases' history (a review is itself a decision). */
async function caseWithHistory(options: { status?: "draft" | "submitted" | "under_review" | "approved"; approvedAt?: Date } = {}) {
  const { investorProfile } = await createUser();
  const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
  const kyc = await ensureKycProfile(investorProfile.id, { status: options.status ?? "under_review", ...(options.approvedAt ? { approvedAt: options.approvedAt } : {}) });
  const sr = await createScreeningResult(kyc.id, { screeningType: "pep", result: "clear" });
  const now = new Date();
  await prisma.screeningResultChange.create({ data: { screeningResultId: sr.id, previousResult: "clear", newResult: "clear", reason: "re-checked", changedBy: admin.id, changedAt: now } });
  await prisma.riskLevelOverride.create({ data: { kycProfileId: kyc.id, suggestedLevel: "low", newLevel: "medium", overriddenBy: admin.id, createdAt: now } });
  await prisma.kycRescreenFlag.create({ data: { kycProfileId: kyc.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["fullName"], raisedBy: admin.id, createdAt: now } });
  return { kyc, sr, admin, investorProfile };
}

/** Deletes one history table's rows for the case, in a transaction that named `allowFor` (or nothing). */
function deleteHistory(table: HistoryTable, kycId: string, allowFor: string | null) {
  return prisma.$transaction(async (tx) => {
    if (allowFor) await allowKycHistoryDelete(tx, allowFor);
    if (table === "screeningResultChange") return tx.screeningResultChange.deleteMany({ where: { screeningResult: { kycProfileId: kycId } } });
    if (table === "riskLevelOverride") return tx.riskLevelOverride.deleteMany({ where: { kycProfileId: kycId } });
    return tx.kycRescreenFlag.deleteMany({ where: { kycProfileId: kycId } });
  });
}

const TABLES: HistoryTable[] = ["kycRescreenFlag", "riskLevelOverride", "screeningResultChange"];
const REFUSED = /append-only/;

describe("KYC history: the delete allowance", () => {
  it("lets a delete through for the named case with no decision, approval or match", async () => {
    const { kyc } = await caseWithHistory();
    for (const table of TABLES) expect((await deleteHistory(table, kyc.id, kyc.id)).count).toBe(1);
  });

  it("refuses a delete with no setting", async () => {
    const { kyc } = await caseWithHistory();
    for (const table of TABLES) await expect(deleteHistory(table, kyc.id, null)).rejects.toThrow(REFUSED);
  });

  it("refuses a delete of another case's rows than the one named", async () => {
    const { kyc } = await caseWithHistory();
    const { kyc: other } = await caseWithHistory();
    for (const table of TABLES) await expect(deleteHistory(table, kyc.id, other.id)).rejects.toThrow(REFUSED);
    expect(await prisma.kycRescreenFlag.count({ where: { kycProfileId: kyc.id } })).toBe(1);
  });

  it("refuses a case that received any decision, and never lets a review itself be deleted", async () => {
    const { kyc, admin } = await caseWithHistory();
    await prisma.kycReview.create({ data: { kycProfileId: kyc.id, reviewer: admin.id, decision: "request_more_info", notes: "More please", createdAt: new Date() } });
    for (const table of TABLES) await expect(deleteHistory(table, kyc.id, kyc.id)).rejects.toThrow(REFUSED);
    await expect(
      prisma.$transaction(async (tx) => {
        await allowKycHistoryDelete(tx, kyc.id);
        return tx.kycReview.deleteMany({ where: { kycProfileId: kyc.id } });
      }),
    ).rejects.toThrow(REFUSED);
  });

  it("refuses an approved case (by status, or once approved)", async () => {
    const { kyc } = await caseWithHistory({ status: "approved" });
    for (const table of TABLES) await expect(deleteHistory(table, kyc.id, kyc.id)).rejects.toThrow(REFUSED);
    const { kyc: once } = await caseWithHistory({ status: "under_review", approvedAt: new Date() });
    await expect(deleteHistory("riskLevelOverride", once.id, once.id)).rejects.toThrow(REFUSED);
  });

  it("refuses a case with a possible or confirmed match, now or in a screening's history", async () => {
    const { kyc } = await caseWithHistory();
    await createScreeningResult(kyc.id, { screeningType: "sanctions", result: "potential_match" });
    for (const table of TABLES) await expect(deleteHistory(table, kyc.id, kyc.id)).rejects.toThrow(REFUSED);

    const { kyc: cleared, sr, admin } = await caseWithHistory();
    await prisma.screeningResultChange.create({ data: { screeningResultId: sr.id, previousResult: "confirmed_match", newResult: "clear", reason: "false positive", changedBy: admin.id, changedAt: new Date() } });
    await expect(deleteHistory("kycRescreenFlag", cleared.id, cleared.id)).rejects.toThrow(REFUSED);
  });

  it("refuses every UPDATE, with or without the setting", async () => {
    const { kyc, admin } = await caseWithHistory();
    await expect(prisma.riskLevelOverride.updateMany({ where: { kycProfileId: kyc.id }, data: { reason: "x" } })).rejects.toThrow(REFUSED);
    await expect(
      prisma.$transaction(async (tx) => {
        await allowKycHistoryDelete(tx, kyc.id);
        return tx.kycRescreenFlag.updateMany({ where: { kycProfileId: kyc.id }, data: { fields: ["nationality"] } });
      }),
    ).rejects.toThrow(REFUSED);
    await expect(
      prisma.$transaction(async (tx) => {
        await allowKycHistoryDelete(tx, kyc.id);
        return tx.screeningResultChange.updateMany({ where: { screeningResult: { kycProfileId: kyc.id } }, data: { reason: "x" } });
      }),
    ).rejects.toThrow(REFUSED);
    await prisma.kycReview.create({ data: { kycProfileId: kyc.id, reviewer: admin.id, decision: "reject", notes: "No", createdAt: new Date() } });
    await expect(prisma.kycReview.updateMany({ where: { kycProfileId: kyc.id }, data: { notes: "Yes" } })).rejects.toThrow(REFUSED);
  });

  it("ends with its transaction: the next transaction (on the same pooled connection) is refused", async () => {
    const { kyc } = await caseWithHistory();
    await prisma.$transaction(async (tx) => {
      await allowKycHistoryDelete(tx, kyc.id);
    });
    const setting = await prisma.$queryRaw<{ value: string | null }[]>`SELECT current_setting('bricketx.deleting_kyc_case', true) AS value`;
    expect(setting[0].value ?? "").toBe("");
    await expect(deleteHistory("kycRescreenFlag", kyc.id, null)).rejects.toThrow(REFUSED);

    // A rolled-back transaction does not leave it behind either.
    await expect(
      prisma.$transaction(async (tx) => {
        await allowKycHistoryDelete(tx, kyc.id);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await expect(deleteHistory("riskLevelOverride", kyc.id, null)).rejects.toThrow(REFUSED);
  });
});

describe("Bank-details history: the delete allowance", () => {
  async function investorWithHistory() {
    const { investorProfile } = await createUser({ fullName: "Amara Okafor" });
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    await prisma.investingAccountChange.create({
      data: { investingAccountId: account.id, investorId: investorProfile.id, kind: "first_entry", changedFields: ["iban"], newMasked: { iban: "••••5432" }, confirmedBy: investorProfile.userId, createdAt: new Date() },
    });
    return investorProfile;
  }

  const deleteChanges = (investorId: string, allowFor: string | null) =>
    prisma.$transaction(async (tx) => {
      if (allowFor) await allowBankHistoryDelete(tx, allowFor);
      return tx.investingAccountChange.deleteMany({ where: { investorId } });
    });

  it("lets a delete through for the named investor with no ledger account", async () => {
    const investor = await investorWithHistory();
    expect((await deleteChanges(investor.id, investor.id)).count).toBe(1);
  });

  it("refuses a delete with no setting, or for another investor than the one named", async () => {
    const investor = await investorWithHistory();
    const other = await investorWithHistory();
    await expect(deleteChanges(investor.id, null)).rejects.toThrow(/append-only/);
    await expect(deleteChanges(investor.id, other.id)).rejects.toThrow(/append-only/);
  });

  it("refuses an investor with a ledger account", async () => {
    const investor = await investorWithHistory();
    await postLedgerTransaction({
      idempotencyKey: uniqueIdempotencyKey("deletion-guard"),
      type: "deposit_received",
      sourceType: "investment",
      sourceId: investor.id,
      postings: [
        { ownerType: "investor", ownerId: investor.id, accountType: "pending_deposit", direction: "debit", amount: "100.00" },
        { ownerType: "investor", ownerId: investor.id, accountType: "principal", direction: "credit", amount: "100.00" },
      ],
    });
    await expect(deleteChanges(investor.id, investor.id)).rejects.toThrow(/append-only/);
  });

  it("refuses every UPDATE, and the setting ends with its transaction", async () => {
    const investor = await investorWithHistory();
    await expect(
      prisma.$transaction(async (tx) => {
        await allowBankHistoryDelete(tx, investor.id);
        return tx.investingAccountChange.updateMany({ where: { investorId: investor.id }, data: { ip: "203.0.113.9" } });
      }),
    ).rejects.toThrow(/append-only/);
    await prisma.$transaction(async (tx) => {
      await allowBankHistoryDelete(tx, investor.id);
    });
    await expect(deleteChanges(investor.id, null)).rejects.toThrow(/append-only/);
  });
});
