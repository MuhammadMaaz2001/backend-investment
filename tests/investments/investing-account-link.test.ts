import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { backfillInvestingAccountLinks } from "../../src/investments/investingAccountLink";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createSignableTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";
import { GB_BANK_DETAILS, createValidatedAccount, ensureValidatedAccount } from "../factories/bank";

// investments.investing_account_id: the live link to the account payouts and refunds go to. Written at
// commit when the investor already has an account, and always in the update that freezes the
// agreement's copy of their bank details at signing — both by the "newest account" rule.

const investorHeaders = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

async function commit(userId: string) {
  const pkg = await createPublishedPackageWithAllocations();
  const res = await request(app)
    .post("/investments")
    .set(investorHeaders(userId))
    .send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
  expect(res.status).toBe(201);
  return res.body.investment as { id: string };
}

async function saveBank(userId: string, bankName = "Test Bank") {
  const res = await request(app)
    .patch("/investors/me/agreement-profile")
    .set(investorHeaders(userId))
    .send({
      identityDocumentType: "passport",
      identityDocumentNumber: "P1234567",
    });
  expect(res.status).toBe(200);
  await ensureValidatedAccount(userId, { bankDetails: { ...GB_BANK_DETAILS, bankName } });
}

async function sign(userId: string, investmentId: string) {
  const { fields } = await createSignableTemplate();
  const started = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(investorHeaders(userId));
  expect(started.status).toBe(200);
  const res = await request(app)
    .post(`/esign/envelopes/${started.body.envelope.id}/sign`)
    .set(investorHeaders(userId))
    .send({
      witnessPresent: false,
      values: [
        { fieldId: fields.confirm.id, value: "true" },
        { fieldId: fields.choice.id, value: "email" },
        { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Jane Doe" } },
      ],
    });
  expect(res.status).toBe(200);
}

const linkOf = async (investmentId: string) => (await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } })).investingAccountId;

describe("investingAccountId at commit and at signing", () => {
  it("commit links the investor's account when they already have one", async () => {
    const { user } = await createApprovedInvestor();
    await saveBank(user.id);
    const account = await prisma.investingAccount.findFirstOrThrow({});
    const investment = await commit(user.id);
    expect(await linkOf(investment.id)).toBe(account.id);
  });

  it("commit leaves it empty when the investor has no account yet, and signing sets it", async () => {
    const { user } = await createApprovedInvestor();
    const investment = await commit(user.id);
    expect(await linkOf(investment.id)).toBeNull();

    await saveBank(user.id);
    await sign(user.id, investment.id);
    const account = await prisma.investingAccount.findFirstOrThrow({});
    expect(await linkOf(investment.id)).toBe(account.id);
  });

  it("both use the newest account, and the link names the same account the agreement's snapshot froze", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    await saveBank(user.id, "Older Bank");
    await prisma.investingAccount.updateMany({ data: { createdAt: new Date("2026-01-01T00:00:00Z"), legalName: "Older Holder" } });
    const newer = await createValidatedAccount(investorProfile.id, "Newer Holder", { bankDetails: { ...GB_BANK_DETAILS, bankName: "Newer Bank" } });

    const investment = await commit(user.id);
    expect(await linkOf(investment.id)).toBe(newer.id);

    // Cleared, so the next assertion can only pass through signing's own write.
    await prisma.investment.update({ where: { id: investment.id }, data: { investingAccountId: null } });
    await sign(user.id, investment.id);
    expect(await linkOf(investment.id)).toBe(newer.id);
    const snapshot = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).agreementPartySnapshot as { bankDetails: { legalName: string } };
    expect(snapshot.bankDetails.legalName).toBe("Newer Holder");
  });
});

describe("investingAccountId backfill", () => {
  async function investmentFor(investorId: string, snapshotBank?: { legalName: string; details: Record<string, unknown> } | null) {
    const pkg = await createPublishedPackageWithAllocations();
    const { createTestInvestment } = await import("../factories/investments");
    const investment = await createTestInvestment({ investorId, packageId: pkg.package.id, status: "pending_funding" });
    await prisma.investment.update({
      where: { id: investment.id },
      data: { investingAccountId: null, ...(snapshotBank !== undefined ? { agreementPartySnapshot: { bankDetails: snapshotBank } as never } : {}) },
    });
    return investment;
  }

  const bank = { bankName: "NatWest", country: "GB", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" };

  it("links an investor's only account and nothing else, reporting what it will not guess", async () => {
    const single = await createApprovedInvestor();
    const singleAccount = await prisma.investingAccount.create({ data: { investorId: single.investorProfile.id, type: "individual", legalName: "Single Holder", bankDetails: bank } });
    const linkable = await investmentFor(single.investorProfile.id);

    const several = await createApprovedInvestor();
    await prisma.investingAccount.create({ data: { investorId: several.investorProfile.id, type: "individual", legalName: "A", bankDetails: bank } });
    await prisma.investingAccount.create({ data: { investorId: several.investorProfile.id, type: "company", legalName: "B", bankDetails: bank } });
    const ambiguous = await investmentFor(several.investorProfile.id);

    const none = await createApprovedInvestor();
    const accountless = await investmentFor(none.investorProfile.id);

    const report = await backfillInvestingAccountLinks();
    expect(report.linked).toBe(1);
    expect(await linkOf(linkable.id)).toBe(singleAccount.id);
    expect(await linkOf(ambiguous.id)).toBeNull();
    expect(await linkOf(accountless.id)).toBeNull();
    expect(report.unresolved.map((u) => [u.internalRef, u.reason]).sort()).toEqual(
      [
        [ambiguous.internalRef, "several_accounts"],
        [accountless.internalRef, "no_account"],
      ].sort(),
    );
  });

  it("is idempotent, and never touches an investment that is already linked", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const account = await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Holder", bankDetails: bank } });
    const other = await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Other Holder", bankDetails: bank } });
    const unlinked = await investmentFor(investorProfile.id);
    const linked = await investmentFor(investorProfile.id);
    await prisma.investment.update({ where: { id: linked.id }, data: { investingAccountId: other.id } });

    const first = await backfillInvestingAccountLinks();
    // Two accounts: the unlinked one is ambiguous and stays that way; the linked one is left exactly alone.
    expect(first.linked).toBe(0);
    expect(first.alreadyLinked).toBe(1);
    expect(await linkOf(linked.id)).toBe(other.id);

    expect(account.id).toBeTruthy();
    expect(await linkOf(unlinked.id)).toBeNull();
    const second = await backfillInvestingAccountLinks();
    expect(second.linked).toBe(0);
    expect(second.unresolved).toHaveLength(first.unresolved.length);
  });

  it("a second run after a real link changes nothing", async () => {
    const { investorProfile } = await createApprovedInvestor();
    await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Holder", bankDetails: bank } });
    const investment = await investmentFor(investorProfile.id);
    expect((await backfillInvestingAccountLinks()).linked).toBe(1);
    const linked = await linkOf(investment.id);
    const again = await backfillInvestingAccountLinks();
    expect(again).toMatchObject({ linked: 0, alreadyLinked: 1, unresolved: [], review: [] });
    expect(await linkOf(investment.id)).toBe(linked);
  });

  it("flags linked investments whose account no longer matches the agreement, and corrects nothing", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const account = await prisma.investingAccount.create({ data: { investorId: investorProfile.id, type: "individual", legalName: "Renamed Holder", bankDetails: bank } });
    const nameChanged = await investmentFor(investorProfile.id, { legalName: "Original Holder", details: bank });
    const detailsChanged = await investmentFor(investorProfile.id, { legalName: "Renamed Holder", details: { ...bank, bankName: "Another Bank" } });
    const same = await investmentFor(investorProfile.id, { legalName: "renamed  holder", details: { ...bank, currency: "EWE" } });

    const empty = await createApprovedInvestor();
    const emptyAccount = await prisma.investingAccount.create({ data: { investorId: empty.investorProfile.id, type: "individual", legalName: "Empty Holder", bankDetails: {} } });
    const emptyInvestment = await investmentFor(empty.investorProfile.id, { legalName: "Empty Holder", details: {} });

    const report = await backfillInvestingAccountLinks();
    const notes = new Map(report.review.map((r) => [r.internalRef, r.notes.join(" ")]));
    expect(notes.get(nameChanged.internalRef)).toMatch(/holder's name differs/);
    expect(notes.get(detailsChanged.internalRef)).toMatch(/bank details differ/);
    expect(notes.has(same.internalRef)).toBe(false);
    expect(notes.get(emptyInvestment.internalRef)).toMatch(/no bank details at all/);

    // Nothing was corrected: the accounts are exactly as they were.
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } })).legalName).toBe("Renamed Holder");
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: emptyAccount.id } })).bankDetails).toEqual({});
    expect(JSON.stringify(report)).not.toContain("GB29NWBK");
  });
});
