import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { createApprovedInvestor } from "../factories/users";
import { approveRequest, categoryBalance, categoryLeg, correctionBody, previewCorrection, raiseCorrection, scenario, shareLeg, uploadedDocument } from "../factories/ledgerCorrections";
import { headObject } from "../../src/lib/s3";

// The checks that stand behind the account allowlist, proven on their own. Here the application's allowlist is WIDENED for the test (to a few accounts
// that are not terms of the AUM identity, and an investor's withdrawable balance), so each of the other guards - the reconciliation difference, the
// overdraw check, the database CHECK, and the check after posting - is reached by a request that the allowlist would otherwise have stopped first.

const flags = vi.hoisted(() => ({ skewAfterPosting: false }));

vi.mock("../../src/ledger/corrections/accounts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/ledger/corrections/accounts")>();
  const widened = new Set(["platform:manual_adjustment", "platform:suspense", "platform:bricketx_bank_fee_expense", "platform:profit_paid", "investor:withdrawable"]);
  return { ...real, isCorrectableAccount: (a: { ownerType: string; accountType: string }) => real.isCorrectableAccount(a as never) || widened.has(`${a.ownerType}:${a.accountType}`) };
});

vi.mock("../../src/dashboard/aum", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/dashboard/aum")>();
  return { ...real, readAumDifference: async (db: never) => (await real.readAumDifference(db)).plus(flags.skewAfterPosting ? 1 : 0) };
});

const platform = (accountType: string) => ({ ownerType: "platform", accountType });

describe("a correction that would change the AUM reconciliation difference", () => {
  it("is refused at the dry run and at the raise, whichever side the unreconciled account is on; nothing is recorded and the file survives", async () => {
    const s = await scenario();
    const doc = await uploadedDocument(s.maker);
    // Each pair moves an account that is not a term of the identity against one that is, so the two sides stop agreeing.
    const pairs = [
      { debit: platform("manual_adjustment"), credit: categoryLeg(s.from.id) },
      { debit: platform("suspense"), credit: categoryLeg(s.from.id) },
      { debit: platform("bricketx_bank_fee_expense"), credit: shareLeg },
      { debit: platform("profit_paid"), credit: shareLeg },
    ];
    for (const pair of pairs) {
      const dry = await previewCorrection(s.maker, { ...pair, amount: "10.00" });
      const real = await raiseCorrection(s.maker, correctionBody({ ...pair, amount: "10.00", document: doc }));
      expect({ pair, dry: [dry.status, dry.body.error?.code], real: [real.status, real.body.error?.code] }).toEqual({ pair, dry: [422, "LEDGER_CORRECTION_CHANGES_AUM"], real: [422, "LEDGER_CORRECTION_CHANGES_AUM"] });
      expect(real.body.error.message).toMatch(/reconciliation difference from 0\.00 to -?10\.00/);
    }
    expect(await prisma.ledgerCorrection.count()).toBe(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await headObject(doc.objectKey)).not.toBeNull();
  });

  it("an unreconciled ledger does not block a correction that leaves the difference where it was", async () => {
    const s = await scenario();
    // Break the identity first, by a posting outside the corrections feature.
    const { postLedgerTransaction } = await import("../helpers/ledger");
    await postLedgerTransaction({
      idempotencyKey: `test:break:${randomUUID()}`,
      type: "test_break",
      sourceType: "manual",
      sourceId: randomUUID(),
      postings: [
        { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "debit", amount: "75.00" },
        { ownerType: "category", ownerId: s.from.id, accountType: "category_allocation", direction: "credit", amount: "75.00" },
      ],
    });
    const dry = await previewCorrection(s.maker, { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), amount: "10.00" });
    expect(dry.status).toBe(200);
    expect(dry.body.aum).toEqual({ differenceNow: "-75.00", differenceAfter: "-75.00", effect: "0.00" });
    expect((await raiseCorrection(s.maker, await s.body({ amount: "10.00" }))).status).toBe(201);
  });
});

describe("the other checks, reached without the allowlist in front of them", () => {
  it("an overdraw of an account the allowlist let through is still refused", async () => {
    const s = await scenario();
    const investor = await createApprovedInvestor();
    // An investor's withdrawable balance is credit-normal and empty: debiting it overdraws it (and CR category keeps the identity).
    const res = await previewCorrection(s.maker, { debit: { ownerType: "investor", ownerId: investor.investorProfile.id, accountType: "withdrawable" }, credit: categoryLeg(s.from.id), amount: "10.00" });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("LEDGER_CORRECTION_OVERDRAWS");
  });

  it("the database CHECK refuses a pair the application let through: nothing is recorded, nothing posted, and the file survives", async () => {
    const s = await scenario();
    const investor = await createApprovedInvestor();
    const doc = await uploadedDocument(s.maker);
    const investorAccountsBefore = await prisma.ledgerAccount.count({ where: { ownerType: "investor" } });
    // DR a category / CR an investor's withdrawable keeps the identity and overdraws nothing, so only the database stands in the way.
    const res = await raiseCorrection(s.maker, correctionBody({ debit: categoryLeg(s.to.id), credit: { ownerType: "investor", ownerId: investor.investorProfile.id, accountType: "withdrawable" }, amount: "10.00", document: doc }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.ledgerCorrection.count()).toBe(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await prisma.ledgerTransaction.count({ where: { type: "ledger_correction" } })).toBe(0);
    expect(await prisma.ledgerAccount.count({ where: { ownerType: "investor" } })).toBe(investorAccountsBefore);
    expect(await headObject(doc.objectKey)).not.toBeNull();
  });
});

describe("the check after posting", () => {
  it("if the reconciliation difference is not where it was once the entries are posted, the approval rolls back whole", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect(raised.status).toBe(201);
    flags.skewAfterPosting = true;
    try {
      const refused = await approveRequest(s.checker, raised.body.approvalRequest.id);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toMatch(/reconciliation difference/);
    } finally {
      flags.skewAfterPosting = false;
    }
    expect(await prisma.ledgerTransaction.count({ where: { type: "ledger_correction" } })).toBe(0);
    expect(await categoryBalance(s.from.id)).toBe("1000");
    expect((await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: raised.body.correction.id } })).status).toBe("pending_approval");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } })).status).toBe("pending");
    // And it can be approved once the books agree.
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(await categoryBalance(s.from.id)).toBe("750");
  });
});
