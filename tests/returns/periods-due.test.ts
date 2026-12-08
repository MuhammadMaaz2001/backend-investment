import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runProfitPeriodsDueCheck } from "../../src/returns/periodsDue";
import { renderNotificationEmail } from "../../src/notifications/templates";
import { inAppCopyFor } from "../../src/notifications/inApp";
import { env } from "../../src/config/env";
import { createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { Q1, Q3, createActiveFor, createReturnsPackage, periodApi, periodBody, publishAndAccrue, twoAdmins } from "../factories/returns";

// Profit periods due (returns/periodsDue.ts): a package is due exactly when GET /admin/profit-periods/next marks its suggestion ready.
// The list and the dashboard count read it; the daily check tells the payments admins once when a package is first due for a window
// and reminds them once seven days later, never more. Only Date is moved; admins are made after it, so their tokens are fresh.

const setNow = (iso: string) => vi.setSystemTime(new Date(iso));
const dueFor = (admin: TestAdmin) => request(app).get("/admin/profit-periods/due").set(admin.headers);
const nextFor = (admin: TestAdmin, packageId: string) => request(app).get("/admin/profit-periods/next").query({ packageId }).set(admin.headers);
const DUE = "returns.profit_periods_due";
const REMINDER = "returns.profit_periods_due_reminder";
const noticesOf = (type: string) => prisma.notification.findMany({ where: { type }, orderBy: [{ userId: "asc" }, { channel: "asc" }] });

async function raise(maker: TestAdmin, packageId: string, window: { periodStart: string; periodEnd: string }) {
  const created = await periodApi.create(maker, periodBody(packageId, window, "12"));
  expect(created.status).toBe(201);
  const raised = await periodApi.raise(maker, created.body.period.id);
  expect(raised.status).toBe(201);
  return raised.body.approvalRequest.id as string;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow("2026-10-19T10:00:00Z");
});
afterEach(() => {
  vi.useRealTimers();
});

describe("GET /admin/profit-periods/due", () => {
  it("lists exactly the packages whose next period is ready, by name, as /next sees them", async () => {
    const { pkg: none } = await createReturnsPackage({ name: "A no periods" });
    await createActiveFor(none.id, { start: "2025-06-01" });
    const { pkg: covered } = await createReturnsPackage({ name: "B covered" });
    await createActiveFor(covered.id, { start: "2025-06-01" });
    const { pkg: drafted } = await createReturnsPackage({ name: "C drafted" });
    await createActiveFor(drafted.id, { start: "2025-06-01" });
    const { pkg: waiting } = await createReturnsPackage({ name: "D waiting" });
    await createActiveFor(waiting.id, { start: "2026-07-01" });
    const { pkg: archived } = await createReturnsPackage({ name: "E archived" });
    await createActiveFor(archived.id, { start: "2026-07-01" });
    await prisma.package.update({ where: { id: archived.id }, data: { status: "archived" } });
    const { pkg: matured } = await createReturnsPackage({ name: "F matured" });
    const m = await createActiveFor(matured.id, { start: "2025-08-01", maturity: "2026-08-01" });
    await prisma.investment.update({ where: { id: m.investment.id }, data: { status: "matured" } });
    const { pkg: empty } = await createReturnsPackage({ name: "G no investments" });

    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, covered.id, { periodStart: "2025-06-01", periodEnd: Q3.periodEnd }, "20");
    await publishAndAccrue(maker, checker, drafted.id, { periodStart: "2025-06-01", periodEnd: Q1.periodEnd }, "20");
    expect((await periodApi.create(maker, periodBody(drafted.id, { periodStart: "2026-04-01", periodEnd: "2026-06-30" }, "15"))).status).toBe(201);
    await raise(maker, waiting.id, Q3);
    await publishAndAccrue(maker, checker, matured.id, { periodStart: "2025-08-01", periodEnd: "2026-06-30" }, "20");

    const res = await dueFor(maker);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      packages: [
        { packageId: none.id, packageName: "A no periods", firstDay: "2025-06-01", lastDay: "2026-09-30", label: "Q2 2025 – Q3 2026" },
        { packageId: archived.id, packageName: "E archived", firstDay: "2026-07-01", lastDay: "2026-09-30", label: "Q3 2026" },
        { packageId: matured.id, packageName: "F matured", firstDay: "2026-07-01", lastDay: "2026-09-30", label: "Q3 2026" },
      ],
      total: 3,
    });
    // Every package's /next agrees: listed exactly when ready.
    for (const pkg of [none, covered, drafted, waiting, archived, matured, empty]) {
      const ready = (await nextFor(maker, pkg.id)).body.ready;
      expect(ready, pkg.name).toBe(res.body.packages.some((p: { packageId: string }) => p.packageId === pkg.id));
    }
  });

  it("a period whose approval was turned down counts as the draft it becomes, before and after anything settles it", async () => {
    const { pkg } = await createReturnsPackage({ name: "Turned down" });
    await createActiveFor(pkg.id, { start: "2026-04-01" });
    const { maker, checker } = await twoAdmins();
    const requestId = await raise(maker, pkg.id, { periodStart: "2026-04-01", periodEnd: "2026-06-30" });
    expect((await rejectRequest(checker, requestId, "The rate is not the finance report's")).status).toBe(200);

    // Not settled yet: still marked waiting, read as a draft covering Q2, so not due.
    expect((await dueFor(maker)).body).toEqual({ packages: [], total: 0 });
    // /next settles it and agrees.
    expect((await nextFor(maker, pkg.id)).body).toMatchObject({ ready: false, reason: { code: "period_overlap" } });
    expect((await dueFor(maker)).body.total).toBe(0);
  });

  it("is for the payments roles only, and the dashboard's count is its total", async () => {
    const { pkg } = await createReturnsPackage({ name: "Counted" });
    await createActiveFor(pkg.id, { start: "2026-01-01" });
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);

    expect((await dueFor(compliance)).status).toBe(403);
    const board = (await request(app).get("/admin/dashboard").set(finance.headers)).body;
    const item = board.workQueue.find((i: { key: string }) => i.key === "profit_periods_due");
    expect(item).toMatchObject({ count: 1, link: { method: "GET", path: "/admin/profit-periods/due", query: {} } });
    expect((await dueFor(finance)).body.total).toBe(item.count);
    const forCompliance = (await request(app).get("/admin/dashboard").set(compliance.headers)).body;
    expect(forCompliance.workQueue.some((i: { key: string }) => i.key === "profit_periods_due")).toBe(false);
  });
});

describe("the daily profit-periods-due check", () => {
  it("tells the payments admins once when first due, reminds once after seven days, and never again for that window", async () => {
    setNow("2026-10-01T02:00:00Z");
    const { pkg: alpha } = await createReturnsPackage({ name: "Alpha Fund" });
    await createActiveFor(alpha.id, { start: "2026-07-01" });
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    await createAdminWith(["compliance_admin"]);

    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 1, notified: 1, reminded: 0 });
    const first = await noticesOf(DUE);
    // The bell and an email each, for the finance admin and the admin; nobody else.
    expect(first.map((n) => `${n.userId}:${n.channel}`).sort()).toEqual([`${admin.user.id}:email`, `${admin.user.id}:in_app`, `${finance.user.id}:email`, `${finance.user.id}:in_app`].sort());
    expect(first[0].payload).toEqual({ windowEnd: "2026-09-30", packageIds: [alpha.id], packageNames: ["Alpha Fund"] });

    // The same day, and six days on: nothing more.
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 1, notified: 0, reminded: 0 });
    setNow("2026-10-07T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 1, notified: 0, reminded: 0 });

    // A package newly due mid-window gets its own first notice, naming only it.
    const { pkg: beta } = await createReturnsPackage({ name: "Beta Fund" });
    await createActiveFor(beta.id, { start: "2026-08-01" });
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 2, notified: 1, reminded: 0 });
    const betaNotice = (await noticesOf(DUE)).find((n) => (n.payload as { packageIds: string[] }).packageIds.includes(beta.id));
    expect(betaNotice?.payload).toEqual({ windowEnd: "2026-09-30", packageIds: [beta.id], packageNames: ["Beta Fund"] });

    // Seven days after Alpha's first notice: one reminder for Alpha only.
    setNow("2026-10-08T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 2, notified: 0, reminded: 1 });
    const reminders = await noticesOf(REMINDER);
    expect(reminders).toHaveLength(4);
    expect(reminders[0].payload).toEqual({ windowEnd: "2026-09-30", packageIds: [alpha.id], packageNames: ["Alpha Fund"] });

    // Beta's reminder a week after its own notice; then never again in this window.
    setNow("2026-10-14T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 2, notified: 0, reminded: 1 });
    setNow("2026-12-30T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 2, notified: 0, reminded: 0 });
    expect(await noticesOf(DUE)).toHaveLength(8);
    expect(await noticesOf(REMINDER)).toHaveLength(8);

    // A new quarter ended: a new window, so a new first notice naming both.
    setNow("2027-01-01T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 2, notified: 2, reminded: 0 });
    const latest = (await noticesOf(DUE)).filter((n) => (n.payload as { windowEnd: string }).windowEnd === "2026-12-31");
    expect(latest).toHaveLength(4);
    expect(latest[0].payload).toEqual({ windowEnd: "2026-12-31", packageIds: [alpha.id, beta.id], packageNames: ["Alpha Fund", "Beta Fund"] });
  });

  it("drafting stops it: a drafted package is neither told nor reminded, and a draft deleted later does not start the count over", async () => {
    setNow("2026-10-01T02:00:00Z");
    const { pkg } = await createReturnsPackage({ name: "Gamma Fund" });
    await createActiveFor(pkg.id, { start: "2026-07-01" });
    const { maker } = await twoAdmins();
    expect((await runProfitPeriodsDueCheck()).notified).toBe(1);

    const draft = await periodApi.create(maker, periodBody(pkg.id, Q3, "12"));
    setNow("2026-10-08T02:00:00Z");
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 0, notified: 0, reminded: 0 });

    // The draft deleted: due again, but already told, so only the one reminder (its first notice is over seven days old).
    setNow("2026-10-09T10:00:00Z");
    const again = await createAdminWith(["finance_admin"]);
    expect((await periodApi.remove(again, draft.body.period.id)).status).toBe(204);
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 1, notified: 0, reminded: 1 });
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 1, notified: 0, reminded: 0 });
  });

  it("with nothing due, writes nothing", async () => {
    await createAdminWith(["finance_admin"]);
    expect(await runProfitPeriodsDueCheck()).toEqual({ due: 0, notified: 0, reminded: 0 });
    expect(await prisma.notification.count()).toBe(0);
    expect(await prisma.stuckRecordAlert.count()).toBe(0);
  });
});

describe("the notices' copy", () => {
  it("the email lists the package names and nothing else from the payload, and opens Profit periods", () => {
    const payload = { windowEnd: "2026-09-30", packageIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"], packageNames: ["Alpha Fund", "Beta Fund"], amount: "999.00" };
    const first = renderNotificationEmail(DUE, payload);
    expect(first.subject).toBe("Profit periods are due to be entered");
    expect(first.text).toContain("The packages are Alpha Fund and Beta Fund.");
    expect(first.text).toContain(`${env.ADMIN_PORTAL_URL}/money/profit-periods`);
    for (const leak of ["2026-09-30", "00000000-0000-4000", "999"]) expect(first.text).not.toContain(leak);

    const reminder = renderNotificationEmail(REMINDER, { packageNames: ["Alpha Fund"] });
    expect(reminder.subject).toBe("Reminder: profit periods are still due");
    expect(reminder.text).toContain("The package is Alpha Fund.");

    const many = renderNotificationEmail(DUE, { packageNames: Array.from({ length: 27 }, (_, i) => `Fund ${String.fromCharCode(65 + i)}`) });
    expect(many.text).toContain("Fund Y and 2 others.");
    expect(many.text).not.toContain("Fund Z");

    // With no names it still reads well.
    expect(renderNotificationEmail(DUE).text).not.toMatch(/undefined|null|The package/);
  });

  it("the email escapes the names in its HTML", () => {
    expect(renderNotificationEmail(DUE, { packageNames: ["<b>Bold</b> & Co"] }).html).not.toContain("<b>Bold</b>");
  });

  it("the bell is fixed copy, naming no package", () => {
    expect(inAppCopyFor(DUE)).toEqual({ title: "Profit periods are due to be entered", text: "A quarter has ended and one or more packages have no profit period entered for it yet." });
    expect(inAppCopyFor(REMINDER)).toEqual({ title: "Reminder: profit periods are still due", text: "Since the earlier notice, one or more packages still have no profit period entered for the quarter that has ended." });
  });
});
