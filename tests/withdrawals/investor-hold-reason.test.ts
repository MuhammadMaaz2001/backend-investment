import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createAdminWith } from "../factories/refunds";
import { approvedWithdrawal, sendQueued, settledInvestment, withdrawalApi } from "../factories/maturity";
import { INVESTOR_HOLD_REASONS, investorHoldText } from "../../src/lib/investorHoldReason";

// A person holding a withdrawal picks what the investor is told from a fixed list. The investor sees that text and nothing else.

const NOTE = "Our own wording about the investor's account number that must never reach them";
const maturityOf = (userId: string, investmentId: string) => request(app).get(`/investments/${investmentId}/maturity`).set(authHeaderFor(userId));
const holdWith = (admin: { headers: Record<string, string> }, id: string, body: Record<string, unknown>) => request(app).post(`/admin/withdrawals/${id}/hold`).set(admin.headers).send(body);

describe("the investor-safe reason on a withdrawal hold", () => {
  it("is required, and only one of the fixed list is accepted", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    expect(INVESTOR_HOLD_REASONS).toEqual(["bank_details_being_checked", "documents_needed", "compliance_review", "other"]);
    expect((await holdWith(m.maker, withdrawal.id, { note: NOTE })).status).toBe(422);
    expect((await holdWith(m.maker, withdrawal.id, { note: NOTE, investorReason: "free text" })).status).toBe(422);
    expect((await holdWith(m.maker, withdrawal.id, { note: NOTE, investorReason: "other", heldInvestorMessage: "my own words" })).status).toBe(422);
    expect((await holdWith(m.maker, withdrawal.id, { investorReason: "other" })).status).toBe(422);
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("approved");
  });

  it.each(INVESTOR_HOLD_REASONS.map((r) => [r]))("a hold picked as %s shows the investor exactly that text, never the note, and release removes it", async (reason) => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    expect((await maturityOf(m.user.id, m.investment.id)).body.maturity.withdrawal.holdMessage).toBeNull();

    const held = await holdWith(m.maker, withdrawal.id, { note: NOTE, investorReason: reason });
    expect(held.status).toBe(200);
    // The admin sees the pick, the exact text the investor gets, and their own note.
    expect(held.body.withdrawal).toMatchObject({ status: "held", heldNote: NOTE, heldInvestorReason: reason, heldInvestorMessage: investorHoldText(reason) });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "withdrawal_held_by_admin", entityId: withdrawal.id } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ investorReason: reason });

    const view = await maturityOf(m.user.id, m.investment.id);
    expect(view.body.maturity.withdrawal).toEqual({ state: "being_prepared", amount: "100000.00", holdMessage: investorHoldText(reason) });
    expect(JSON.stringify(view.body)).not.toMatch(new RegExp(`${NOTE}|admin_hold|heldNote|heldBy|heldReason|heldInvestorReason`));

    expect((await withdrawalApi.release(m.checker, withdrawal.id)).status).toBe(200);
    expect((await maturityOf(m.user.id, m.investment.id)).body.maturity.withdrawal.holdMessage).toBeNull();
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).heldInvestorReason).toBeNull();
  });

  it("a held withdrawal that is cancelled is no longer shown to the investor at all", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await holdWith(m.maker, withdrawal.id, { note: NOTE, investorReason: "documents_needed" });
    expect((await withdrawalApi.cancel(m.maker, withdrawal.id, "Raising it again")).status).toBe(200);
    const view = await maturityOf(m.user.id, m.investment.id);
    // A cancelled withdrawal is not one the investor is shown at all.
    expect(view.body.maturity.withdrawal).toBeNull();
  });

  it("a hold the system placed by itself carries no text", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await prisma.investingAccount.updateMany({ where: { investorId: m.investorProfile.id }, data: { validationStatus: "not_validated", validatedAt: null } });
    await sendQueued();
    expect(await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).toMatchObject({ status: "held", heldReason: "bank_not_validated", heldInvestorReason: null });
    expect((await maturityOf(m.user.id, m.investment.id)).body.maturity.withdrawal).toEqual({ state: "being_prepared", amount: "100000.00", holdMessage: null });
    expect((await withdrawalApi.get(m.maker, withdrawal.id)).body.withdrawal).toMatchObject({ heldInvestorReason: null, heldInvestorMessage: null });
  });

  it("only the payments roles can hold it, and another investor can neither see the text nor the investment", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const other = await settledInvestment({ scenario: "none", fullName: "Bola Adeyemi" });
    const { withdrawal } = await approvedWithdrawal(m);
    const compliance = await createAdminWith(["compliance_admin"]);
    const body = { note: NOTE, investorReason: "other" };
    expect((await holdWith(compliance, withdrawal.id, body)).status).toBe(403);
    expect((await request(app).post(`/admin/withdrawals/${withdrawal.id}/hold`).set(authHeaderFor(m.user.id)).send(body)).status).toBe(403);
    expect((await request(app).post(`/admin/withdrawals/${withdrawal.id}/hold`).send(body)).status).toBe(401);
    expect((await holdWith(m.maker, withdrawal.id, body)).status).toBe(200);

    // Someone else's investment is a 404, as ever, and their own is untouched.
    expect((await maturityOf(other.user.id, m.investment.id)).status).toBe(404);
    expect((await maturityOf(other.user.id, other.investment.id)).body.maturity.withdrawal).toBeNull();
  });
});
