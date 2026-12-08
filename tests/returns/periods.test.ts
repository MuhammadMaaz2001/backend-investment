import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { accrualJobId, getProfitAccrualQueue } from "../../src/jobs/profitAccrual";
import { createAdminWith, approveRequest, rejectRequest } from "../factories/refunds";
import { Q1, Q2, Q3, createActiveFor, createReturnsPackage, periodApi, periodBody, twoAdmins } from "../factories/returns";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";

// Profit periods: drafting, previewing, raising for publication and publishing through the approvals framework.

const today = () => new Date().toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

async function setup() {
  const { pkg } = await createReturnsPackage();
  const inv = await createActiveFor(pkg.id, { start: "2025-06-01" });
  return { pkg, inv, ...(await twoAdmins()) };
}

describe("drafting a period", () => {
  it("creates a draft with the package's default share, 4-place annual rate, and an audit entry", async () => {
    const { pkg, maker } = await setup();
    const res = await periodApi.create(maker, periodBody(pkg.id, Q1, "12.5"));
    expect(res.status).toBe(201);
    expect(res.body.period).toMatchObject({ status: "draft", rateAnnual: "12.5000", investorSharePct: "70.00", packageDefaultSharePct: "70.00", splitReason: null, periodStart: "2026-01-01", periodEnd: "2026-03-31", package: { id: pkg.id }, createdBy: { id: maker.user.id } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "profit_period_created", entityId: res.body.period.id } });
    expect(audit.actor).toBe(maker.user.id);
  });

  it("accepts a negative rate down to -100 and refuses anything below, and a share outside 0-100", async () => {
    const { pkg, maker } = await setup();
    expect((await periodApi.create(maker, periodBody(pkg.id, Q1, "-100"))).status).toBe(201);
    for (const [window, rate] of [[Q2, "-100.0001"], [Q2, "-101"], [Q2, "1000"], [Q2, "abc"], [Q2, "1.23456"]] as const) {
      expect((await periodApi.create(maker, periodBody(pkg.id, window, rate))).status, rate).toBe(422);
    }
    for (const share of ["100.01", "-1", "abc"]) expect((await periodApi.create(maker, periodBody(pkg.id, Q2, "5", { investorSharePct: share, splitReason: "x" }))).status, share).toBe(422);
    expect((await periodApi.create(maker, periodBody(pkg.id, Q2, "5", { investorSharePct: "0", splitReason: "Nothing paid this period" }))).status).toBe(201);
    expect(await prisma.profitPeriod.count()).toBe(2);
  });

  it("a share that is not the package default needs a reason; the default needs none", async () => {
    const { pkg, maker } = await setup();
    const noReason = await periodApi.create(maker, periodBody(pkg.id, Q1, "5", { investorSharePct: "60" }));
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body)).toMatch(/is not the package's default \(70.00%\), so a reason is required/);
    const ok = await periodApi.create(maker, periodBody(pkg.id, Q1, "5", { investorSharePct: "60", splitReason: "Agreed with the SPV for this quarter" }));
    expect(ok.body.period).toMatchObject({ investorSharePct: "60.00", splitReason: "Agreed with the SPV for this quarter" });
    // the default again: any reason is dropped
    const dflt = await periodApi.create(maker, periodBody(pkg.id, Q2, "5", { investorSharePct: "70", splitReason: "ignored" }));
    expect(dflt.body.period.splitReason).toBeNull();
    // the package's default changes: 60 is now the default and needs no reason
    await prisma.package.update({ where: { id: pkg.id }, data: { defaultInvestorSharePct: "60" } });
    const q3 = await periodApi.create(maker, periodBody(pkg.id, Q3, "5", { investorSharePct: "60" }));
    expect(q3.status).toBe(201);
    expect(q3.body.period.packageDefaultSharePct).toBe("60.00");
    // a reason is also checked in the database
    await expect(prisma.$executeRaw`UPDATE profit_periods SET split_reason = NULL, investor_share_pct = 50 WHERE id = ${q3.body.period.id}::uuid`).rejects.toThrow(/profit_periods_reason_chk/);
  });

  it("refuses an end before the start, dates that are not real, and an unknown package", async () => {
    const { pkg, maker } = await setup();
    expect((await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-03-31", periodEnd: "2026-01-01" }, "5"))).status).toBe(422);
    expect((await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-02-30", periodEnd: "2026-03-31" }, "5"))).status).toBe(422);
    expect((await periodApi.create(maker, periodBody(pkg.id, { periodStart: "01/01/2026", periodEnd: "2026-03-31" }, "5"))).status).toBe(422);
    expect((await periodApi.create(maker, periodBody("6f1f2f8e-0000-4000-8000-000000000000", Q1, "5"))).status).toBe(404);
  });

  it("two live periods of one package cannot overlap by a single day; adjacent ones and another package's can", async () => {
    const { pkg, maker } = await setup();
    const other = await createReturnsPackage();
    const q1 = await periodApi.create(maker, periodBody(pkg.id, Q1, "5"));
    expect(q1.status).toBe(201);
    const clash = await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-03-31", periodEnd: "2026-06-30" }, "5"));
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toMatch(/already has a period from 1 January 2026 to 31 March 2026/);
    expect((await periodApi.create(maker, periodBody(pkg.id, Q2, "5"))).status).toBe(201); // starts the next day
    expect((await periodApi.create(maker, periodBody(other.pkg.id, Q1, "5"))).status).toBe(201);
    // editing a period onto another is refused too, and the database refuses a raw insert
    const q3 = await periodApi.create(maker, periodBody(pkg.id, Q3, "5"));
    expect((await periodApi.update(maker, q3.body.period.id, { periodStart: "2026-06-30" })).status).toBe(409);
    await expect(
      prisma.$executeRaw`INSERT INTO profit_periods (id, package_id, period_start, period_end, rate_annual, investor_share_pct, package_default_share_pct, status, created_by, created_at, updated_at)
        VALUES (gen_random_uuid(), ${pkg.id}::uuid, '2026-02-01', '2026-02-10', 5, 70, 70, 'draft', ${maker.user.id}::uuid, now(), now())`,
    ).rejects.toThrow(/profit_periods_no_overlap/);
  });

  it("a draft can be edited and deleted, and each is audited with what changed", async () => {
    const { pkg, maker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "5"))).body.period.id;
    const edited = await periodApi.update(maker, id, { rateAnnual: "7.25", periodEnd: "2026-03-30" });
    expect(edited.body.period).toMatchObject({ rateAnnual: "7.2500", periodEnd: "2026-03-30" });
    expect((await periodApi.update(maker, id, {})).status).toBe(422);
    const audit = JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "profit_period_updated", entityId: id } })).details as string);
    expect(audit.from.rateAnnual).toBe("5.0000");
    expect(audit.to.rateAnnual).toBe("7.2500");
    expect((await periodApi.remove(maker, id)).status).toBe(204);
    expect(await prisma.profitPeriod.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "profit_period_deleted", entityId: id } })).toBe(1);
    expect((await periodApi.get(maker, id)).status).toBe(404);
  });

  it("lists with filters and shows a read-only terms summary to a finance admin", async () => {
    const { pkg, maker } = await setup();
    const other = await createReturnsPackage();
    await periodApi.create(maker, periodBody(pkg.id, Q1, "5"));
    await periodApi.create(maker, periodBody(other.pkg.id, Q1, "5"));
    expect((await periodApi.list(maker)).body.total).toBe(2);
    expect((await periodApi.list(maker, { packageId: pkg.id })).body.periods).toHaveLength(1);
    expect((await periodApi.list(maker, { status: "published" })).body.total).toBe(0);
    const id = (await periodApi.list(maker, { packageId: pkg.id })).body.periods[0].id;
    const detail = await periodApi.get(maker, id);
    expect(detail.status).toBe(200);
    expect(detail.body.terms).toMatchObject({ packageId: pkg.id, defaultInvestorSharePct: "70.00", roiMin: "14.00", roiMax: "17.00", roiTiers: [] });
    expect(detail.body.distributionCount).toBe(0);
  });
});

describe("who may use the endpoints", () => {
  it("only finance_admin, admin and super_admin: compliance admins, investors and the unauthenticated are refused on every route", async () => {
    const { pkg, maker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "5"))).body.period.id;
    const calls = (h: Record<string, string> | null) => {
      const r = (req: request.Test) => (h ? req.set(h) : req);
      return [
        r(request(app).get("/admin/profit-periods")),
        r(request(app).post("/admin/profit-periods").send(periodBody(pkg.id, Q3, "5"))),
        r(request(app).get(`/admin/profit-periods/${id}`)),
        r(request(app).patch(`/admin/profit-periods/${id}`).send({ rateAnnual: "6" })),
        r(request(app).delete(`/admin/profit-periods/${id}`)),
        r(request(app).get(`/admin/profit-periods/${id}/preview`)),
        r(request(app).post(`/admin/profit-periods/${id}/raise`).send({})),
        r(request(app).post(`/admin/profit-periods/${id}/reverse`).send({ reason: "because reasons" })),
        r(request(app).get("/admin/returns/balances-check")),
      ];
    };
    for (const roles of [["compliance_admin"], ["investor"], ["agent"]]) {
      const { user } = await createUser();
      const results = await Promise.all(calls(authHeaderFor(user.id, { roles })));
      expect(results.map((x) => x.status), roles.join()).toEqual(Array(9).fill(403));
    }
    expect((await Promise.all(calls(null))).map((x) => x.status)).toEqual(Array(9).fill(401));
    expect(await prisma.profitPeriod.count()).toBe(1); // nothing was created, changed or deleted
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const admin = await createAdminWith(roles);
      expect((await periodApi.list(admin)).status, roles.join()).toBe(200);
    }
  });
});

describe("the preview", () => {
  it("lists every investment in scope with days, gross, shares, floor, cap, credited, movements and balances, plus totals", async () => {
    const { pkg, inv, maker } = await setup();
    const late = await createActiveFor(pkg.id, { start: "2026-03-01", principal: "50000.00", fullName: "Bola Adeyemi" }); // 31 of 90 days
    await createActiveFor(pkg.id, { start: "2026-04-01" }); // activated after the period: not in it
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "30"))).body.period.id;
    const res = await periodApi.preview(maker, id);
    expect(res.status).toBe(200);
    const preview = res.body.preview;
    expect(preview.source).toBe("calculated");
    expect(preview.daysInPeriod).toBe(90);
    expect(preview.rows).toHaveLength(2);
    const full = preview.rows.find((r: { investmentId: string }) => r.investmentId === inv.investment.id);
    const part = preview.rows.find((r: { investmentId: string }) => r.investmentId === late.investment.id);
    expect(full).toMatchObject({ daysActive: 90, daysInPeriod: 90, principal: "100000.00", roiMinAnnual: "14.00", roiMaxAnnual: "17.00", outcome: "above_cap", bufferBefore: "0.00", advanceBefore: "0.00" });
    expect(part.daysActive).toBe(31);
    // gross = principal x rate x days / 365, rounded once
    expect(full.grossAmount).toBe("7397.26"); // 100000 x 30% x 90/365
    expect(part.grossAmount).toBe("1273.97"); // 50000 x 30% x 31/365
    expect(Number(preview.totals.creditedAmount)).toBeCloseTo(Number(full.creditedAmount) + Number(part.creditedAmount), 2);
    expect(preview.totals.investments).toBe(2);
    expect(preview.totals.byOutcome).toEqual({ above_cap: 2 });
    expect(preview.unresolved).toEqual([]);
    expect(preview.warnings).toEqual([]);
    expect(preview).toMatchObject({ blockers: [], canRaise: true });
    // a period that has not ended is a blocker, not a warning (more in period-blockers.test.ts)
    const future = await periodApi.create(maker, periodBody(pkg.id, { periodStart: Q3.periodEnd, periodEnd: tomorrow() }, "5"));
    const futurePreview = (await periodApi.preview(maker, future.body.period.id)).body.preview;
    expect(futurePreview.canRaise).toBe(false);
    expect(futurePreview.blockers.find((b: { code: string }) => b.code === "period_not_ended")?.message).toMatch(/has not ended yet/);
  });

  it("totals what the company would advance, split into its two parts", async () => {
    const { pkg, maker } = await setup();
    await createActiveFor(pkg.id, { start: "2025-06-01", fullName: "Bola Adeyemi" });
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "-8"))).body.period.id;
    const t = (await periodApi.preview(maker, id)).body.preview.totals;
    expect(t.byOutcome).toEqual({ loss: 2 });
    expect(Number(t.advanceAdded)).toBeCloseTo(Number(t.advanceFloorPart) + Number(t.advanceLossPart), 2);
    expect(Number(t.advanceLossPart)).toBeGreaterThan(0);
    expect(t.bricketxFundingNet).toBe(t.advanceAdded);
  });

  it("warns of a gap since the previous period", async () => {
    const { pkg, maker, checker } = await setup();
    const { publishPeriod } = await import("../factories/returns");
    await publishPeriod(maker, checker, pkg.id, Q1, "20");
    const q3 = await periodApi.create(maker, periodBody(pkg.id, Q3, "20"));
    const warnings = (await periodApi.preview(maker, q3.body.period.id)).body.preview.warnings.join(" ");
    expect(warnings).toMatch(/gap of 91 days between the previous period \(ending 31 March 2026\)/);
  });
});

describe("raising a period for publication", () => {
  it("is refused until the period has ended, with a plain message", async () => {
    const { pkg, maker } = await setup();
    const created = await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-07-01", periodEnd: today() }, "5"));
    const res = await periodApi.raise(maker, created.body.period.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PERIOD_NOT_READY");
    expect(res.body.error.message).toMatch(/has not ended yet/);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: created.body.period.id } })).status).toBe("draft");
  });

  it("is refused while an earlier period of the package is still a draft, and goes through once it is deleted", async () => {
    const { pkg, maker } = await setup();
    const q1 = await periodApi.create(maker, periodBody(pkg.id, Q1, "20"));
    const q2 = await periodApi.create(maker, periodBody(pkg.id, Q2, "20"));
    const res = await periodApi.raise(maker, q2.body.period.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/earlier period of this package \(1 January 2026 to 31 March 2026\) has not been published yet/);
    await periodApi.remove(maker, q1.body.period.id);
    expect((await periodApi.raise(maker, q2.body.period.id)).status).toBe(201);
  });

  it("is refused when no investment was active, and while an investment has no ROI range on record", async () => {
    const { pkg, maker } = await createReturnsPackage().then(async (p) => ({ ...p, maker: (await twoAdmins()).maker }));
    const empty = await periodApi.create(maker, periodBody(pkg.id, Q1, "20"));
    expect((await periodApi.raise(maker, empty.body.period.id)).body.error.message).toMatch(/nothing to publish/);

    const bare = await createActiveFor(pkg.id, { start: "2025-06-01", roi: null });
    const res = await periodApi.raise(maker, empty.body.period.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain(bare.investment.internalRef);
    expect(res.body.error.message).toMatch(/no ROI range on record/);
    const preview = (await periodApi.preview(maker, empty.body.period.id)).body.preview;
    expect(preview.unresolved).toEqual([expect.objectContaining({ investmentId: bare.investment.id })]);
    expect(preview.rows).toEqual([]);
  });

  it("locks the draft while it waits, links the request, notifies the approvers (not the maker), and is audited", async () => {
    const { pkg, maker, checker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(maker, id, { remarks: "Q1 figures from the finance report" });
    expect(raised.status).toBe(201);
    expect(raised.body.period).toMatchObject({ status: "pending_approval", approvalRequestId: raised.body.approvalRequest.id });
    expect(raised.body.approvalRequest).toMatchObject({ status: "pending", directBySuperAdmin: false });
    expect((await periodApi.update(maker, id, { rateAnnual: "9" })).status).toBe(409);
    expect((await periodApi.remove(maker, id)).status).toBe(409);
    expect((await periodApi.raise(maker, id)).status).toBe(409);
    expect(await prisma.notification.count({ where: { channel: "email", userId: checker.user.id, type: "approvals.request_raised" } })).toBe(1);
    expect(await prisma.notification.count({ where: { channel: "email", userId: maker.user.id, type: "approvals.request_raised" } })).toBe(0);
    const audit = JSON.parse((await prisma.auditLog.findFirstOrThrow({ where: { action: "profit_period_raised", entityId: id } })).details as string);
    expect(audit).toMatchObject({ requestId: raised.body.approvalRequest.id, investments: 1 });
    // the request carries who it is about: the package
    const approval = await request(app).get(`/admin/approvals/${raised.body.approvalRequest.id}`).set(checker.headers);
    expect(approval.body.approvalRequest).toMatchObject({ entityType: "profit_period", action: "publish", subject: { packageName: pkg.name } });
    expect(approval.body.description.totals.investments).toBe(1);
  });
});

describe("approving", () => {
  it("another admin approves: the period is published, who and when are recorded, and the accrual job is queued once it has committed", async () => {
    const { pkg, maker, checker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(maker, id);
    expect(await getProfitAccrualQueue().getJob(accrualJobId(id))).toBeUndefined(); // raising queues nothing
    const approved = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(approved.status).toBe(200);
    const period = await prisma.profitPeriod.findUniqueOrThrow({ where: { id } });
    expect(period).toMatchObject({ status: "published", publishedBy: checker.user.id });
    expect(period.publishedAt).not.toBeNull();
    expect(period.accrualCompletedAt).toBeNull(); // the job has not run yet
    const job = await getProfitAccrualQueue().getJob(accrualJobId(id));
    expect(job?.data).toEqual({ periodId: id });
    expect(await prisma.auditLog.count({ where: { action: "profit_period_published", entityId: id } })).toBe(1);
    expect(await prisma.notification.count({ where: { channel: "in_app", userId: maker.user.id, type: "approvals.request_approved" } })).toBe(1); // the bell (not emailed)
    // nothing has been accrued by approving
    expect(await prisma.distribution.count()).toBe(0);
  });

  it("the maker can never approve their own request, whatever their roles; a finance admin cannot approve at all", async () => {
    const { pkg } = await setup();
    const adminMaker = await createAdminWith(["admin"]);
    const id = (await periodApi.create(adminMaker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(adminMaker, id);
    const self = await approveRequest(adminMaker, raised.body.approvalRequest.id);
    expect(self.status).toBe(403);
    expect(self.body.error.message).toMatch(/maker of a request can never decide on it/);
    const finance = await createAdminWith(["finance_admin"]);
    expect((await approveRequest(finance, raised.body.approvalRequest.id)).status).toBe(403);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id } })).status).toBe("pending_approval");
    expect((await approveRequest(await createAdminWith(["admin"]), raised.body.approvalRequest.id)).status).toBe(200);
  });

  it("the super admin's raise is executed at once, with no second person, and the others are told for information", async () => {
    const { pkg, checker } = await setup();
    const sup = await createAdminWith(["super_admin"]);
    const id = (await periodApi.create(sup, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(sup, id);
    expect(raised.status).toBe(201);
    expect(raised.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(raised.body.period).toMatchObject({ status: "published", publishedBy: { id: sup.user.id } });
    expect(await getProfitAccrualQueue().getJob(accrualJobId(id))).toBeDefined(); // queued after the raise committed
    expect(await prisma.notification.count({ where: { channel: "email", userId: checker.user.id, type: "approvals.done_by_super_admin" } })).toBe(1);
  });

  it("a period edited, or an investment changed, between raise and approval cannot be approved (the fingerprint covers the preview)", async () => {
    const { pkg, inv, maker, checker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(maker, id);
    await prisma.investment.update({ where: { id: inv.investment.id }, data: { principal: "100000.01" } });
    const res = await approveRequest(checker, raised.body.approvalRequest.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/changed since it was raised/);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id } })).status).toBe("pending_approval");

    // the same for the period's own inputs
    const second = await setup();
    const id2 = (await periodApi.create(second.maker, periodBody(second.pkg.id, Q1, "20"))).body.period.id;
    const raised2 = await periodApi.raise(second.maker, id2);
    await prisma.profitPeriod.update({ where: { id: id2 }, data: { rateAnnual: "21" } });
    expect((await approveRequest(second.checker, raised2.body.approvalRequest.id)).status).toBe(409);
  });

  it("the super admin's direct path re-checks everything too: a failing precondition refuses the raise and leaves the draft", async () => {
    const { pkg } = await setup();
    const sup = await createAdminWith(["super_admin"]);
    const early = (await periodApi.create(sup, periodBody(pkg.id, Q2, "20"))).body.period.id;
    await periodApi.create(sup, periodBody(pkg.id, Q1, "20")); // an earlier draft
    expect((await periodApi.raise(sup, early)).status).toBe(409);
    expect((await prisma.profitPeriod.findUniqueOrThrow({ where: { id: early } })).status).toBe("draft");
  });
});

describe("withdrawing and rejecting", () => {
  it("the maker withdraws a request: the period is a draft again and can be edited", async () => {
    const { pkg, maker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(maker, id);
    const res = await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(maker.headers).send({ reason: "Wrong rate" });
    expect(res.status).toBe(200);
    expect(await prisma.profitPeriod.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "draft", approvalRequestId: null });
    expect((await periodApi.update(maker, id, { rateAnnual: "9" })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "profit_period_withdrawn", entityId: id } })).toBe(1);
  });

  it("a rejected request sends the period back to a draft (settled the next time it is read), editable and raisable again", async () => {
    const { pkg, maker, checker } = await setup();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const raised = await periodApi.raise(maker, id);
    expect((await rejectRequest(checker, raised.body.approvalRequest.id, "The rate is not the finance report's")).status).toBe(200);
    expect((await periodApi.get(maker, id)).body.period).toMatchObject({ status: "draft", approvalRequestId: null });
    expect((await periodApi.update(maker, id, { rateAnnual: "19" })).status).toBe(200);
    const again = await periodApi.raise(maker, id);
    expect(again.status).toBe(201);
    expect((await approveRequest(checker, again.body.approvalRequest.id)).status).toBe(200);
  });
});
