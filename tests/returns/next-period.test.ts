import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { latestPassedQuarterEnd, quarterEndOf, windowLabel } from "../../src/returns/nextPeriod";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { Q1, Q3, createActiveFor, createReturnsPackage, periodApi, periodBody, publishAndAccrue, twoAdmins } from "../factories/returns";

// GET /admin/profit-periods/next suggests a package's next period: from the day after its latest published or waiting period (or the earliest start
// date of an investment) to the latest quarter end that has passed. A suggestion marked ready is drafted and raised here, to hold that its dates pass
// every rule the raise applies. Only Date is moved (to 19 October 2026 unless a test says otherwise); admins are made after, so their tokens are fresh.

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const setToday = (s: string) => vi.setSystemTime(new Date(`${s}T10:00:00Z`));
const nextFor = (admin: TestAdmin, packageId: string) => request(app).get("/admin/profit-periods/next").query({ packageId }).set(admin.headers);

/** Drafts the suggestion and raises it: both must go through. */
async function draftAndRaise(maker: TestAdmin, packageId: string, window: { firstDay: string; lastDay: string }) {
  const created = await periodApi.create(maker, periodBody(packageId, { periodStart: window.firstDay, periodEnd: window.lastDay }, "12"));
  expect(created.status).toBe(201);
  const preview = (await periodApi.preview(maker, created.body.period.id)).body.preview;
  expect(preview).toMatchObject({ blockers: [], canRaise: true });
  expect((await periodApi.raise(maker, created.body.period.id)).status).toBe(201);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setToday("2026-10-19");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the quarter arithmetic", () => {
  it("the latest passed quarter end is the day before today's quarter began", () => {
    expect(latestPassedQuarterEnd(d("2026-10-19"))).toEqual(d("2026-09-30"));
    expect(latestPassedQuarterEnd(d("2026-10-01"))).toEqual(d("2026-09-30"));
    expect(latestPassedQuarterEnd(d("2026-09-30"))).toEqual(d("2026-06-30")); // a quarter's last day has not passed on that day
    expect(latestPassedQuarterEnd(d("2026-01-15"))).toEqual(d("2025-12-31"));
    expect(latestPassedQuarterEnd(d("2026-04-01"))).toEqual(d("2026-03-31"));
  });

  it("the quarter end of a date, and the label of a window", () => {
    expect(quarterEndOf(d("2026-02-28"))).toEqual(d("2026-03-31"));
    expect(quarterEndOf(d("2026-08-16"))).toEqual(d("2026-09-30"));
    expect(quarterEndOf(d("2026-12-31"))).toEqual(d("2026-12-31"));
    expect(windowLabel(d("2026-07-01"), d("2026-09-30"))).toBe("Q3 2026");
    expect(windowLabel(d("2026-08-16"), d("2026-09-30"))).toBe("Q3 2026");
    expect(windowLabel(d("2026-04-01"), d("2026-09-30"))).toBe("Q2–Q3 2026");
    expect(windowLabel(d("2025-10-01"), d("2026-03-31"))).toBe("Q4 2025 – Q1 2026");
  });
});

describe("GET /admin/profit-periods/next", () => {
  it("no periods yet: from the earliest start date of an active investment to the latest passed quarter end, and it can be raised", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2026-02-10" });
    await createActiveFor(pkg.id, { start: "2025-06-12", fullName: "Lina Haddad" });
    // Not activated: does not count.
    const investor = await createApprovedInvestor({ fullName: "Tomas Varga" });
    const draft = await createTestInvestment({ investorId: investor.investorProfile.id, packageId: pkg.id, principal: "100000.00", status: "draft" });
    await prisma.investment.update({ where: { id: draft.id }, data: { startDate: d("2024-01-01"), maturityDate: d("2027-01-01") } });

    const { maker } = await twoAdmins();
    const res = await nextFor(maker, pkg.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      packageId: pkg.id,
      ready: true,
      firstDay: "2025-06-12",
      lastDay: "2026-09-30",
      label: "Q2 2025 – Q3 2026",
      previousPeriod: null,
      reason: null,
      nextQuarterEnd: null,
    });
    await draftAndRaise(maker, pkg.id, res.body);
  });

  it("after a published period: the day after it, and a period waiting for approval counts as the latest", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const q1 = await publishAndAccrue(maker, checker, pkg.id, Q1, "20");

    const res = await nextFor(maker, pkg.id);
    expect(res.body).toMatchObject({
      ready: true,
      firstDay: "2026-04-01",
      lastDay: "2026-09-30",
      label: "Q2–Q3 2026",
      previousPeriod: { id: q1.periodId, periodStart: "2026-01-01", periodEnd: "2026-03-31", status: "published" },
      reason: null,
    });
    await draftAndRaise(maker, pkg.id, { firstDay: "2026-04-01", lastDay: "2026-06-30" }); // now waiting for approval

    const after = await nextFor(maker, pkg.id);
    expect(after.body).toMatchObject({ ready: true, firstDay: "2026-07-01", lastDay: "2026-09-30", label: "Q3 2026", previousPeriod: { periodEnd: "2026-06-30", status: "pending_approval" } });
  });

  it("a gap mid-quarter: a period that ended mid-quarter is followed to the quarter's end", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, { periodStart: "2026-01-01", periodEnd: "2026-08-15" }, "20");

    const res = await nextFor(maker, pkg.id);
    expect(res.body).toMatchObject({ ready: true, firstDay: "2026-08-16", lastDay: "2026-09-30", label: "Q3 2026", nextQuarterEnd: null });
    await draftAndRaise(maker, pkg.id, res.body);
  });

  it("a draft already covering the dates: not ready (period_overlap), the window still shown", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "20");
    await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-04-01", periodEnd: "2026-06-30" }, "15"));

    const res = await nextFor(maker, pkg.id);
    expect(res.body).toMatchObject({ ready: false, firstDay: "2026-04-01", lastDay: "2026-09-30", label: "Q2–Q3 2026", nextQuarterEnd: null, reason: { code: "period_overlap" } });
    expect(res.body.reason.message).toContain("1 April 2026 to 30 June 2026");
  });

  it("nothing ended yet: not ready (period_not_ended) with the quarter end to wait for", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, { periodStart: "2025-06-01", periodEnd: Q3.periodEnd }, "20");

    const res = await nextFor(maker, pkg.id);
    expect(res.body).toMatchObject({
      ready: false,
      firstDay: "2026-10-01",
      lastDay: null,
      label: null,
      previousPeriod: { periodEnd: "2026-09-30" },
      reason: { code: "period_not_ended" },
      nextQuarterEnd: "2026-12-31",
    });
    expect(res.body.reason.message).toContain("31 December 2026");

    // The same for a first investment that started this quarter.
    const { pkg: fresh } = await createReturnsPackage();
    await createActiveFor(fresh.id, { start: "2026-10-05" });
    expect((await nextFor(maker, fresh.id)).body).toMatchObject({ ready: false, firstDay: "2026-10-05", lastDay: null, reason: { code: "period_not_ended" }, nextQuarterEnd: "2026-12-31" });
  });

  it("on a quarter's last day that quarter has not ended; the day after it has", async () => {
    setToday("2026-09-30");
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2026-07-01" });
    const { maker } = await twoAdmins();
    expect((await nextFor(maker, pkg.id)).body).toMatchObject({ ready: false, reason: { code: "period_not_ended" }, nextQuarterEnd: "2026-09-30" });

    setToday("2026-10-01");
    const admin = await createAdminWith(["finance_admin"]);
    const res = await nextFor(admin, pkg.id);
    expect(res.body).toMatchObject({ ready: true, firstDay: "2026-07-01", lastDay: "2026-09-30", label: "Q3 2026" });
    await draftAndRaise(admin, pkg.id, res.body);
  });

  it("no investments: not ready (no_active_investment), with no first day, and the same once every investment has stopped earning", async () => {
    const { pkg } = await createReturnsPackage();
    const { maker, checker } = await twoAdmins();
    const res = await nextFor(maker, pkg.id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      packageId: pkg.id,
      ready: false,
      firstDay: null,
      lastDay: null,
      label: null,
      previousPeriod: null,
      reason: { code: "no_active_investment", message: expect.any(String) },
      nextQuarterEnd: "2026-12-31",
    });

    // Its only investment matured on 1 April 2026 (its last earning day 31 March), and Q1 has been published.
    const { pkg: done } = await createReturnsPackage();
    await createActiveFor(done.id, { start: "2025-06-01", maturity: "2026-04-01" });
    await publishAndAccrue(maker, checker, done.id, { periodStart: "2025-06-01", periodEnd: Q1.periodEnd }, "20");
    expect((await nextFor(maker, done.id)).body).toMatchObject({ ready: false, firstDay: "2026-04-01", lastDay: null, reason: { code: "no_active_investment" }, nextQuarterEnd: "2026-12-31" });
  });

  it("refuses an unknown package (404), a missing or malformed id (422), and anyone who cannot draft a period (403)", async () => {
    const { maker } = await twoAdmins();
    expect((await nextFor(maker, "00000000-0000-4000-8000-000000000001")).status).toBe(404);
    expect((await request(app).get("/admin/profit-periods/next").set(maker.headers)).status).toBe(422);
    expect((await request(app).get("/admin/profit-periods/next").query({ packageId: "abc" }).set(maker.headers)).status).toBe(422);

    const { pkg } = await createReturnsPackage();
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await nextFor(compliance, pkg.id)).status).toBe(403);
    const investor = await createApprovedInvestor();
    expect((await request(app).get("/admin/profit-periods/next").query({ packageId: pkg.id }).set(authHeaderFor(investor.user.id))).status).toBe(403);
  });
});
