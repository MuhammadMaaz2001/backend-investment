import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createCategory, createPublishedPackageWithAllocations } from "./catalog";
import { createTestInvestment } from "./investments";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, deliverDeposit, rejectRequest, type TestAdmin } from "./refunds";

/** Fixtures for pooled investments (pools/). Funding goes through the real webhook route, activation through the real approval. */

export const POOLING_HTML = "<p>By pooling, your investment is held with other investors in the same package.</p>";

/** Writes the pooling settings row directly (the authoring endpoints have their own tests). */
export async function authorPoolingDisclaimer(html: string = POOLING_HTML, extra: { minMemberAmount?: string; waitingAlertAfterDays?: number; waitingAlertRepeatDays?: number; version?: number } = {}) {
  const admin = await createAdminWith(["admin"]);
  const now = new Date();
  const data = { disclaimerHtml: html, version: extra.version ?? 1, minMemberAmount: extra.minMemberAmount ?? null, waitingAlertAfterDays: extra.waitingAlertAfterDays ?? null, waitingAlertRepeatDays: extra.waitingAlertRepeatDays ?? null, updatedBy: admin.user.id, updatedAt: now };
  await prisma.poolingSettings.upsert({ where: { id: true }, create: { id: true, ...data }, update: data });
  return admin;
}

/** A published package across `weights.length` categories. `minInvestment` defaults to 50,000. `tiers` makes it a dynamic (Multi-Asset Fund) package. */
export async function createPoolPackage(options: { minInvestment?: string; dynamic?: boolean; weights?: string[]; name?: string } = {}) {
  const weights = options.weights ?? ["0.6000", "0.4000"];
  const categories = [];
  for (let i = 0; i < weights.length; i += 1) categories.push(await createCategory({ name: `Pool category ${i + 1} ${Math.random().toString(36).slice(2, 7)}` }));
  const created = await createPublishedPackageWithAllocations({
    allocations: categories.map((c, i) => ({ categoryId: c.id, weight: weights[i] })),
    isDynamic: options.dynamic,
    name: options.name,
  });
  if (options.minInvestment) await prisma.package.update({ where: { id: created.package.id }, data: { minInvestment: options.minInvestment } });
  return { pkg: created.package, categories };
}

let investorCounter = 0;
let triggerOff: Promise<unknown> = Promise.resolve();

/**
 * An investment whose investor accepted pooling (so it is under the package minimum), signed and waiting for its payment. It is built directly, in the
 * state the real flow leaves it in after signing; `status: "docs_signed"` or a draft can be asked for.
 */
export async function createPooledInvestment(options: {
  packageId: string;
  principal?: string;
  chosenTenureYears?: number;
  status?: "draft" | "docs_signed" | "pending_funding";
  consent?: boolean;
  investor?: Awaited<ReturnType<typeof createInvestorWithPayoutAccount>>;
}) {
  investorCounter += 1;
  const investor = options.investor ?? (await createInvestorWithPayoutAccount({ fullName: `Pool Investor ${investorCounter}` }));
  const created = await createTestInvestment({
    investorId: investor.investorProfile.id,
    packageId: options.packageId,
    principal: options.principal ?? "20000.00",
    status: options.status ?? "pending_funding",
    chosenTenureYears: options.chosenTenureYears,
  });
  // The real flow records the consent while the investment is a draft, before it is signed. A fixture that starts past signing has to write it
  // there, so the trigger that freezes it after the draft stage is stepped over for this one statement.
  // Serialised: two fixtures built at once (Promise.all) must not switch the trigger off and on across each other.
  const write = triggerOff.then(async () => {
    await prisma.$executeRaw`ALTER TABLE investments DISABLE TRIGGER investments_pool_rules_trg`;
    try {
      await prisma.investment.update({
        where: { id: created.id },
        data: {
          payoutFrequency: "quarterly",
          ...(options.consent === false ? {} : { poolingAcceptedAt: new Date(), poolingAcceptedText: POOLING_HTML }),
        },
      });
    } finally {
      await prisma.$executeRaw`ALTER TABLE investments ENABLE TRIGGER investments_pool_rules_trg`;
    }
  });
  triggerOff = write.catch(() => undefined);
  await write;
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: created.id } });
  return { ...investor, investment };
}

/** Delivers the member's payment through the webhook (default: its exact principal). */
export async function payInvestment(investment: { internalRef: string; principal: { toString(): string } }, investorName: string, amount?: number) {
  return deliverDeposit({ amount: amount ?? Number(investment.principal.toString()), reference: investment.internalRef, payerName: investorName });
}

export const poolApi = {
  list: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/pools").query(query).set(admin.headers),
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/pools/${id}`).set(admin.headers),
  create: (admin: TestAdmin, investmentIds: string[]) => request(app).post("/admin/pools").set(admin.headers).send({ investmentIds }),
  add: (admin: TestAdmin, id: string, investmentId: string) => request(app).post(`/admin/pools/${id}/members`).set(admin.headers).send({ investmentId }),
  remove: (admin: TestAdmin, id: string, investmentId: string, reason = "Replaced from the waiting list") =>
    request(app).post(`/admin/pools/${id}/members/${investmentId}/remove`).set(admin.headers).send({ reason }),
  replace: (admin: TestAdmin, id: string, removeInvestmentId: string, addInvestmentId: string, reason = "Swapped for a better fit") =>
    request(app).post(`/admin/pools/${id}/members/replace`).set(admin.headers).send({ removeInvestmentId, addInvestmentId, reason }),
  dissolve: (admin: TestAdmin, id: string, reason = "No longer needed") => request(app).post(`/admin/pools/${id}/dissolve`).set(admin.headers).send({ reason }),
  reopen: (admin: TestAdmin, id: string) => request(app).post(`/admin/pools/${id}/reopen`).set(admin.headers).send({}),
  settings: (admin: TestAdmin) => request(app).get("/admin/pools/settings").set(admin.headers),
  saveSettings: (admin: TestAdmin, body: Record<string, unknown>) => request(app).put("/admin/pools/settings").set(admin.headers).send(body),
  saveDisclaimer: (admin: TestAdmin, html: string) => request(app).put("/admin/pools/settings/disclaimer").set(admin.headers).send({ html }),
};

/** The pool's pending activation request, if any. */
export async function pendingPoolRequest(poolId: string) {
  return prisma.approvalRequest.findFirst({ where: { entityType: "investment_pool", entityId: poolId, action: "activate", status: "pending" } });
}

export interface BuiltPool {
  pool: { id: string; internalRef: string };
  members: Awaited<ReturnType<typeof createPooledInvestment>>[];
  creator: TestAdmin;
  pkg: Awaited<ReturnType<typeof createPoolPackage>>["pkg"];
}

/** A pool of `count` investments of `principal` each, created by a finance admin; with `fund` every member's payment has arrived (so the pool is ready). */
export async function buildPool(options: { count?: number; principal?: string; fund?: boolean; pkg?: Awaited<ReturnType<typeof createPoolPackage>>["pkg"]; creator?: TestAdmin } = {}): Promise<BuiltPool> {
  const pkg = options.pkg ?? (await createPoolPackage()).pkg;
  const creator = options.creator ?? (await createAdminWith(["finance_admin"]));
  const members = [];
  for (let i = 0; i < (options.count ?? 2); i += 1) members.push(await createPooledInvestment({ packageId: pkg.id, principal: options.principal ?? "25000.00" }));
  const res = await poolApi.create(creator, members.map((m) => m.investment.id));
  if (res.status !== 201) throw new Error(`pool creation failed: ${res.status} ${JSON.stringify(res.body)}`);
  if (options.fund) for (const m of members) await payInvestment(m.investment, m.investorProfile.fullName);
  return { pool: { id: res.body.pool.id, internalRef: res.body.pool.internalRef }, members, creator, pkg };
}

export { approveRequest, createAdminWith, rejectRequest };
