import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { accountBlock, destinationFingerprint } from "../../src/payments/destinationCheck";
import { evaluateAccountReadiness } from "../../src/investors/bank/account";
import { resolvePaymentLinks } from "../../src/payments/links";
import { runReverseReconciliation } from "../../src/payments/reverseReconciliation";
import { createAdminWith } from "../factories/refunds";
import { followLink, listSize } from "../factories/dashboard";
import { Q1, createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, approvedBatch, buildAsOf, day, dueQuarterScenario, payoutAdmins, payoutApi, paymentOf, sendApproved, settlement } from "../factories/payouts";

// The dashboard's payout items (each count is the size of the list it links to), the waiting list, the line reads and
// the shared destination check.

const dashboard = async (admin: Awaited<ReturnType<typeof createAdminWith>>) => (await request(app).get("/admin/dashboard").set(admin.headers)).body;
const item = (body: { workQueue: { key: string; count: number; link: { path: string; query: Record<string, string> } }[] }, key: string) => body.workQueue.find((i) => i.key === key)!;

describe("dashboard items for payouts", () => {
  it("count batches awaiting approval, held lines, failed or returned payouts and investments waiting for a period; each is the size of its list", async () => {
    // one held line (no bank), one failed payout, one waiting investment, one batch awaiting approval
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const ok = await activeInvestor(pkg.id, { fullName: "Okay Person" });
    const noBank = await activeInvestor(pkg.id, { fullName: "No Bank", bank: null });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const other = (await createReturnsPackage()).pkg;
    await activeInvestor(other.id, { fullName: "Waiting Wanda" }); // no period for this package
    const built = await buildAsOf(AFTER_Q1);
    await payoutApi.raise(people.maker, built.batchId!);

    const superAdmin = await createAdminWith(["super_admin"]);
    const body = await dashboard(superAdmin);
    expect(item(body, "payout_batches_awaiting_approval").count).toBe(1);
    expect(item(body, "payout_lines_held").count).toBe(1);
    expect(item(body, "payouts_failed_or_returned").count).toBe(0);
    expect(item(body, "investments_waiting_for_profit_period").count).toBe(1);
    for (const key of ["payout_batches_awaiting_approval", "payout_lines_held", "payouts_failed_or_returned", "investments_waiting_for_profit_period"]) {
      const res = await followLink(superAdmin, item(body, key).link);
      expect(res.status, key).toBe(200);
      expect(listSize(res.body), key).toBe(item(body, key).count);
    }
    void ok;
    void noBank;
  });

  it("failed and returned payouts are counted until they are dealt with", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    await sendApproved();
    await settlement(lines[0].id, "payout.transfer.paid");
    await settlement(lines[0].id, "payout.transfer.failed");
    const superAdmin = await createAdminWith(["super_admin"]);
    let body = await dashboard(superAdmin);
    expect(item(body, "payouts_failed_or_returned").count).toBe(1);
    expect(listSize((await followLink(superAdmin, item(body, "payouts_failed_or_returned").link)).body)).toBe(1);
    await payoutApi.release(superAdmin, lines[0].id);
    body = await dashboard(superAdmin);
    expect(item(body, "payouts_failed_or_returned").count).toBe(0);
  });

  it("only the payments roles see them", async () => {
    const compliance = await dashboard(await createAdminWith(["compliance_admin"]));
    expect(compliance.workQueue.map((i: { key: string }) => i.key).filter((k: string) => k.startsWith("payout"))).toEqual([]);
    const finance = await dashboard(await createAdminWith(["finance_admin"]));
    expect(finance.workQueue.map((i: { key: string }) => i.key)).toEqual(expect.arrayContaining(["payout_batches_awaiting_approval", "payout_lines_held"]));
  });
});

describe("reads of lines and batches", () => {
  it("filter by status, held reason, batch, investment and RFID; a line's detail lists the credits it pays", async () => {
    const s = await dueQuarterScenario();
    const { batchId, lines } = await approvedBatch(s);
    const rfid = "BX-RFID-123456";
    await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { investorRfid: rfid } });
    expect((await payoutApi.lines(s.maker, { status: "approved" })).body.total).toBe(1);
    expect((await payoutApi.lines(s.maker, { status: "held" })).body.total).toBe(0);
    expect((await payoutApi.lines(s.maker, { batchId })).body.total).toBe(1);
    expect((await payoutApi.lines(s.maker, { rfid: "123456" })).body.total).toBe(1);
    expect((await payoutApi.lines(s.maker, { rfid: "999999" })).body.total).toBe(0);
    expect((await payoutApi.lines(s.maker, { investmentId: s.investor.investment.id })).body.total).toBe(1);
    expect((await payoutApi.lines(s.maker, { status: "nonsense" })).status).toBe(422);
    const detail = await payoutApi.line(s.maker, lines[0].id);
    expect(detail.body.payout.distributions).toHaveLength(1);
    expect(detail.body.payout.distributions[0]).toMatchObject({ periodStart: "2026-01-01", periodEnd: "2026-03-31" });
    expect(detail.body.payout.investor).toMatchObject({ name: "Amara Okafor", rfid });
    expect(JSON.stringify(detail.body)).not.toContain("GB29NWBK60161331926819");
    expect((await payoutApi.getBatch(s.maker, batchId)).body.batch).toMatchObject({ status: "approved", counts: { approved: 1 } });
    expect((await payoutApi.getBatch(s.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("a payout's payment links to its investment, and the daily comparison does not call a payout waiting on the switch 'never sent'", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const payment = await paymentOf(lines[0].id);
    const links = (await resolvePaymentLinks([payment.id])).get(payment.id)!;
    expect(links).toMatchObject({ investmentId: s.investor.investment.id, settlesType: "payout", settlesId: lines[0].id });
    await prisma.paymentTransaction.update({ where: { id: payment.id }, data: { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });

    await runReverseReconciliation();
    expect(await prisma.reverseReconciliationFinding.count({ where: { kind: "transfer_missing_there" } })).toBe(1); // approved and unsent for hours: worth saying

    await prisma.reverseReconciliationFinding.deleteMany();
    await prisma.payoutSettings.create({ data: { id: true, sendingEnabled: false, updatedBy: s.maker.user.id, updatedAt: new Date() } });
    await runReverseReconciliation();
    expect(await prisma.reverseReconciliationFinding.count({ where: { kind: "transfer_missing_there" } })).toBe(0); // paused on purpose
    void sendApproved;
  });
});

describe("the shared destination check", () => {
  it("is the one decision refunds and payouts both make", async () => {
    const s = await dueQuarterScenario();
    const account = (await prisma.investingAccount.findUniqueOrThrow({ where: { id: s.investor.account!.id } }));
    expect(accountBlock(account, await evaluateAccountReadiness(account))).toBeNull();
    expect(accountBlock(null, await evaluateAccountReadiness(null))).toMatchObject({ kind: "incomplete" });
    const refused = await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "refused", validationMessage: "No" } });
    expect(accountBlock(refused, await evaluateAccountReadiness(refused))).toEqual({ kind: "refused", validationMessage: "No" });
    const notYet = await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "not_validated", validationMessage: null } });
    expect(accountBlock(notYet, await evaluateAccountReadiness(notYet))).toEqual({ kind: "not_validated" });
  });

  it("the destination fingerprint changes with any detail a transfer would use, and never carries a whole account number", async () => {
    const s = await dueQuarterScenario();
    const account = await prisma.investingAccount.findUniqueOrThrow({ where: { id: s.investor.account!.id } });
    const before = destinationFingerprint(account);
    expect(JSON.stringify(before)).not.toContain("GB29NWBK60161331926819");
    expect(before.accountReference).toBe("••••6819");
    const moved = await prisma.investingAccount.update({ where: { id: account.id }, data: { addressCity: "Manchester" } });
    expect(destinationFingerprint(moved).hash).not.toBe(before.hash);
    expect(destinationFingerprint(account).hash).toBe(before.hash);
    void day;
  });
});
