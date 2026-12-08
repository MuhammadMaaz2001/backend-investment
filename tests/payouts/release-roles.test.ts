import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith } from "../factories/refunds";
import { Q1, createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, buildAsOf, payoutAdmins, payoutApi } from "../factories/payouts";

// Batch B, item 6b: a payout hold records who placed it and why, and who may release it depends on the hold. A compliance admin's
// hold is released only by a compliance admin or the super admin; an admin's hold by the payments roles or the super admin; a
// payout the bank sent back only after the investor's bank details pass a fresh check, by the payments roles or the super admin.
// Every release is audited.

async function oneLine() {
  const people = await payoutAdmins();
  const { pkg } = await createReturnsPackage();
  const investor = await activeInvestor(pkg.id, { fullName: "Amara Okafor" });
  await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
  await buildAsOf(AFTER_Q1);
  const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: investor.investment.id }, orderBy: { createdAt: "desc" } });
  return { ...people, investor, lineId: line.id };
}

const state = (id: string) => prisma.payout.findUniqueOrThrow({ where: { id } });

describe("who may release which hold", () => {
  it("a compliance admin's hold is a compliance hold, recorded with who and why; a finance admin cannot lift it, the compliance roles can", async () => {
    const s = await oneLine();
    const compliance = await createAdminWith(["compliance_admin"]);
    const placed = await payoutApi.hold(compliance, s.lineId, "Name matches a sanctions watch-list entry; under review");
    expect(placed.status).toBe(200);
    expect(placed.body.payout).toMatchObject({
      status: "held",
      heldReason: "compliance_hold",
      heldNote: "Name matches a sanctions watch-list entry; under review",
      heldBy: { id: compliance.user.id },
      canRelease: true,
      releaseRoles: ["compliance_admin", "admin", "super_admin"],
    });
    expect((await state(s.lineId)).heldBy).toBe(compliance.user.id);

    for (const roles of [["finance_admin"]]) {
      const refused = await payoutApi.release(await createAdminWith(roles), s.lineId);
      expect({ roles, status: refused.status }).toEqual({ roles, status: 403 });
      expect(refused.body.error.message).toMatch(/compliance administrator/);
    }
    expect(await state(s.lineId)).toMatchObject({ status: "held", heldReason: "compliance_hold" });
    expect(await prisma.auditLog.count({ where: { action: "payout_line_released", entityId: s.lineId } })).toBe(0);

    const released = await payoutApi.release(await createAdminWith(["compliance_admin"]), s.lineId, "Cleared after review of the documents");
    expect(released.status).toBe(200);
    expect(released.body.payout).toMatchObject({ status: "scheduled", heldReason: null, heldBy: null });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "payout_line_released", entityId: s.lineId } });
    expect(JSON.parse(audit.details!)).toMatchObject({
      note: "Cleared after review of the documents",
      wasHeldFor: "compliance_hold",
      heldBy: compliance.user.id,
      heldNote: "Name matches a sanctions watch-list entry; under review",
    });
  });

  it("the super admin may release a compliance hold", async () => {
    const s = await oneLine();
    await payoutApi.hold(await createAdminWith(["compliance_admin"]), s.lineId);
    const released = await payoutApi.release(await createAdminWith(["super_admin"]), s.lineId);
    expect(released.status).toBe(200);
  });

  it("an admin (full compliance access) may release a compliance hold", async () => {
    const s = await oneLine();
    await payoutApi.hold(await createAdminWith(["compliance_admin"]), s.lineId);
    const released = await payoutApi.release(await createAdminWith(["admin"]), s.lineId, "Cleared by compliance review");
    expect(released.status).toBe(200);
  });

  it("an admin's hold is released by the payments roles and the super admin, never by a compliance admin", async () => {
    const s = await oneLine();
    const placed = await payoutApi.hold(s.maker, s.lineId, "The investor asked us to wait for a new account");
    expect(placed.body.payout).toMatchObject({ heldReason: "admin_hold", heldBy: { id: s.maker.user.id }, releaseRoles: ["finance_admin", "admin", "super_admin"] });

    const refused = await payoutApi.release(await createAdminWith(["compliance_admin"]), s.lineId);
    expect(refused.status).toBe(403);
    expect(await state(s.lineId)).toMatchObject({ status: "held", heldReason: "admin_hold" });

    for (const role of ["finance_admin", "admin", "super_admin"]) {
      await prisma.payout.update({ where: { id: s.lineId }, data: { status: "held", heldReason: "admin_hold", heldBy: s.maker.user.id, heldNote: "again", heldAt: new Date() } });
      const released = await payoutApi.release(await createAdminWith([role]), s.lineId);
      expect({ role, status: released.status }).toEqual({ role, status: 200 });
    }
    const audits = await prisma.auditLog.findMany({ where: { action: "payout_line_released", entityId: s.lineId } });
    expect(audits).toHaveLength(3);
    expect(JSON.parse(audits[0].details!)).toMatchObject({ wasHeldFor: "admin_hold", heldBy: s.maker.user.id, bankDetailsRevalidated: null });
  });

  it("a person holding both compliance and finance roles places a compliance hold", async () => {
    const s = await oneLine();
    const both = await createAdminWith(["compliance_admin", "finance_admin"]);
    const placed = await payoutApi.hold(both, s.lineId);
    expect(placed.body.payout.heldReason).toBe("compliance_hold");
  });
});

describe("a payout the bank sent back", () => {
  async function returned() {
    const s = await oneLine();
    await prisma.payout.update({ where: { id: s.lineId }, data: { status: "held", heldReason: "returned_by_bank", heldNote: null, heldBy: null, heldAt: new Date(), returnedAt: new Date() } });
    return s;
  }

  it("is released only after the destination is checked again, by the payments roles; a compliance admin cannot, and nothing is asked of the bank for them", async () => {
    const s = await returned();
    fakeAirwallex.validateCalls.length = 0;
    const refused = await payoutApi.release(await createAdminWith(["compliance_admin"]), s.lineId);
    expect(refused.status).toBe(403);
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
    expect(await state(s.lineId)).toMatchObject({ status: "held", heldReason: "returned_by_bank" });

    const released = await payoutApi.release(await createAdminWith(["finance_admin"]), s.lineId);
    expect(released.status).toBe(200);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect(released.body.payout).toMatchObject({ status: "scheduled", heldReason: null });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "payout_line_released", entityId: s.lineId } });
    const details = JSON.parse(audit.details!);
    expect(details.wasHeldFor).toBe("returned_by_bank");
    expect(details.bankDetailsRevalidated).toMatchObject({ accountId: s.investor.account!.id, checkedAt: expect.any(String) });
    // The check is recorded on the account, and no account number is in the audit entry.
    const account = await prisma.investingAccount.findUniqueOrThrow({ where: { id: s.investor.account!.id } });
    expect(account.validationStatus).toBe("validated");
    expect(audit.details).not.toMatch(/GB29|NWBK/);
  });

  it("the super admin may release it too", async () => {
    const s = await returned();
    expect((await payoutApi.release(await createAdminWith(["super_admin"]), s.lineId)).status).toBe(200);
  });

  it("stays held when the bank network now refuses the details, and the account is marked refused", async () => {
    const s = await returned();
    fakeAirwallex.failNextValidate("refuse");
    const res = await payoutApi.release(await createAdminWith(["admin"]), s.lineId);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/no longer accepts/);
    expect(await state(s.lineId)).toMatchObject({ status: "held", heldReason: "returned_by_bank" });
    expect((await prisma.investingAccount.findUniqueOrThrow({ where: { id: s.investor.account!.id } })).validationStatus).toBe("refused");
    expect(await prisma.auditLog.count({ where: { action: "payout_line_released", entityId: s.lineId } })).toBe(0);
  });

  it("stays held, with a clear 503, when the bank network cannot be reached", async () => {
    const s = await returned();
    fakeAirwallex.failNextValidate("unreachable");
    const res = await payoutApi.release(await createAdminWith(["admin"]), s.lineId);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("BANK_CHECK_UNAVAILABLE");
    expect(await state(s.lineId)).toMatchObject({ status: "held", heldReason: "returned_by_bank" });
  });

  it("stays held when the investor has no account to check", async () => {
    const s = await returned();
    await prisma.investment.update({ where: { id: s.investor.investment.id }, data: { investingAccountId: null } });
    const res = await payoutApi.release(await createAdminWith(["admin"]), s.lineId);
    expect(res.status).toBe(409);
    expect(await state(s.lineId)).toMatchObject({ status: "held" });
  });
});
