import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { runMaturityPass } from "../../src/maturity/job";
import { countWaitingInvestments } from "../../src/payouts/reads";
import { Q1, Q2, createActiveFor, createReturnsPackage, distributionsOf, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, buildAsOf, day, payoutAdmins } from "../factories/payouts";
import { createAdminWith } from "../factories/refunds";

// The daily maturity pass: the 30-day task for the admins, marking investments matured on their date, and what that
// leaves alone. `now` is always passed in (the job reads no clock of its own beyond the default), so a test can stand on any day.

const NOW = new Date("2026-10-12T05:00:00Z");
const plus = (days: number) => new Date(Date.UTC(2026, 9, 12 + days)).toISOString().slice(0, 10);

async function investmentMaturing(packageId: string, maturity: string, status: "active" | "pending_approval" | "draft" = "active") {
  const made = await createActiveFor(packageId, { start: "2025-06-01", maturity });
  if (status !== "active") await prisma.investment.update({ where: { id: made.investment.id }, data: { status } });
  return made;
}
const statusOf = async (id: string) => (await prisma.investment.findUniqueOrThrow({ where: { id } })).status;
const approaching = () => prisma.notification.findMany({ where: { type: "maturity.approaching" } });

describe("marking investments matured", () => {
  it("moves exactly the active investments on or past their maturity date, with an event by the system and an audit entry, and leaves every other one alone", async () => {
    const { pkg } = await createReturnsPackage();
    const today = await investmentMaturing(pkg.id, plus(0));
    const overdue = await investmentMaturing(pkg.id, plus(-3));
    const tomorrow = await investmentMaturing(pkg.id, plus(1));
    const pending = await investmentMaturing(pkg.id, plus(-5), "pending_approval");
    const draft = await investmentMaturing(pkg.id, plus(-5), "draft");

    const result = await runMaturityPass(NOW);
    expect(result.matured).toBe(2);
    expect(await statusOf(today.investment.id)).toBe("matured");
    expect(await statusOf(overdue.investment.id)).toBe("matured");
    expect(await statusOf(tomorrow.investment.id)).toBe("active");
    expect(await statusOf(pending.investment.id)).toBe("pending_approval");
    expect(await statusOf(draft.investment.id)).toBe("draft");

    const events = await prisma.investmentEvent.findMany({ where: { type: "matured" } });
    expect(events.map((e) => e.investmentId).sort()).toEqual([today.investment.id, overdue.investment.id].sort());
    expect(events.every((e) => e.actorKind === "system" && e.fromStatus === "active" && e.toStatus === "matured")).toBe(true);
    const audits = await prisma.auditLog.findMany({ where: { action: "investment_matured" } });
    expect(audits).toHaveLength(2);
  });

  it("running it again, or twice at once, changes nothing the second time", async () => {
    const { pkg } = await createReturnsPackage();
    await investmentMaturing(pkg.id, plus(0));
    await investmentMaturing(pkg.id, plus(10));
    await createAdminWith(["admin"]);

    const [a, b] = await Promise.all([runMaturityPass(NOW), runMaturityPass(NOW)]);
    expect(a.matured + b.matured).toBe(1);
    expect(a.alerted + b.alerted).toBe(2);
    expect(await runMaturityPass(NOW)).toEqual({ alerted: 0, matured: 0, settled: 0 });
    expect(await prisma.investmentEvent.count({ where: { type: "matured" } })).toBe(1);
    expect(await approaching()).toHaveLength(2); // 2 investments, in the bell, for the one admin (not emailed: not work waiting)
  });
});

describe("the 30-day task", () => {
  it("tells every admin and super admin once per investment, in the bell (no email), and nobody else; the notice names the investment and nothing more", async () => {
    const { pkg } = await createReturnsPackage();
    const admin = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const near = await investmentMaturing(pkg.id, plus(30));
    const far = await investmentMaturing(pkg.id, plus(31));

    expect((await runMaturityPass(NOW)).alerted).toBe(1);
    const rows = await approaching();
    expect(rows.map((r) => [r.userId, r.channel]).sort()).toEqual(
      [
        [admin.user.id, "in_app"],
        [superAdmin.user.id, "in_app"],
      ].sort(),
    );
    for (const row of rows) expect(JSON.stringify(row.payload)).toBe(JSON.stringify({ investmentId: near.investment.id }));
    expect(rows.some((r) => r.userId === finance.user.id || r.userId === compliance.user.id || r.userId === near.user.id)).toBe(false);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: near.investment.id } })).maturityAlertSentAt).not.toBeNull();
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: far.investment.id } })).maturityAlertSentAt).toBeNull();
    // The investor is told nothing from here: an admin sends their notice.
    expect(await prisma.notification.count({ where: { userId: near.user.id } })).toBe(0);

    // The next day the far one comes inside the window; the near one is not told again.
    expect((await runMaturityPass(new Date(NOW.getTime() + 24 * 60 * 60 * 1000))).alerted).toBe(1);
    expect(await approaching()).toHaveLength(4);
  });

  it("heals after downtime: an investment the server missed is told and matured in the same pass, and one still far away waits", async () => {
    const { pkg } = await createReturnsPackage();
    await createAdminWith(["admin"]);
    const missed = await investmentMaturing(pkg.id, plus(-100));
    const later = await investmentMaturing(pkg.id, plus(40));
    expect(await runMaturityPass(NOW)).toEqual({ alerted: 1, matured: 1, settled: 0 });
    expect(await statusOf(missed.investment.id)).toBe("matured");
    // Eleven days on, the later one is 29 days away: it is told now, not before.
    expect((await runMaturityPass(new Date(NOW.getTime() + 11 * 24 * 60 * 60 * 1000))).alerted).toBe(1);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: later.investment.id } })).maturityAlertSentAt).not.toBeNull();
  });
});

describe("what maturing does to accrual and payouts", () => {
  it("accrual stops the day before maturity: a period containing the date pays only the days before it, and a later period pays a matured investment nothing", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const early = await createActiveFor(pkg.id, { start: "2026-01-01", maturity: "2026-02-15", principal: "100000.00" });
    await createActiveFor(pkg.id, { start: "2026-01-01", maturity: "2029-01-01", principal: "100000.00" }); // keeps later periods raisable
    await runMaturityPass(new Date("2026-02-15T05:00:00Z"));
    expect(await statusOf(early.investment.id)).toBe("matured");

    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
    const q1 = await distributionsOf(early.investment.id);
    expect(q1).toHaveLength(1);
    expect(q1[0].daysActive).toBe(45); // 1 Jan to 14 Feb inclusive; the maturity date itself does not earn
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "22");
    expect(await distributionsOf(early.investment.id)).toHaveLength(1);
  });

  it("its final payout is built whatever its size, the night after it matures, through the day before maturity", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const tiny = await activeInvestor(pkg.id, { principal: "1000.00", start: "2026-01-01", maturity: "2026-01-20" });
    await runMaturityPass(new Date("2026-01-20T05:00:00Z"));
    expect(await statusOf(tiny.investment.id)).toBe("matured");
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");

    expect((await buildAsOf(AFTER_Q1)).linesCreated).toBe(1);
    const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: tiny.investment.id } });
    expect(line.isFinal).toBe(true);
    expect(Number(line.grossAmount)).toBeLessThan(50);
    expect(line.coveredThrough).toEqual(day("2026-01-19"));
  });

  it("a matured investment with no published period covering its days builds nothing and is listed as waiting for one", async () => {
    const { pkg } = await createReturnsPackage();
    const m = await activeInvestor(pkg.id, { principal: "1000.00", start: "2026-01-01", maturity: "2026-01-20" });
    await runMaturityPass(new Date("2026-01-20T05:00:00Z"));
    expect((await buildAsOf(AFTER_Q1)).linesCreated).toBe(0);
    expect(await prisma.payout.count({ where: { investmentId: m.investment.id } })).toBe(0);
    expect(await countWaitingInvestments()).toBe(1);
  });
});
