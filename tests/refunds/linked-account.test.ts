import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseRefund, INVESTOR_BANK } from "../factories/refunds";

// An investor's refund goes to the investing account their INVESTMENT is linked to (the same one its
// payouts will follow) — never "whichever account is newest". It is a live link: the refund reads that
// account's details as they are when it is raised.

const NEWER_BANK = { bankName: "Some Other Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" };

async function fundedWithTwoAccounts() {
  const funded = await createFundedInvestment();
  const linked = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: funded.investorProfile.id } });
  expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).investingAccountId).toBe(linked.id);
  const newer = await prisma.investingAccount.create({
    data: { investorId: funded.investorProfile.id, type: "individual", legalName: "Newer Holder", bankDetails: NEWER_BANK },
  });
  return { ...funded, linked, newer, finance: await createAdminWith(["finance_admin"]) };
}

describe("refund destination follows the investment's linked account", () => {
  it("uses the linked account, not the investor's newest one", async () => {
    const { investment, finance, linked, newer } = await fundedWithTwoAccounts();
    expect(newer.createdAt.getTime()).toBeGreaterThan(linked.createdAt.getTime());

    const res = await raiseRefund(finance, investmentRefundBody(investment.id));
    expect(res.status).toBe(201);
    expect(res.body.refund.destination.bankName).toBe(INVESTOR_BANK.bankName);
    expect(res.body.refund.destination.accountHolderName).toBe(linked.legalName);
    expect(res.body.refund.destination.swiftBic).toBe(INVESTOR_BANK.swiftBic);

    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: investment.id }).set(finance.headers);
    expect(preview.body.destination.investorAccount.bankName).toBe(INVESTOR_BANK.bankName);
  });

  it("is a live link: the linked account's current details are read when the refund is raised", async () => {
    const { investment, finance, linked } = await fundedWithTwoAccounts();
    await prisma.investingAccount.update({ where: { id: linked.id }, data: { bankDetails: { ...INVESTOR_BANK, bankName: "Renamed Bank" } } });
    const res = await raiseRefund(finance, investmentRefundBody(investment.id));
    expect(res.status).toBe(201);
    expect(res.body.refund.destination.bankName).toBe("Renamed Bank");
  });

  it("refuses plainly when the linked account lacks a required detail, even though another account is complete", async () => {
    const { investment, finance, linked } = await fundedWithTwoAccounts();
    await prisma.investingAccount.update({ where: { id: linked.id }, data: { bankDetails: { bankName: "National Westminster Bank", country: "GB", iban: "GB29NWBK60161331926819" } } });

    const res = await raiseRefund(finance, investmentRefundBody(investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
    expect(res.body.error.details.missing).toEqual(["SWIFT/BIC code"]);
    expect(res.body.error.message).toMatch(/has not finished adding their payout bank account/);
    expect(await prisma.refund.count()).toBe(0);

    const preview = await request(app).get("/admin/refunds/preview").query({ sourceType: "investment", sourceId: investment.id }).set(finance.headers);
    expect(preview.body.canRaise).toBe(false);
    expect(preview.body.blockedReason).toMatch(/SWIFT\/BIC/);
  });

  it("refuses plainly when the investment is not linked to any account, rather than guessing the newest", async () => {
    const { investment, finance } = await fundedWithTwoAccounts();
    await prisma.investment.update({ where: { id: investment.id }, data: { investingAccountId: null } });

    const res = await raiseRefund(finance, investmentRefundBody(investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
    expect(res.body.error.message).toMatch(/payout bank account/);
    expect(res.body.error.message).not.toMatch(/investingAccountId|investing_account/);
  });

  it("never uses another investor's account even if the link were pointed at one", async () => {
    const { investment, finance } = await fundedWithTwoAccounts();
    const stranger = await createFundedInvestment({ fullName: "Someone Else" });
    const strangerAccount = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: stranger.investorProfile.id } });
    await prisma.investment.update({ where: { id: investment.id }, data: { investingAccountId: strangerAccount.id } });

    const res = await raiseRefund(finance, investmentRefundBody(investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_INCOMPLETE");
  });
});
