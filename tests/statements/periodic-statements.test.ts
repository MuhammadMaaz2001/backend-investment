import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { announceBatch, createMonthlyBatch, createPeriodicBatch, findBatchesToBuild, generateBuildingBatch } from "../../src/statements/batches";
import { boundary, mondayOf, parseWeek, periodicCandidates, previousWeek, statementWindowNumbers, windowAt, windowLabel, windowNumbers, windowsEndingBetween } from "../../src/statements/periodic";
import { runWeeklyBuild } from "../../src/jobs/statementBatches";
import { authHeaderFor } from "../helpers/auth";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { approveRequest, batchApi, createAdminWith, documentsOf, pendingRequest, statementText } from "../factories/statements";

// Quarterly and annual statements (statements/periodic.ts): per investment, on its own calendar from its start date, built in a weekly `periodic` batch
// by the monthly statements' engine, approved by ONE admin before any investor sees them, announced with ONE notice per investor per batch, and
// corrected by a new version. The ledger rows a test needs in the past are moved there the way the monthly tests do (the triggers stepped round).

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const day = (x: Date) => x.toISOString().slice(0, 10);
const notices = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { channel: "asc" } });
const periodicDocsOf = async (userId: string) =>
  ((await documentsOf(userId)).body.documents as { kind: string; id: string; title: string; internalRef: string | null; periodStart: string; periodEnd: string; corrected: boolean }[]).filter(
    (doc) => doc.kind === "quarterly_statement" || doc.kind === "annual_statement",
  );
const download = (userId: string, kind: string, id: string) => request(app).get(`/documents/${kind}/${id}/download`).set(authHeaderFor(userId));

/** Moves a really-activated investment into the past: created on `created`, its deposit on `deposit`, activated and started on `start`. */
async function backdate(investmentId: string, dates: { created: string; deposit: string; start: string; maturity: string }) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`UPDATE ledger_transactions SET transaction_date = CASE WHEN type = 'deposit_received' THEN ${d(dates.deposit)}::timestamp ELSE ${d(dates.start)}::timestamp END
                         WHERE source_type = 'investment' AND source_id = ${investmentId}::uuid`;
    await tx.$executeRaw`UPDATE investments SET created_at = ${d(dates.created)}::timestamp, start_date = ${d(dates.start)}::date, maturity_date = ${d(dates.maturity)}::date, lock_in_end = ${d(dates.maturity)}::date WHERE id = ${investmentId}::uuid`;
  });
}

/**
 * The week of 30 March 2026: A's first quarter (5 Jan to 4 Apr, really funded on 2 Jan and activated on 5 Jan), and B's fourth quarter and first year
 * (B started 1 Apr 2025; both end on 31 Mar), both A and B one investor's; and C's first quarter (31 Dec 2025 to 30 Mar 2026), another investor's.
 */
async function weekOf30March() {
  const a = await createRealActivatedInvestment({ fullName: "Amara Okafor", principal: "50000.00" });
  await backdate(a.investment.id, { created: "2026-01-01", deposit: "2026-01-02", start: "2026-01-05", maturity: "2029-01-05" });
  const b = await createActiveFor(a.pkg.id, { start: "2025-04-01", maturity: "2028-04-01", investor: { user: a.user, investorProfile: a.investorProfile } as never });
  const c = await createActiveFor(a.pkg.id, { start: "2025-12-31", fullName: "Bola Adeyemi" });
  return { a, b, c };
}

async function builtWeek(week = "2026-03-30") {
  const batch = await createPeriodicBatch(null, week);
  expect(await generateBuildingBatch(batch.id)).toBe("finished");
  return prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

async function publishedWeek(week = "2026-03-30") {
  const batch = await builtWeek(week);
  const res = await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(batch.id)).id);
  expect(res.status).toBe(200);
  return batch;
}

describe("the day rule (pure)", () => {
  it("counts every boundary from the start date, falling back to the month's last day, and a year as activation counts it", () => {
    // 31 January: the quarters end on 29 Apr, 30 Jul, 30 Oct and 30 Jan; the year on 30 Jan.
    const s = d("2027-01-31");
    expect([0, 1, 2, 3].map((k) => windowAt(s, null, "quarterly", k)).map((w) => [day(w!.start), day(w!.end)])).toEqual([
      ["2027-01-31", "2027-04-29"],
      ["2027-04-30", "2027-07-30"],
      ["2027-07-31", "2027-10-30"],
      ["2027-10-31", "2028-01-30"],
    ]);
    expect(windowAt(s, null, "annual", 0)).toMatchObject({ start: d("2027-01-31"), end: d("2028-01-30"), final: false });
    // 30 November: never chained (28 Feb, then 30 May, not 28 May).
    expect(day(boundary(d("2026-11-30"), 3))).toBe("2027-02-28");
    expect(day(boundary(d("2026-11-30"), 6))).toBe("2027-05-30");
    expect(windowAt(d("2026-11-30"), null, "quarterly", 1)).toMatchObject({ start: d("2027-02-28"), end: d("2027-05-29") });
  });

  it("a 29 February start: its year ends the day before 1 March, as its maturity does, so the last quarter and year meet the maturity exactly", () => {
    const s = d("2028-02-29");
    const maturity = d("2029-03-01"); // investments/activation.ts: 29 Feb 2028 + 1 year
    expect(windowAt(s, maturity, "annual", 0)).toMatchObject({ start: d("2028-02-29"), end: d("2029-02-28"), final: false });
    expect(windowAt(s, maturity, "quarterly", 3)).toMatchObject({ start: d("2028-11-29"), end: d("2029-02-28"), final: false });
    expect(windowAt(s, maturity, "quarterly", 4)).toBeNull();
    expect(windowAt(s, maturity, "annual", 1)).toBeNull();
  });

  it("windows never overlap and leave no gap; an early exit cuts the last one short and nothing comes after it", () => {
    const s = d("2026-01-05");
    const windows = windowsEndingBetween(s, d("2029-01-05"), "quarterly", d("2026-01-01"), d("2029-12-31"));
    expect(windows).toHaveLength(12);
    for (let i = 1; i < windows.length; i += 1) expect(windows[i].start.getTime() - windows[i - 1].end.getTime()).toBe(86_400_000);
    expect(day(windows[11].end)).toBe("2029-01-04"); // the day before maturity

    const exit = d("2026-02-20"); // the approval moved the maturity date to that day
    expect(windowsEndingBetween(s, exit, "quarterly", d("2026-01-01"), d("2030-01-01"))).toEqual([{ kind: "quarterly", index: 0, start: s, end: d("2026-02-19"), final: true }]);
    expect(windowsEndingBetween(s, exit, "annual", d("2026-01-01"), d("2030-01-01"))).toEqual([{ kind: "annual", index: 0, start: s, end: d("2026-02-19"), final: true }]);
  });

  it("a window's numbers are the ones its PDF prints: a quarter within its investment year, and a year; never moved by an early exit", () => {
    expect(windowNumbers({ kind: "quarterly", index: 0 })).toEqual({ periodNumber: 1, yearNumber: 1 });
    expect(windowNumbers({ kind: "quarterly", index: 3 })).toEqual({ periodNumber: 4, yearNumber: 1 });
    expect(windowNumbers({ kind: "quarterly", index: 5 })).toEqual({ periodNumber: 2, yearNumber: 2 });
    expect(windowNumbers({ kind: "annual", index: 2 })).toEqual({ periodNumber: 3, yearNumber: null });
    expect(windowLabel({ kind: "quarterly", index: 5, final: false })).toBe("Investment quarter 2 of year 2");
    expect(windowLabel({ kind: "annual", index: 2, final: true })).toBe("Investment year 3 (final period)");

    // A stored statement is numbered from its investment's start date and its window's first day (31 Jan + 15 months = 30 Apr, the clamped boundary).
    const s = d("2026-01-31");
    expect(statementWindowNumbers({ kind: "quarterly", periodStart: d("2027-04-30") }, s)).toEqual({ periodNumber: 2, yearNumber: 2 });
    expect(statementWindowNumbers({ kind: "annual", periodStart: d("2027-01-31") }, s)).toEqual({ periodNumber: 2, yearNumber: null });
    expect(statementWindowNumbers({ kind: "quarterly", periodStart: d("2027-05-01") }, s)).toEqual({ periodNumber: null, yearNumber: null }); // not a window's first day
    expect(statementWindowNumbers({ kind: "monthly", periodStart: d("2027-04-01") }, s)).toEqual({ periodNumber: null, yearNumber: null });
    expect(statementWindowNumbers({ kind: "quarterly", periodStart: d("2027-04-30") }, null)).toEqual({ periodNumber: null, yearNumber: null });
  });

  it("a week is Monday to Sunday", () => {
    expect(parseWeek("2026-10-19")).toEqual({ start: d("2026-10-19"), end: d("2026-10-25") });
    expect(() => parseWeek("2026-10-20")).toThrow(/Monday/);
    expect(() => parseWeek("2026-02-30")).toThrow();
    expect(day(mondayOf(d("2026-10-25")))).toBe("2026-10-19");
    expect(previousWeek(new Date("2026-10-19T03:30:00Z"))).toEqual({ start: d("2026-10-12"), end: d("2026-10-18") });
  });
});

describe("who gets one in a week", () => {
  it("every window that ended in the week, one each; an investment that ended early has its short final window and nothing after", async () => {
    const { a, b, c } = await weekOf30March();
    const exited = await createActiveFor(a.pkg.id, { start: "2026-01-05", maturity: "2026-02-20", fullName: "Chidi Nwosu" });
    const week = parseWeek("2026-03-30");
    const got = (await periodicCandidates(week)).map((s) => `${s.investmentId}:${s.statementKind}:${day(s.periodStart)}:${day(s.periodEnd)}`).sort();
    expect(got).toEqual(
      [
        `${a.investment.id}:quarterly:2026-01-05:2026-04-04`,
        `${b.investment.id}:annual:2025-04-01:2026-03-31`,
        `${b.investment.id}:quarterly:2026-01-01:2026-03-31`,
        `${c.investment.id}:quarterly:2025-12-31:2026-03-30`,
      ].sort(),
    );
    const feb = (await periodicCandidates(parseWeek("2026-02-16"))).filter((s) => s.investmentId === exited.investment.id);
    expect(feb.map((s) => [s.statementKind, day(s.periodStart), day(s.periodEnd)]).sort()).toEqual([
      ["annual", "2026-01-05", "2026-02-19"],
      ["quarterly", "2026-01-05", "2026-02-19"],
    ]);
  });
});

describe("what a quarterly or annual statement says", () => {
  it("the cash entries of that investment over its window, the deposits before its start in the first one, the capital held in it at the end, and no word about returns", async () => {
    const { a, b } = await weekOf30March();
    const batch = await builtWeek();
    expect(batch).toMatchObject({ kind: "periodic", series: "periodic", reference: "SP-20260330-1", status: "pending_approval" });
    const items = await prisma.statementBatchItem.findMany({ where: { batchId: batch.id }, include: { statement: true } });
    expect(items).toHaveLength(4);

    const aItem = items.find((i) => i.investmentId === a.investment.id)!;
    expect(aItem).toMatchObject({ statementKind: "quarterly", periodStart: d("2026-01-05"), periodEnd: d("2026-04-04"), status: "generated" });
    expect(aItem.statement).toMatchObject({ kind: "quarterly", investmentId: a.investment.id, batchId: batch.id, version: 1, periodStart: d("2026-01-05"), periodEnd: d("2026-04-04") });
    const text = await statementText(aItem.statementId!);
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id } });
    expect(text).toContain("Quarterly Statement");
    expect(text).toContain("Investment quarter 1 of year 1");
    expect(text).toContain(a.investment.internalRef);
    expect(text).toContain(profile.investorRfid!);
    expect(text).toContain("Deposit received"); // 2 January, before the start date: shown in the first quarter
    expect(text).toContain("Capital deployed into your investment");
    expect(text).toContain("Capital held in this investment at 4 April 2026");
    expect(text).toContain("USD 50,000.00");
    expect(text).not.toMatch(/accrued|buffer|advance|company share|%/i);

    const annual = items.find((i) => i.investmentId === b.investment.id && i.statementKind === "annual")!;
    const annualText = await statementText(annual.statementId!);
    expect(annualText).toContain("Annual Statement");
    expect(annualText).toContain("Investment year 1");
    expect(annualText).toContain("1 April 2025 to 31 March 2026");
    const fourth = items.find((i) => i.investmentId === b.investment.id && i.statementKind === "quarterly")!;
    expect(await statementText(fourth.statementId!)).toContain("Investment quarter 4 of year 1");
  });

  it("a later window shows only its own entries", async () => {
    const a = await createRealActivatedInvestment({ principal: "75000.00" });
    await backdate(a.investment.id, { created: "2025-12-01", deposit: "2025-12-02", start: "2025-12-29", maturity: "2028-12-29" });
    const batch = await builtWeek("2026-06-22"); // Q2: 29 Mar to 28 Jun 2026
    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, investmentId: a.investment.id } });
    expect(item).toMatchObject({ statementKind: "quarterly", periodStart: d("2026-03-29"), periodEnd: d("2026-06-28") });
    const text = await statementText(item.statementId!);
    expect(text).toContain("Investment quarter 2 of year 1");
    expect(text).not.toContain("Deposit received");
    expect(text).toContain("Capital held in this investment at 28 June 2026");
    expect(text).toContain("USD 75,000.00");
  });
});

describe("approval, publishing and the one notice", () => {
  it("nothing is seen or heard before ONE admin approves; then each investor sees theirs and hears once, the annual notice when a year ended", async () => {
    const { a, b, c } = await weekOf30March();
    const batch = await builtWeek();
    const req = await pendingRequest(batch.id);
    expect(req).toMatchObject({ entityType: "statement_batch", action: "publish", maker: SYSTEM_ACTOR_ID });
    expect(req.remarks).toContain("quarterly and annual statements for the week of 30 March 2026 to 5 April 2026");
    expect(req.payload).toMatchObject({ series: "periodic", month: null, week: "2026-03-30" });
    expect(await periodicDocsOf(a.user.id)).toEqual([]);
    const anyId = (await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, investmentId: a.investment.id } })).statementId!;
    expect((await download(a.user.id, "quarterly_statement", anyId)).status).toBe(404);
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get(`/admin/investments/${b.investment.id}/documents`).set(admin.headers)).body.documents).toEqual([]);

    // The approver reads the week, never a month.
    const detail = await request(app).get(`/admin/approvals/${req.id}`).set(admin.headers);
    expect(detail.body.description).toMatchObject({ kind: "periodic", series: "periodic", month: null, week: "2026-03-30", periodStart: "2026-03-30", periodEnd: "2026-04-05", followsReference: null, counts: { generated: 4 }, corrections: [] }); // A's, B's two and C's

    expect((await approveRequest(admin, req.id)).status).toBe(200);
    const docs = await periodicDocsOf(a.user.id);
    // B started on 1 April 2025, so January to March 2026 is its fourth quarter of year 1; A started on 5 January 2026.
    expect(docs.map((x) => [x.kind, x.internalRef, x.periodStart, x.periodEnd, x.periodNumber, x.yearNumber]).sort()).toEqual(
      [
        ["annual_statement", b.investment.internalRef, "2025-04-01", "2026-03-31", 1, null],
        ["quarterly_statement", a.investment.internalRef, "2026-01-05", "2026-04-04", 1, 1],
        ["quarterly_statement", b.investment.internalRef, "2026-01-01", "2026-03-31", 4, 1],
      ].sort(),
    );
    const annualDoc = docs.find((x) => x.kind === "annual_statement")!;
    expect(annualDoc.title).toBe("Annual statement");
    const link = await download(a.user.id, "annual_statement", annualDoc.id);
    expect(link.status).toBe(200);
    expect(link.body.filename).toBe(`Investment-Portal-annual-statement-${b.investment.internalRef}-2026-03-31.pdf`);
    expect((await download(a.user.id, "quarterly_statement", annualDoc.id)).status).toBe(404); // the kind must match
    expect((await download(c.user.id, "annual_statement", annualDoc.id)).status).toBe(404); // another investor's: 404, never 403

    expect(await announceBatch(batch.id)).toBe(2);
    expect(await announceBatch(batch.id)).toBe(0);
    const told = await notices(a.user.id, "investor.annual_statement_ready");
    expect(told.map((n) => n.channel)).toEqual(["email", "in_app"]);
    expect(told[0].payload).toMatchObject({ statementId: annualDoc.id });
    expect(await notices(a.user.id, "investor.quarterly_statement_ready")).toHaveLength(0); // one notice for the week, not one per statement
    expect((await notices(c.user.id, "investor.quarterly_statement_ready")).map((n) => n.channel)).toEqual(["email", "in_app"]);

    const adminDocs = (await request(app).get(`/admin/investments/${b.investment.id}/documents`).set(admin.headers)).body.documents;
    expect(adminDocs.map((x: { kind: string; visibleToInvestor: boolean; periodNumber: number | null; yearNumber: number | null }) => [x.kind, x.visibleToInvestor, x.periodNumber, x.yearNumber]).sort()).toEqual([
      ["annual_statement", true, 1, null],
      ["quarterly_statement", true, 4, 1],
    ]);
  });
});

describe("the admin's batch", () => {
  it("builds a finished week by its Monday, refuses any other day or a week not over, and lists each statement with its investment, kind and window", async () => {
    const { a, b } = await weekOf30March();
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).post("/admin/statement-batches").set(admin.headers).send({ week: "2026-03-31" })).status).toBe(422);
    const nextMonday = day(new Date(mondayOf(new Date()).getTime() + 7 * 86_400_000));
    expect((await request(app).post("/admin/statement-batches").set(admin.headers).send({ week: nextMonday })).body.error.code).toBe("WEEK_NOT_ENDED");
    expect((await request(app).post("/admin/statement-batches").set(admin.headers).send({ week: "2026-03-30", month: "2026-03" })).status).toBe(422);

    const built = await request(app).post("/admin/statement-batches").set(admin.headers).send({ week: "2026-03-30" });
    expect(built.status).toBe(202);
    expect(built.body.batch).toMatchObject({ kind: "periodic", series: "periodic", periodStart: "2026-03-30", periodEnd: "2026-04-05", month: "2026-03", stillBuilding: true });
    expect((await request(app).post("/admin/statement-batches").set(admin.headers).send({ week: "2026-03-30" })).status).toBe(409);
    expect((await findBatchesToBuild()).map((x) => x.id)).toContain(built.body.batch.id);
    await generateBuildingBatch(built.body.batch.id);

    const items = await batchApi.items(admin, built.body.batch.id, { search: b.investment.internalRef });
    expect(items.body.total).toBe(2);
    expect(items.body.items.map((i: { statementKind: string }) => i.statementKind).sort()).toEqual(["annual", "quarterly"]);
    expect(items.body.items[0]).toMatchObject({ investment: { id: b.investment.id, internalRef: b.investment.internalRef }, investor: { id: a.investorProfile.id } });
    expect(items.body.items.map((i: { statementKind: string; periodNumber: number; yearNumber: number | null }) => [i.statementKind, i.periodNumber, i.yearNumber]).sort()).toEqual([
      ["annual", 1, null],
      ["quarterly", 4, 1],
    ]);
    expect((await batchApi.list(admin, { series: "periodic" })).body.batches.map((x: { id: string }) => x.id)).toEqual([built.body.batch.id]);
    expect((await batchApi.list(admin, { week: "2026-03-30" })).body.total).toBe(1);
    expect((await batchApi.list(admin, { series: "monthly" })).body.total).toBe(0);
  });

  it("a statement is left out or made again by its item (an investor is not enough here); the follow-up issues what was left out", async () => {
    const { a, b } = await weekOf30March();
    const batch = await builtWeek();
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.reopen(admin, batch.id)).status).toBe(200);
    expect((await batchApi.exclude(admin, batch.id, a.investorProfile.id)).body.error.code).toBe("ITEM_REQUIRED");

    const annual = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, investmentId: b.investment.id, statementKind: "annual" } });
    const left = await request(app).post(`/admin/statement-batches/${batch.id}/exclude`).set(admin.headers).send({ itemId: annual.id, reason: "Waiting for the investor to confirm their address" });
    expect(left.status).toBe(200);
    expect(left.body.batch.counts).toEqual({ generated: 3, failed: 0, excluded: 1 });
    const excluded = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, status: "excluded" } });
    expect(excluded).toMatchObject({ investmentId: b.investment.id, statementKind: "annual", periodStart: d("2025-04-01"), periodEnd: d("2026-03-31"), statementId: null });

    const quarter = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, investmentId: a.investment.id } });
    const again = await batchApi.regenerate(admin, batch.id, { itemId: quarter.id });
    expect(again.body.outcome).toBe("generated");
    expect(await prisma.statementBatchItem.count({ where: { batchId: batch.id, investmentId: a.investment.id, status: "generated" } })).toBe(1);

    expect((await batchApi.raise(admin, batch.id)).status).toBe(200);
    const approver = await createAdminWith(["admin"]);
    expect((await approveRequest(approver, (await pendingRequest(batch.id)).id)).status).toBe(200);
    expect((await periodicDocsOf(a.user.id)).map((x) => x.kind).sort()).toEqual(["quarterly_statement", "quarterly_statement"]);

    const follow = await batchApi.followUp(admin, batch.id);
    expect(follow.status).toBe(201);
    expect(follow.body.batch).toMatchObject({ kind: "follow_up", series: "periodic", periodStart: "2026-03-30", sequence: 2, status: "pending_approval", counts: { generated: 1 } });
    expect((await approveRequest(approver, (await pendingRequest(follow.body.batch.id)).id)).status).toBe(200);
    expect((await periodicDocsOf(a.user.id)).map((x) => x.kind).sort()).toEqual(["annual_statement", "quarterly_statement", "quarterly_statement"]);
    expect((await batchApi.followUp(admin, batch.id)).status).toBe(409); // nothing left to issue
  });

  it("a corrected quarterly statement replaces the original in the investor's documents and is announced as a correction", async () => {
    const { a } = await weekOf30March();
    const batch = await publishedWeek();
    await announceBatch(batch.id);
    const original = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id, investmentId: a.investment.id } });
    const admin = await createAdminWith(["admin"]);

    const res = await batchApi.correct(admin, [{ statementId: original.id, reason: "The deposit date was wrong" }]);
    expect(res.status).toBe(201);
    expect(res.body.batch).toMatchObject({ kind: "correction", series: "periodic", periodStart: "2026-03-30", status: "pending_approval" });
    const corrected = await prisma.statement.findFirstOrThrow({ where: { supersedesId: original.id } });
    expect(corrected).toMatchObject({ kind: "quarterly", version: 2, investmentId: a.investment.id, periodStart: original.periodStart, periodEnd: original.periodEnd });
    expect(await statementText(corrected.id)).toContain("Quarterly Statement (Corrected)");

    // A periodic correction is filed under the week the original was first issued in; each corrected statement names its own window.
    const correctionRequest = await pendingRequest(res.body.batch.id);
    expect(correctionRequest.remarks).toContain("corrected quarterly and annual statements first issued in the week of 30 March 2026 to 5 April 2026");
    const detail = await request(app).get(`/admin/approvals/${correctionRequest.id}`).set((await createAdminWith(["admin"])).headers);
    expect(detail.body.description).toMatchObject({ kind: "correction", series: "periodic", month: null, week: "2026-03-30", periodStart: "2026-03-30", periodEnd: "2026-04-05" });
    expect(detail.body.description.corrections).toEqual([
      expect.objectContaining({ internalRef: a.investment.internalRef, statementKind: "quarterly", periodStart: "2026-01-05", periodEnd: "2026-04-04", periodNumber: 1, yearNumber: 1, newVersion: 2, reason: "The deposit date was wrong" }),
    ]);

    expect((await approveRequest(await createAdminWith(["admin"]), correctionRequest.id)).status).toBe(200);
    const quarterly = (await periodicDocsOf(a.user.id)).filter((x) => x.internalRef === a.investment.internalRef);
    expect(quarterly).toHaveLength(1);
    expect(quarterly[0]).toMatchObject({ id: corrected.id, title: "Quarterly statement (corrected)", corrected: true, periodNumber: 1, yearNumber: 1 });
    expect((await download(a.user.id, "quarterly_statement", original.id)).status).toBe(404); // replaced
    expect(await announceBatch(res.body.batch.id)).toBe(1);
    expect(await notices(a.user.id, "investor.periodic_statement_corrected")).toHaveLength(2);

    // A monthly and a quarterly statement are never corrected in one batch.
    const monthly = await createMonthlyBatch(null, "2026-03");
    await generateBuildingBatch(monthly.id);
    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(monthly.id)).id)).status).toBe(200);
    const monthlyStatement = await prisma.statement.findFirstOrThrow({ where: { batchId: monthly.id } });
    const other = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id, kind: "annual" } });
    const mixed = await batchApi.correct(admin, [
      { statementId: monthlyStatement.id, reason: "The deposit date was wrong" },
      { statementId: other.id, reason: "The deposit date was wrong" },
    ]);
    expect(mixed.status).toBe(422);
    expect(mixed.body.error.code).toBe("MIXED_SERIES");
  });
});

describe("the weekly job", () => {
  it("builds each finished week with something due, makes up missed weeks, never before the first week, never twice, and never rebuilds a discarded one", async () => {
    const { pkg } = await createReturnsPackage();
    const x = await createActiveFor(pkg.id, { start: "2026-01-08", fullName: "Amara Okafor" }); // Q1 ends Tue 7 Apr: week of 6 Apr
    const y = await createActiveFor(pkg.id, { start: "2025-11-20", fullName: "Bola Adeyemi" }); // Q1 ends Thu 19 Feb: week of 16 Feb
    const now = new Date("2026-04-14T03:30:00Z");

    const first = await runWeeklyBuild(now, "2026-03-01");
    expect(first).toHaveLength(1);
    expect(await prisma.statementBatch.findUniqueOrThrow({ where: { id: first[0] } })).toMatchObject({ periodStart: d("2026-04-06"), builtBy: null });
    const missed = await runWeeklyBuild(now, "2026-01-01");
    expect(missed).toHaveLength(1);
    expect(await prisma.statementBatch.findUniqueOrThrow({ where: { id: missed[0] } })).toMatchObject({ periodStart: d("2026-02-16") });
    expect(await runWeeklyBuild(now, "2026-01-01")).toEqual([]);

    await generateBuildingBatch(first[0]);
    expect(await prisma.statementBatchItem.findMany({ where: { batchId: first[0] }, select: { investmentId: true } })).toEqual([{ investmentId: x.investment.id }]);
    expect((await batchApi.discard(await createAdminWith(["admin"]), missed[0])).status).toBe(200);
    expect(await runWeeklyBuild(now, "2026-01-01")).toEqual([]); // discarded on purpose: an admin builds it again by hand
    expect(y.investment.id).toBeTruthy();
  });

  it("a month's batch and a week's batch starting the same Monday live side by side", async () => {
    await createMonthlyBatch(null, "2026-06"); // 1 June 2026 is a Monday
    await createActiveFor((await createReturnsPackage()).pkg.id, { start: "2026-03-03" }); // Q1 ends 2 June
    await createPeriodicBatch(null, "2026-06-01");
    expect(await prisma.statementBatch.count({ where: { periodStart: d("2026-06-01"), sequence: 1 } })).toBe(2);
  });
});

describe("what the database refuses", () => {
  it("a weekly batch that does not start on a Monday, an item with half a subject, and a quarterly statement outside a batch", async () => {
    const now = new Date();
    await expect(prisma.$executeRaw`INSERT INTO statement_batches (id, reference, kind, series, period_start, period_end, sequence, status, created_at, updated_at)
      VALUES (gen_random_uuid(), 'SP-X', 'periodic', 'periodic', '2026-03-31', '2026-04-06', 1, 'building', ${now}, ${now})`).rejects.toThrow(/statement_batches_period_chk/);
    await expect(prisma.$executeRaw`INSERT INTO statement_batches (id, reference, kind, series, period_start, period_end, sequence, status, created_at, updated_at)
      VALUES (gen_random_uuid(), 'SB-X', 'periodic', 'monthly', '2026-03-01', '2026-03-31', 1, 'building', ${now}, ${now})`).rejects.toThrow(/statement_batches_kind_chk/);

    const { a } = await weekOf30March();
    const batch = await createPeriodicBatch(null, "2026-03-30");
    await expect(prisma.$executeRaw`INSERT INTO statement_batch_items (id, batch_id, investor_id, status, investment_id, statement_kind, error_code, created_at, updated_at)
      VALUES (gen_random_uuid(), ${batch.id}::uuid, ${a.investorProfile.id}::uuid, 'failed', ${a.investment.id}::uuid, 'quarterly', 'X', ${now}, ${now})`).rejects.toThrow(/statement_batch_items_subject_chk/);
    await expect(prisma.$executeRaw`INSERT INTO statement_batch_items (id, batch_id, investor_id, status, investment_id, statement_kind, period_start, period_end, error_code, created_at, updated_at)
      VALUES (gen_random_uuid(), ${batch.id}::uuid, ${a.investorProfile.id}::uuid, 'failed', ${a.investment.id}::uuid, 'monthly', '2026-01-05', '2026-04-04', 'X', ${now}, ${now})`).rejects.toThrow(/statement_batch_items_subject_chk/);
    await expect(prisma.$executeRaw`INSERT INTO statements (id, investor_id, kind, period_start, period_end, file_key, content_hash, investment_id, generated_at)
      VALUES (gen_random_uuid(), ${a.investorProfile.id}::uuid, 'quarterly', '2026-01-05', '2026-04-04', 'k', 'h', ${a.investment.id}::uuid, ${now})`).rejects.toThrow(/statements_batched_chk/);
  });
});
