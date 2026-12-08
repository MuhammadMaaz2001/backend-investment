import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { getPackagePayoutOptions } from "../../src/packages/service";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createReturnsPackage } from "../factories/returns";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createAdminWith } from "../factories/refunds";
import { maturedInvestment, returnFigures, settle } from "../factories/maturity";

// The investor's side of maturity: the view of their own investment and the request for what to do with it.

const view = (userId: string, investmentId: string) => request(app).get(`/investments/${investmentId}/maturity`).set(authHeaderFor(userId));
const ask = (userId: string, investmentId: string, body: Record<string, unknown>) => request(app).post(`/investments/${investmentId}/maturity/request`).set(authHeaderFor(userId)).send(body);
const cancel = (userId: string, investmentId: string) => request(app).post(`/investments/${investmentId}/maturity/request/cancel`).set(authHeaderFor(userId)).send({});
const sendNotice = (admin: { headers: object }, investmentId: string) => request(app).post(`/admin/maturity/investments/${investmentId}/notice`).set(admin.headers).send({});

async function target(options: { dynamic?: boolean; minInvestment?: string } = {}) {
  if (options.dynamic) {
    const category = await createCategory({ name: "Dynamic category" });
    const { package: pkg } = await createPublishedPackageWithAllocations({ categoryId: category.id, isDynamic: true, name: "Multi-Asset Fund" });
    return pkg;
  }
  const { pkg } = await createReturnsPackage({ name: "Target package" });
  if (options.minInvestment) await prisma.package.update({ where: { id: pkg.id }, data: { minInvestment: options.minInvestment } });
  return pkg;
}
const frequencyOf = async (packageId: string) => (await getPackagePayoutOptions(packageId))[0];

describe("GET /investments/:id/maturity", () => {
  it("follows the investment from running, to notice sent, to matured, to settled; the amount due appears only once settled", async () => {
    const m = await maturedInvestment({ scenario: "none", skipMaturing: true });
    const admin = await createAdminWith(["admin"]);
    const running = (await view(m.user.id, m.investment.id)).body.maturity;
    expect(running).toMatchObject({ investmentId: m.investment.id, state: "running", maturityDate: "2026-07-01", noticeSentAt: null, amountDue: null, canRequest: false, request: null, minimumReinvestment: "50000.00" });

    await sendNotice(admin, m.investment.id);
    expect((await view(m.user.id, m.investment.id)).body.maturity).toMatchObject({ state: "notice_sent", canRequest: true, amountDue: null });

    const { runMaturityPass } = await import("../../src/maturity/job");
    await runMaturityPass(new Date("2026-07-01T05:00:00Z"));
    expect((await view(m.user.id, m.investment.id)).body.maturity).toMatchObject({ state: "matured", amountDue: null, canRequest: true });

    await settle(m.maker, m.checker, m.investment.id);
    expect((await view(m.user.id, m.investment.id)).body.maturity).toMatchObject({ state: "settled", amountDue: "100000.00" });

    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "withdrawn" } });
    expect((await view(m.user.id, m.investment.id)).body.maturity.state).toBe("closed");
  });

  it("shows only the amount due: nothing of the buffer, the advance, a deduction or its reason", async () => {
    const buffered = await maturedInvestment({ scenario: "buffer" });
    const bufferAmount = (await returnFigures(buffered.investment.id)).buffer;
    await settle(buffered.maker, buffered.checker, buffered.investment.id);
    const advanced = await maturedInvestment({ scenario: "advance" });
    const advanceAmount = (await returnFigures(advanced.investment.id)).advance;
    const deduction = new Prisma.Decimal(advanceAmount).div(2).toFixed(2);
    const reason = "private-reason-the-investor-must-never-see-86420";
    await settle(advanced.maker, advanced.checker, advanced.investment.id, { advanceDeduction: deduction, reason });

    const one = await view(buffered.user.id, buffered.investment.id);
    const two = await view(advanced.user.id, advanced.investment.id);
    expect(one.body.maturity.amountDue).toBe("100000.00");
    expect(two.body.maturity.amountDue).toBe(new Prisma.Decimal("100000").minus(deduction).toFixed(2));
    for (const [res, secrets] of [[one, [bufferAmount]], [two, [advanceAmount, reason]]] as const) {
      const text = JSON.stringify(res.body);
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/buffer|advance|deduct|written|bricketx_|funding|reason/i);
    }
  });

  it("is the investor's own: someone else's investment, a draft, an unknown id and a wrong role are all alike", async () => {
    const m = await maturedInvestment({ scenario: "none", skipMaturing: true });
    const stranger = await createUser();
    expect((await view(stranger.user.id, m.investment.id)).status).toBe(404);
    expect((await view(m.user.id, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "draft" } });
    expect((await view(m.user.id, m.investment.id)).status).toBe(404);
    expect((await request(app).get(`/investments/${m.investment.id}/maturity`)).status).toBe(401);
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get(`/investments/${m.investment.id}/maturity`).set(admin.headers)).status).toBe(403);
    expect((await request(app).get("/investments/not-an-id/maturity").set(authHeaderFor(m.user.id))).status).toBe(422);
  });
});

describe("POST /investments/:id/maturity/request", () => {
  it("is refused until the notice has been sent or the investment has matured", async () => {
    const m = await maturedInvestment({ scenario: "none", skipMaturing: true });
    const early = await ask(m.user.id, m.investment.id, { option: "withdraw" });
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe("You can tell us what you would like to do once we have sent you this investment's maturity notice, or it has matured.");
    expect(await prisma.maturityRequest.count()).toBe(0);
  });

  it("records a request to withdraw, tells every admin and super admin in the app and by email, and audits ids only", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const superAdmin = await createAdminWith(["super_admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    await prisma.notification.deleteMany({});
    // Everyone who holds admin or super admin (the factory makes a few), and nobody else.
    const expected = (await prisma.userRole.findMany({ where: { roleKey: { in: ["admin", "super_admin"] } }, select: { userId: true } })).map((r) => r.userId);
    expect(expected).toContain(superAdmin.user.id);

    const note = "private-note-from-the-investor-31415";
    const res = await ask(m.user.id, m.investment.id, { option: "withdraw", note });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ alreadyOpen: false, request: { status: "requested", option: "withdraw", package: null, reinvestAmount: null, note } });

    const rows = await prisma.notification.findMany({ where: { type: "maturity.request_received" } });
    expect(rows.map((r) => [r.userId, r.channel]).sort()).toEqual(expected.flatMap((id) => [[id, "email"], [id, "in_app"]]).sort());
    expect(rows.some((r) => r.userId === finance.user.id || r.userId === m.user.id)).toBe(false);
    expect(rows.every((r) => JSON.stringify(r.payload) === JSON.stringify({ investmentId: m.investment.id }))).toBe(true);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "maturity_request_created", entityId: res.body.request.id } });
    expect(audit.actor).toBe(m.user.id);
    expect(String(audit.details)).not.toContain(note);

    // The admin's list shows it against the investment.
    const list = await request(app).get("/admin/maturity/investments").query({ state: "awaiting_settlement" }).set(finance.headers);
    expect(list.body.investments[0].request).toMatchObject({ id: res.body.request.id, status: "requested", option: "withdraw" });
  });

  it("a repeat while one is open returns it; two at the same moment make one; cancelling frees the investor to ask again", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const [a, b] = await Promise.all([ask(m.user.id, m.investment.id, { option: "withdraw" }), ask(m.user.id, m.investment.id, { option: "withdraw" })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.request.id).toBe(b.body.request.id);
    expect(await prisma.maturityRequest.count()).toBe(1);
    const again = await ask(m.user.id, m.investment.id, { option: "withdraw", note: "different" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ alreadyOpen: true, request: { id: a.body.request.id, note: null } });
    expect((await view(m.user.id, m.investment.id)).body.maturity.canRequest).toBe(false);

    const cancelled = await cancel(m.user.id, m.investment.id);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.request.status).toBe("cancelled");
    expect((await view(m.user.id, m.investment.id)).body.maturity).toMatchObject({ canRequest: true, request: { status: "cancelled" } });
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(409);
    const fresh = await ask(m.user.id, m.investment.id, { option: "withdraw" });
    expect(fresh.status).toBe(201);
    expect(fresh.body.request.id).not.toBe(a.body.request.id);
  });

  it("cannot be cancelled by the investor once an administrator has confirmed terms; it is not another investor's to cancel", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const pkg = await target();
    const made = await ask(m.user.id, m.investment.id, { option: "reinvest", reinvest: { packageId: pkg.id, payoutFrequency: await frequencyOf(pkg.id) } });
    expect(made.status).toBe(201);
    await prisma.maturityRequest.update({ where: { id: made.body.request.id }, data: { status: "plan_confirmed", planPackageId: pkg.id, planAmount: "100000.00", planPayoutFrequency: await frequencyOf(pkg.id), planConfirmedAt: new Date(), planConfirmedBy: m.checker.user.id } });
    const refused = await cancel(m.user.id, m.investment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain("tell us and we will change it");
    const stranger = await createUser();
    expect((await cancel(stranger.user.id, m.investment.id)).status).toBe(404);
    expect((await ask(stranger.user.id, m.investment.id, { option: "withdraw" })).status).toBe(404);
  });

  it("checks a reinvestment: any published package, the minimum, the tenure only for the Multi-Asset Fund, the payout frequency, and nothing is saved when refused", async () => {
    const m = await maturedInvestment({ scenario: "none" });
    const fixed = await target();
    const dynamic = await target({ dynamic: true });
    const premium = await target({ minInvestment: "200000.00" });
    const freq = await frequencyOf(fixed.id);
    const offered = await getPackagePayoutOptions(fixed.id);
    const notOffered = (["quarterly", "half_yearly", "yearly"] as const).find((f) => !offered.includes(f))!;
    const refusals: [string, Record<string, unknown>, number][] = [
      ["withdraw with reinvest details", { option: "withdraw", reinvest: { packageId: fixed.id, payoutFrequency: freq } }, 422],
      ["reinvest with no package", { option: "reinvest" }, 422],
      ["partial with no amount", { option: "partial", reinvest: { packageId: fixed.id, payoutFrequency: freq } }, 422],
      ["partial below $50,000", { option: "partial", reinvest: { packageId: fixed.id, amount: "49999.99", payoutFrequency: freq } }, 422],
      ["partial that is everything", { option: "partial", reinvest: { packageId: fixed.id, amount: "100000.00", payoutFrequency: freq } }, 422],
      ["reinvest-all with an amount", { option: "reinvest", reinvest: { packageId: fixed.id, amount: "60000.00", payoutFrequency: freq } }, 422],
      ["a tenure on a fixed package", { option: "reinvest", reinvest: { packageId: fixed.id, chosenTenureYears: 2, payoutFrequency: freq } }, 422],
      ["no tenure on the Multi-Asset Fund", { option: "reinvest", reinvest: { packageId: dynamic.id, payoutFrequency: await frequencyOf(dynamic.id) } }, 422],
      ["a package whose own minimum is higher than there is", { option: "reinvest", reinvest: { packageId: premium.id, payoutFrequency: await frequencyOf(premium.id) } }, 422],
      ["a package that does not exist", { option: "reinvest", reinvest: { packageId: "00000000-0000-4000-8000-000000000000", payoutFrequency: freq } }, 404],
      ["a payout frequency the package does not offer", { option: "reinvest", reinvest: { packageId: fixed.id, payoutFrequency: notOffered } }, 422],
      ["a stray field", { option: "withdraw", surprise: true }, 422],
      ["an unknown option", { option: "keep" }, 422],
    ];
    for (const [label, body, status] of refusals) expect({ label, status: (await ask(m.user.id, m.investment.id, body)).status }).toEqual({ label, status });
    expect(await prisma.maturityRequest.count()).toBe(0);

    // A draft package is a 404 like everywhere else.
    const draft = await prisma.package.update({ where: { id: fixed.id }, data: { status: "draft" } });
    expect((await ask(m.user.id, m.investment.id, { option: "reinvest", reinvest: { packageId: draft.id, payoutFrequency: freq } })).status).toBe(404);
    await prisma.package.update({ where: { id: fixed.id }, data: { status: "published" } });

    const ok = await ask(m.user.id, m.investment.id, { option: "partial", reinvest: { packageId: fixed.id, amount: "60000.00", payoutFrequency: freq } });
    expect(ok.status).toBe(201);
    expect(ok.body.request).toMatchObject({ option: "partial", package: { id: fixed.id, name: "Target package" }, reinvestAmount: "60000.00", payoutFrequency: freq });
    await cancel(m.user.id, m.investment.id);
    const dyn = await ask(m.user.id, m.investment.id, { option: "reinvest", reinvest: { packageId: dynamic.id, chosenTenureYears: 3, payoutFrequency: await frequencyOf(dynamic.id) } });
    expect(dyn.status).toBe(201);
    expect(dyn.body.request).toMatchObject({ option: "reinvest", chosenTenureYears: 3, reinvestAmount: null });
  });

  it("after settlement the amounts are checked against the amount due, not the principal", async () => {
    const m = await maturedInvestment({ scenario: "advance" });
    const advance = (await returnFigures(m.investment.id)).advance;
    const deduction = new Prisma.Decimal(advance).toFixed(2);
    await settle(m.maker, m.checker, m.investment.id, { advanceDeduction: deduction, reason: "Recovering it from the principal" });
    const due = new Prisma.Decimal("100000").minus(deduction);
    const pkg = await target();
    const freq = await frequencyOf(pkg.id);
    expect((await ask(m.user.id, m.investment.id, { option: "partial", reinvest: { packageId: pkg.id, amount: due.toFixed(2), payoutFrequency: freq } })).status).toBe(422);
    expect((await ask(m.user.id, m.investment.id, { option: "partial", reinvest: { packageId: pkg.id, amount: due.minus("1").toFixed(2), payoutFrequency: freq } })).status).toBe(201);
  });
});
