import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { accruePeriod } from "../../src/returns/accrual";
import { createApprovedInvestor } from "./users";
import { createCategory, createPublishedPackageWithAllocations } from "./catalog";
import { createTestInvestment } from "./investments";
import { approveRequest, createAdminWith, type TestAdmin } from "./refunds";

// Fixtures for the returns engine. Periods use windows well in the past (2026 quarters) because a period can
// only be raised once its end date has passed.

export const Q1 = { periodStart: "2026-01-01", periodEnd: "2026-03-31" }; // 90 days
export const Q2 = { periodStart: "2026-04-01", periodEnd: "2026-06-30" }; // 91 days
export const Q3 = { periodStart: "2026-07-01", periodEnd: "2026-09-30" }; // 92 days

/** A published package allocated across `weights.length` categories (the weights as strings summing to 1). */
export async function createReturnsPackage(options: { weights?: string[]; roi?: { roiMin: string; roiMax: string }; defaultInvestorSharePct?: string; name?: string } = {}) {
  const weights = options.weights ?? ["1.0000"];
  const categories = [];
  for (let i = 0; i < weights.length; i += 1) categories.push(await createCategory({ name: `Returns category ${i + 1}` }));
  const pkg = await createPublishedPackageWithAllocations({
    allocations: categories.map((c, i) => ({ categoryId: c.id, weight: weights[i] })),
    roi: options.roi,
    defaultInvestorSharePct: options.defaultInvestorSharePct,
    name: options.name,
  });
  return { pkg: pkg.package, categories };
}

/** An active investment on `packageId` that started on `start` and matures on `maturity` (default: 3 years on), with
 * the category snapshot activation would have taken. Built directly (the real activation flow is covered elsewhere). */
export async function createActiveFor(
  packageId: string,
  options: { principal?: string; start: string; maturity?: string; investor?: Awaited<ReturnType<typeof createApprovedInvestor>>; fullName?: string; chosenTenureYears?: number; roi?: { min: string; max: string } | null },
) {
  const investor = options.investor ?? (await createApprovedInvestor({ fullName: options.fullName ?? "Amara Okafor" }));
  const created = await createTestInvestment({ investorId: investor.investorProfile.id, packageId, principal: options.principal ?? "100000.00", status: "active", chosenTenureYears: options.chosenTenureYears });
  const start = new Date(`${options.start}T00:00:00Z`);
  const maturity = options.maturity ? new Date(`${options.maturity}T00:00:00Z`) : new Date(Date.UTC(start.getUTCFullYear() + 3, start.getUTCMonth(), start.getUTCDate()));
  const data: Record<string, unknown> = { startDate: start, maturityDate: maturity, lockInEnd: maturity };
  if (options.roi === null) {
    // Simulate an investment that predates the frozen range: cleared through SQL because the trigger only allows it from null.
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_roi_frozen`;
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = NULL, roi_max_annual = NULL WHERE id = ${created.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_roi_frozen`;
  } else if (options.roi) {
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_roi_frozen`;
    await prisma.$executeRaw`UPDATE investments SET roi_min_annual = ${options.roi.min}::numeric, roi_max_annual = ${options.roi.max}::numeric WHERE id = ${created.id}::uuid`;
    await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_roi_frozen`;
  }
  const investment = await prisma.investment.update({ where: { id: created.id }, data });
  const allocations = await prisma.packageAllocation.findMany({ where: { packageId } });
  await prisma.investmentAllocation.createMany({ data: allocations.map((a) => ({ investmentId: investment.id, categoryId: a.categoryId, weight: a.weight })) });
  return { ...investor, investment };
}

export const periodBody = (packageId: string, window: { periodStart: string; periodEnd: string }, rateAnnual: string, extra: Record<string, unknown> = {}) => ({ packageId, ...window, rateAnnual, ...extra });

export const periodApi = {
  create: (admin: TestAdmin, body: Record<string, unknown>) => request(app).post("/admin/profit-periods").set(admin.headers).send(body),
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/profit-periods/${id}`).set(admin.headers),
  list: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/profit-periods").query(query).set(admin.headers),
  update: (admin: TestAdmin, id: string, body: Record<string, unknown>) => request(app).patch(`/admin/profit-periods/${id}`).set(admin.headers).send(body),
  remove: (admin: TestAdmin, id: string) => request(app).delete(`/admin/profit-periods/${id}`).set(admin.headers),
  preview: (admin: TestAdmin, id: string) => request(app).get(`/admin/profit-periods/${id}/preview`).set(admin.headers),
  raise: (admin: TestAdmin, id: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/profit-periods/${id}/raise`).set(admin.headers).send(body),
  reverse: (admin: TestAdmin, id: string, reason = "Entered with the wrong rate") => request(app).post(`/admin/profit-periods/${id}/reverse`).set(admin.headers).send({ reason }),
};

export interface PublishedPeriod {
  periodId: string;
  approvalRequestId: string;
}

/** Drafts, raises (as `maker`) and approves (as `checker`) a period; leaves it published but NOT yet accrued. */
export async function publishPeriod(maker: TestAdmin, checker: TestAdmin, packageId: string, window: { periodStart: string; periodEnd: string }, rateAnnual: string, extra: Record<string, unknown> = {}): Promise<PublishedPeriod> {
  const created = await periodApi.create(maker, periodBody(packageId, window, rateAnnual, extra));
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const raised = await periodApi.raise(maker, created.body.period.id);
  if (raised.status !== 201) throw new Error(`raise failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(checker, raised.body.approvalRequest.id);
  if (approved.status !== 200) throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  return { periodId: created.body.period.id, approvalRequestId: raised.body.approvalRequest.id };
}

/** publishPeriod, then the accrual job's work done at once. */
export async function publishAndAccrue(maker: TestAdmin, checker: TestAdmin, packageId: string, window: { periodStart: string; periodEnd: string }, rateAnnual: string, extra: Record<string, unknown> = {}) {
  const published = await publishPeriod(maker, checker, packageId, window, rateAnnual, extra);
  const outcome = await accruePeriod(published.periodId);
  if (outcome !== "accrued") throw new Error(`accrual did not finish: ${outcome}`);
  return published;
}

export async function twoAdmins() {
  return { maker: await createAdminWith(["finance_admin"]), checker: await createAdminWith(["admin"]) };
}

export async function distributionsOf(investmentId: string) {
  return prisma.distribution.findMany({ where: { investmentId }, include: { profitPeriod: true }, orderBy: { profitPeriod: { periodEnd: "asc" } } });
}
