import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getPackagePayoutOptions } from "../../src/packages/service";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { createTestInvestment } from "../factories/investments";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { maturedInvestment, settledInvestment, withdrawalApi } from "../factories/maturity";

// One investment's maturity view and one early exit by id, for the maturity panel: same roles as the lists, nothing for an investor.

const NO_SUCH = "00000000-0000-4000-8000-000000000000";
const detail = (admin: TestAdmin, id: string) => request(app).get(`/admin/maturity/investments/${id}`).set(admin.headers);
const previewOf = (admin: TestAdmin, id: string) => request(app).get(`/admin/maturity/investments/${id}/settlement/preview`).set(admin.headers);
const early = (admin: TestAdmin, id: string) => request(app).get(`/admin/early-exits/${id}`).set(admin.headers);
const planApi = (admin: TestAdmin, investmentId: string, body: Record<string, unknown>) => request(app).post(`/admin/maturity/investments/${investmentId}/plan`).set(admin.headers).send(body);

describe("GET /admin/maturity/investments/:id", () => {
  it("is for the payments roles; compliance, an investor and a stranger are refused, and an unknown or unrelated investment is a 404", async () => {
    const m = await settledInvestment({ scenario: "none" });
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) expect((await detail(await createAdminWith(roles), m.investment.id)).status).toBe(200);
    expect((await detail(await createAdminWith(["compliance_admin"]), m.investment.id)).status).toBe(403);
    expect((await request(app).get(`/admin/maturity/investments/${m.investment.id}`).set(authHeaderFor(m.user.id))).status).toBe(403);
    expect((await request(app).get(`/admin/maturity/investments/${m.investment.id}`)).status).toBe(401);
    expect((await request(app).get("/admin/maturity/investments/not-an-id").set(m.maker.headers)).status).toBe(422);
    expect((await detail(m.maker, NO_SUCH)).status).toBe(404);

    // An investment that has no maturity (still a draft) is not found, rather than shown with empty figures.
    const { pkg } = await createReturnsPackage();
    const draft = await createTestInvestment({ investorId: m.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "draft" });
    expect((await detail(m.maker, draft.id)).status).toBe(404);
  });

  it("a running investment: the row, the blockers (it has not matured), and nothing else yet", async () => {
    const { pkg } = await createReturnsPackage();
    const soon = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const running = await createActiveFor(pkg.id, { start: "2025-01-01", maturity: soon, principal: "100000.00" });
    const admin = await createAdminWith(["finance_admin"]);
    const res = await detail(admin, running.investment.id);
    expect(res.status).toBe(200);
    expect(res.body.investment).toMatchObject({ id: running.investment.id, status: "active", state: "upcoming", maturityDate: soon, daysToMaturity: 20, settlement: null, request: null, noticeSentAt: null });
    expect(res.body.preview.ready).toBe(false);
    expect(res.body.preview.blockers.map((b: { code: string }) => b.code)).toContain("not_matured");
    expect(res.body).toMatchObject({ settlement: null, request: null, balance: null, withdrawal: null, earlyExit: null });
  });

  it("a matured investment: the same preview the settlement preview gives, ready or blocked", async () => {
    const blocked = await maturedInvestment({ scenario: "none", skipAccrual: true });
    const open = await detail(blocked.maker, blocked.investment.id);
    expect(open.body.investment).toMatchObject({ status: "matured", state: "awaiting_settlement" });
    expect(open.body.preview.ready).toBe(false);
    expect(open.body.preview.blockers.length).toBeGreaterThan(0);
    expect(open.body.preview).toEqual((await previewOf(blocked.maker, blocked.investment.id)).body);

    const ready = await maturedInvestment({ scenario: "none" });
    const res = await detail(ready.maker, ready.investment.id);
    expect(res.body.preview).toMatchObject({ ready: true, blockers: [], principal: "100000.00" });
    expect(res.body.preview).toEqual((await previewOf(ready.maker, ready.investment.id)).body);
    expect(res.body.settlement).toBeNull();
  });

  it("a settled investment: the settlement, what is left of the amount due, then the confirmed reinvestment terms and the live withdrawal", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const first = await detail(m.maker, m.investment.id);
    expect(first.body.investment).toMatchObject({ state: "settled", settlement: { status: "settled" } });
    expect(first.body.settlement).toMatchObject({ status: "settled", amountDue: "100000.00", kind: "maturity" });
    expect(first.body.balance).toEqual({ amountDue: "100000.00", withdrawn: "0.00", reinvestmentReserved: "0.00", remaining: "100000.00" });
    expect(first.body.preview.blockers.map((b: { code: string }) => b.code)).toContain("settlement_exists");
    expect(first.body.request).toBeNull();
    expect(first.body.withdrawal).toBeNull();

    // The admin confirms terms for half of it: the request with its plan appears, the amount is set aside.
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createReturnsPackage({ name: "Target package" });
    const plan = await planApi(admin, m.investment.id, { packageId: pkg.id, payoutFrequency: (await getPackagePayoutOptions(pkg.id))[0], amount: "60000.00", note: "Agreed by phone" });
    expect(plan.status).toBe(200);
    const planned = await detail(m.maker, m.investment.id);
    expect(planned.body.request).toMatchObject({
      id: plan.body.request.id,
      status: "plan_confirmed",
      option: "partial",
      adminNote: "Agreed by phone",
      plan: { package: { id: pkg.id }, amount: "60000.00", payoutFrequency: (await getPackagePayoutOptions(pkg.id))[0] },
    });
    expect(planned.body.balance).toEqual({ amountDue: "100000.00", withdrawn: "0.00", reinvestmentReserved: "60000.00", remaining: "40000.00" });
    expect(planned.body.investment.request).toMatchObject({ id: plan.body.request.id, status: "plan_confirmed" });

    // The rest is withdrawn: the live withdrawal is named, and nothing is left.
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(raised.status).toBe(201);
    const withdrawn = await detail(m.maker, m.investment.id);
    expect(withdrawn.body.withdrawal).toEqual({ id: raised.body.withdrawal.id, status: "pending_approval", amount: "40000.00" });
    expect(withdrawn.body.balance).toMatchObject({ withdrawn: "40000.00", remaining: "0.00" });
  });

  it("shows the investor's latest request even before any terms are confirmed, including a declined one", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { pkg } = await createReturnsPackage({ name: "Target package" });
    const asked = await request(app)
      .post(`/investments/${m.investment.id}/maturity/request`)
      .set(authHeaderFor(m.user.id))
      .send({ option: "reinvest", reinvest: { packageId: pkg.id, payoutFrequency: (await getPackagePayoutOptions(pkg.id))[0] }, note: "Please call me" });
    expect(asked.status).toBe(201);
    const res = await detail(m.maker, m.investment.id);
    expect(res.body.request).toMatchObject({ id: asked.body.request.id, status: "requested", option: "reinvest", plan: null, requested: { note: "Please call me", package: { id: pkg.id } } });

    const admin = await createAdminWith(["admin"]);
    expect((await request(app).post(`/admin/maturity/requests/${asked.body.request.id}/decline`).set(admin.headers).send({ note: "Not possible this quarter" })).status).toBe(200);
    expect((await detail(m.maker, m.investment.id)).body.request).toMatchObject({ id: asked.body.request.id, status: "declined", adminNote: "Not possible this quarter" });
  });

  it("carries nothing of another investment: each view is about its own", async () => {
    const a = await settledInvestment({ scenario: "none" });
    const b = await settledInvestment({ scenario: "none", fullName: "Bola Adeyemi" });
    const viewA = (await detail(a.maker, a.investment.id)).body;
    const viewB = (await detail(b.maker, b.investment.id)).body;
    expect(viewA.investment.id).toBe(a.investment.id);
    expect(viewB.investment.id).toBe(b.investment.id);
    expect(JSON.stringify(viewA)).not.toContain(b.investment.id);
    expect(viewA.settlement.id).not.toBe(viewB.settlement.id);
  });
});

describe("GET /admin/early-exits/:id", () => {
  async function exitRequest() {
    const { pkg } = await createReturnsPackage();
    const owner = await createApprovedInvestor({ fullName: "Amara Okafor" });
    const investor = await createActiveFor(pkg.id, { start: "2026-01-01", maturity: "2030-01-01", principal: "100000.00", investor: owner });
    const asked = await request(app).post(`/investments/${investor.investment.id}/early-exit`).set(authHeaderFor(owner.user.id)).send({ message: "Please let me exit early." });
    expect(asked.status).toBe(201);
    return { investor, owner, id: asked.body.request.id as string };
  }

  it("is for the payments roles; compliance, an investor and a stranger are refused, and an unknown id is a 404", async () => {
    const { id, owner } = await exitRequest();
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const res = await early(await createAdminWith(roles), id);
      expect(res.status).toBe(200);
      expect(res.body.request).toMatchObject({ id, status: "requested", message: "Please let me exit early." });
    }
    expect((await early(await createAdminWith(["compliance_admin"]), id)).status).toBe(403);
    expect((await request(app).get(`/admin/early-exits/${id}`).set(authHeaderFor(owner.user.id))).status).toBe(403);
    expect((await request(app).get(`/admin/early-exits/${id}`)).status).toBe(401);
    expect((await early(await createAdminWith(["admin"]), NO_SUCH)).status).toBe(404);
    expect((await request(app).get("/admin/early-exits/not-an-id").set((await createAdminWith(["admin"])).headers)).status).toBe(422);
  });

  it("is the same record the list shows, and the investment's maturity view points at it", async () => {
    const { id, investor } = await exitRequest();
    const admin = await createAdminWith(["finance_admin"]);
    const one = (await early(admin, id)).body.request;
    const listed = (await request(app).get("/admin/early-exits").set(admin.headers)).body.requests.find((r: { id: string }) => r.id === id);
    expect(one).toEqual(listed);
    expect(one.investment).toMatchObject({ id: investor.investment.id, status: "active" });
    const view = await detail(admin, investor.investment.id);
    expect(view.body.earlyExit).toEqual({ id, status: "requested" });
  });
});
