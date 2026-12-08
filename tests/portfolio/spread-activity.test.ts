import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createAdminWith, overpaymentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { createTestInvestment } from "../factories/investments";
import { createReturnsPackage } from "../factories/returns";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";

const asInvestor = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

describe("GET /investments/:id/spread: where the money went, as deployed", () => {
  it("shows the weights and amounts of the activation, and a later change to the package's mix does not touch them", async () => {
    const a = await createRealActivatedInvestment({ weights: ["0.7000", "0.3000"], principal: "50000.00" });
    const [big, small] = a.categories;

    const res = await request(app).get(`/investments/${a.investment.id}/spread`).set(asInvestor(a.user.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      investmentId: a.investment.id,
      internalRef: a.investment.internalRef,
      deployed: "50000.00",
      categories: [
        { categoryId: big.id, name: big.name, weight: "0.7000", amount: "35000.00" },
        { categoryId: small.id, name: small.name, weight: "0.3000", amount: "15000.00" },
      ],
    });

    // the package's mix is changed afterwards: the investment's spread is what it was when it was deployed
    await prisma.packageAllocation.updateMany({ where: { packageId: a.pkg.id, categoryId: big.id }, data: { weight: "0.5000" } });
    await prisma.packageAllocation.updateMany({ where: { packageId: a.pkg.id, categoryId: small.id }, data: { weight: "0.5000" } });
    const after = await request(app).get(`/investments/${a.investment.id}/spread`).set(asInvestor(a.user.id));
    expect(after.body).toEqual(res.body);
  });

  it("amounts are the ones posted, so an odd cent lands where the ledger put it, and they add up to what was deployed", async () => {
    const a = await createRealActivatedInvestment({ weights: ["0.3333", "0.3333", "0.3334"], principal: "50000.01" });
    const res = await request(app).get(`/investments/${a.investment.id}/spread`).set(asInvestor(a.user.id));
    const sum = res.body.categories.reduce((t: number, c: { amount: string }) => t + Math.round(Number(c.amount) * 100), 0);
    expect(sum).toBe(5000001);
    expect(res.body.deployed).toBe("50000.01");
  });

  it("is empty before the investment is activated", async () => {
    const { pkg } = await createReturnsPackage();
    const investor = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const inv = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, status: "pending_funding" });
    const res = await request(app).get(`/investments/${inv.id}/spread`).set(asInvestor(investor.user.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ investmentId: inv.id, internalRef: inv.internalRef, deployed: null, categories: [] });
  });

  it("is 404 for another investor's investment, a made-up id, and refuses a bad id", async () => {
    const a = await createRealActivatedInvestment();
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const theirs = await request(app).get(`/investments/${a.investment.id}/spread`).set(asInvestor(other.user.id));
    const madeUp = await request(app).get(`/investments/00000000-0000-4000-8000-000000000000/spread`).set(asInvestor(other.user.id));
    expect(theirs.status).toBe(404);
    expect(madeUp.status).toBe(404);
    expect(theirs.body).toEqual(madeUp.body); // indistinguishable
    expect((await request(app).get(`/investments/not-an-id/spread`).set(asInvestor(other.user.id))).status).toBe(422);
    expect((await request(app).get(`/investments/${a.investment.id}/spread`)).status).toBe(401);
  });
});

describe("GET /portfolio/activity: a feed the investor can read", () => {
  async function overpaidWithRefund() {
    const a = await createRealActivatedInvestment({ principal: "50000.00", amount: 50500 });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    await raiseAndApprove(maker, checker, overpaymentRefundBody(a.investment.id));
    expect(await sendApprovedRefunds()).toBe(1);
    // the early steps of the journey, and two internal events that must never reach the investor
    const base = new Date("2020-01-01T10:00:00Z");
    const event = (type: string, toStatus: string, offsetMinutes: number, actorKind: "investor" | "admin" | "system", actorId: string | null = null) =>
      prisma.investmentEvent.create({ data: { investmentId: a.investment.id, type: type as never, toStatus: toStatus as never, actorKind, actorId, createdAt: new Date(base.getTime() + offsetMinutes * 60_000) } });
    await event("created", "draft", 0, "investor");
    await event("agreement_signed", "docs_signed", 5, "investor");
    await event("funding_shortfall", "funding_shortfall", 6, "system");
    await event("deposit_taken_back", "pending_funding", 7, "admin", checker.user.id);
    return { ...a, maker, checker };
  }

  it("lists committed, signed, funds received, activated and refund sent, newest first, with amounts only where they are the investor's own", async () => {
    const a = await overpaidWithRefund();
    const res = await request(app).get("/portfolio/activity").set(asInvestor(a.user.id));
    expect(res.status).toBe(200);
    const types = res.body.items.map((i: { type: string }) => i.type);
    expect(types).toEqual(["refund_sent", "activated", "funds_received", "signed", "committed"]);
    const byType = Object.fromEntries(res.body.items.map((i: { type: string; amount: string | null }) => [i.type, i.amount]));
    expect(byType).toEqual({ refund_sent: "500.00", activated: null, funds_received: "50500.00", signed: null, committed: null });
    for (const item of res.body.items) expect(item).toMatchObject({ investmentId: a.investment.id, internalRef: a.investment.internalRef });
    expect(res.body.nextCursor).toBeNull();
    const times = res.body.items.map((i: { at: string }) => Date.parse(i.at));
    expect([...times].sort((x, y) => y - x)).toEqual(times);

    // nothing internal: no admin, no actor, no hidden event
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(a.activator.user.id);
    expect(text).not.toContain(a.activator.user.email);
    expect(text).not.toContain(a.checker.user.id);
    expect(text).not.toMatch(/actor|shortfall|awaiting|taken_back|reversed|approval/i);
  });

  it("pages without repeating or skipping an item", async () => {
    const a = await overpaidWithRefund();
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await request(app).get("/portfolio/activity").query({ limit: "2", ...(before ? { before } : {}) }).set(asInvestor(a.user.id));
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i: { id: string }) => i.id));
      before = res.body.nextCursor ?? undefined;
      if (!before) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect((await request(app).get("/portfolio/activity").query({ limit: "0" }).set(asInvestor(a.user.id))).status).toBe(422);
    expect((await request(app).get("/portfolio/activity").query({ before: "garbage" }).set(asInvestor(a.user.id))).status).toBe(422);
  });

  it("shows a payout as sent when the bank accepted it and as paid when it settled, with its amount", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    const batch = await approvedBatch(s);
    expect(await sendApproved()).toBe(1);
    const mid = await request(app).get("/portfolio/activity").set(asInvestor(s.investor.user.id));
    expect(mid.body.items.map((i: { type: string }) => i.type)).toEqual(["payout_sent"]);
    await settlement(batch.lines[0].id, "payout.transfer.paid");

    const res = await request(app).get("/portfolio/activity").set(asInvestor(s.investor.user.id));
    expect(res.body.items.map((i: { type: string }) => i.type).sort()).toEqual(["payout_paid", "payout_sent"]);
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).netAmount.toFixed(2);
    for (const item of res.body.items) expect(item.amount).toBe(net);
    expect(JSON.stringify(res.body)).not.toMatch(/held|approved|batch|pending/i);
  });

  it("never shows another investor's events", async () => {
    const a = await overpaidWithRefund();
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const res = await request(app).get("/portfolio/activity").set(asInvestor(other.user.id));
    expect(res.body).toEqual({ items: [], nextCursor: null });
    // not even with the other investor's own cursor trick: a cursor only narrows what the caller can already see
    const first = await request(app).get("/portfolio/activity").query({ limit: "1" }).set(asInvestor(a.user.id));
    const stolen = await request(app).get("/portfolio/activity").query({ before: first.body.nextCursor }).set(asInvestor(other.user.id));
    expect(stolen.body.items).toEqual([]);
  });
});
