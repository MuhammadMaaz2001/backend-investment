import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createAdminWith } from "../factories/refunds";
import { AFTER_Q1, buildAsOf, dueQuarterScenario, payoutApi } from "../factories/payouts";
import { INVESTOR_HOLD_REASONS, investorHoldText } from "../../src/lib/investorHoldReason";

// A person holding a payout picks what the investor is told from a fixed list. The investor sees that text and nothing else.

const NOTE = "Our own wording about the investor's account number that must never reach them";

const portfolioOf = (userId: string) => request(app).get("/portfolio").set(authHeaderFor(userId));
const statsOf = (userId: string) => request(app).get("/dashboard/stats").set(authHeaderFor(userId));
const holdBody = (investorReason: unknown, note: unknown = NOTE) => ({ investorReason, note });
const holdWith = (admin: { headers: Record<string, string> }, id: string, body: Record<string, unknown>) => request(app).post(`/admin/payouts/${id}/hold`).set(admin.headers).send(body);

async function heldScenario() {
  const s = await dueQuarterScenario();
  await buildAsOf(AFTER_Q1);
  const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
  return { ...s, line };
}

describe("the investor-safe reason on a payout hold", () => {
  it("is required, and only one of the fixed list is accepted", async () => {
    const s = await heldScenario();
    expect(INVESTOR_HOLD_REASONS).toEqual(["bank_details_being_checked", "documents_needed", "compliance_review", "other"]);
    expect((await holdWith(s.maker, s.line.id, { note: NOTE })).status).toBe(422);
    expect((await holdWith(s.maker, s.line.id, holdBody("because I said so"))).status).toBe(422);
    expect((await holdWith(s.maker, s.line.id, holdBody(undefined))).status).toBe(422);
    expect((await holdWith(s.maker, s.line.id, { ...holdBody("other"), heldInvestorMessage: "my own words" })).status).toBe(422);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: s.line.id } })).status).toBe("scheduled");
  });

  it.each(INVESTOR_HOLD_REASONS.map((r) => [r]))("a hold picked as %s shows the investor exactly that text, never the note, and release removes it", async (reason) => {
    const s = await heldScenario();
    const before = await portfolioOf(s.investor.user.id);
    expect(before.body.investments[0].nextPayout.holdMessage).toBeNull();

    const held = await holdWith(s.maker, s.line.id, holdBody(reason));
    expect(held.status).toBe(200);
    // The admin sees both the pick and the exact text the investor gets, beside their own note.
    expect(held.body.payout).toMatchObject({ status: "held", heldNote: NOTE, heldInvestorReason: reason, heldInvestorMessage: investorHoldText(reason) });

    const view = await portfolioOf(s.investor.user.id);
    expect(view.body.investments[0].nextPayout).toMatchObject({ state: "being_prepared", holdMessage: investorHoldText(reason) });
    expect(view.body.totals.nextPayout.holdMessage).toBe(investorHoldText(reason));
    const stats = await statsOf(s.investor.user.id);
    expect(stats.body.upcomingPayouts[0].holdMessage).toBe(investorHoldText(reason));
    for (const body of [view.body, stats.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(NOTE);
      expect(text).not.toMatch(/admin_hold|compliance_hold|heldNote|heldBy|heldInvestorReason|heldReason/);
    }

    expect((await payoutApi.release(s.checker, s.line.id)).status).toBe(200);
    const after = await portfolioOf(s.investor.user.id);
    expect(after.body.investments[0].nextPayout.holdMessage).toBeNull();
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: s.line.id } })).heldInvestorReason).toBeNull();
  });

  it("a compliance admin's hold carries it too, and the audit entry records the pick but the investor never sees who held it", async () => {
    const s = await heldScenario();
    const compliance = await createAdminWith(["compliance_admin"]);
    const held = await holdWith(compliance, s.line.id, holdBody("compliance_review"));
    expect(held.status).toBe(200);
    expect(held.body.payout).toMatchObject({ heldReason: "compliance_hold", heldInvestorReason: "compliance_review" });
    const view = await portfolioOf(s.investor.user.id);
    expect(view.body.investments[0].nextPayout.holdMessage).toBe(investorHoldText("compliance_review"));
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "payout_line_held_by_admin", entityId: s.line.id } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ investorReason: "compliance_review", reason: "compliance_hold" });
  });

  it("a hold the system placed by itself tells the investor nothing", async () => {
    const s = await dueQuarterScenario({ bank: null });
    await buildAsOf(AFTER_Q1);
    const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
    expect(line).toMatchObject({ status: "held", heldReason: "no_bank_account", heldInvestorReason: null });
    const view = await portfolioOf(s.investor.user.id);
    expect(view.body.investments[0].nextPayout.holdMessage).toBeNull();
    const admin = await payoutApi.line(s.maker, line.id);
    expect(admin.body.payout).toMatchObject({ heldInvestorReason: null, heldInvestorMessage: null });
  });

  it("only that investor's own payout carries the text: another investor sees nothing of it", async () => {
    const s = await heldScenario();
    const other = await dueQuarterScenario();
    await buildAsOf(AFTER_Q1);
    await holdWith(s.maker, s.line.id, holdBody("documents_needed"));
    const view = await portfolioOf(other.investor.user.id);
    expect(JSON.stringify(view.body)).not.toContain(investorHoldText("documents_needed"));
    expect(view.body.investments[0].nextPayout.holdMessage).toBeNull();
  });
});
