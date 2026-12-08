import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { buildPool, createAdminWith, createPooledInvestment, createPoolPackage, payInvestment, pendingPoolRequest, approveRequest } from "../factories/pools";

const get = (admin: { headers: Record<string, string> }, path: string, query: Record<string, string> = {}) => request(app).get(path).query(query).set(admin.headers);
const ids = (res: request.Response) => res.body.investments.map((i: { id: string }) => i.id).sort();

describe("the Investments screen: Pool ID column, Unassigned filter, package filter", () => {
  it("lists each investment's pool and whether its investor accepted pooling", async () => {
    const admin = await createAdminWith(["admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const ordinary = await createPooledInvestment({ packageId: built.pkg.id, consent: false, principal: "60000.00" });
    const rows = (await get(admin, "/admin/investments")).body.investments as { id: string; pool: unknown; poolingAccepted: boolean; statusLabel: string | null }[];
    for (const m of built.members) expect(rows.find((r) => r.id === m.investment.id)).toMatchObject({ pool: { id: built.pool.id, internalRef: built.pool.internalRef }, poolingAccepted: true, statusLabel: null });
    expect(rows.find((r) => r.id === ordinary.investment.id)).toMatchObject({ pool: null, poolingAccepted: false, statusLabel: null });
  });

  it("Unassigned means: accepted pooling, in no pool, signed and not yet activated or closed", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const waiting = await createPooledInvestment({ packageId: pkg.id });
    const paid = await createPooledInvestment({ packageId: pkg.id });
    await payInvestment(paid.investment, paid.investorProfile.fullName);
    const signedOnly = await createPooledInvestment({ packageId: pkg.id, status: "docs_signed" });
    const draft = await createPooledInvestment({ packageId: pkg.id, status: "draft" });
    const noConsent = await createPooledInvestment({ packageId: pkg.id, consent: false });
    const { prisma } = await import("../../src/lib/prisma");
    const closed = await createPooledInvestment({ packageId: pkg.id });
    await prisma.investment.update({ where: { id: closed.investment.id }, data: { status: "cancelled" } });
    const inPool = await buildPool({ count: 2, pkg });

    const unassigned = await get(admin, "/admin/investments", { pool: "unassigned" });
    expect(ids(unassigned)).toEqual([waiting.investment.id, paid.investment.id, signedOnly.investment.id].sort());
    expect(unassigned.body.total).toBe(3);
    const paidRow = unassigned.body.investments.find((i: { id: string }) => i.id === paid.investment.id);
    expect(paidRow).toMatchObject({ status: "funding_received", statusLabel: "Funded — waiting for pool" });
    const assigned = await get(admin, "/admin/investments", { pool: "assigned" });
    expect(ids(assigned)).toEqual(inPool.members.map((m) => m.investment.id).sort());
    expect(ids(await get(admin, "/admin/investments", { poolId: inPool.pool.id }))).toEqual(ids(assigned));
    // Combined with the other filters, and the package filter finds the candidates for one pool.
    expect(ids(await get(admin, "/admin/investments", { pool: "unassigned", status: "funding_received" }))).toEqual([paid.investment.id]);
    expect(ids(await get(admin, "/admin/investments", { pool: "unassigned", packageId: pkg.id })).length).toBe(3);
    const other = await createPoolPackage();
    expect((await get(admin, "/admin/investments", { pool: "unassigned", packageId: other.pkg.id })).body.total).toBe(0);
    for (const bad of [{ pool: "maybe" }, { poolId: "nope" }, { packageId: "nope" }]) expect((await get(admin, "/admin/investments", bad)).status).toBe(422);
    expect([draft, noConsent].length).toBe(2);
  });

  it("the investment's detail names its pool and the text the investor accepted", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const m = built.members[0];
    const detail = (await get(admin, `/admin/investments/${m.investment.id}`)).body.investment;
    expect(detail).toMatchObject({ poolingAccepted: true, pool: { id: built.pool.id, internalRef: built.pool.internalRef, status: "forming", memberCount: 2 }, statusLabel: null });
    expect(detail.poolingAcceptedText).toContain("pooling");
    expect(detail.poolingAcceptedAt).toEqual(expect.any(String));
    await payInvestment(m.investment, m.investorProfile.fullName);
    expect((await get(admin, `/admin/investments/${m.investment.id}`)).body.investment.statusLabel).toBe("Funded — waiting for pool");
  });
});

describe("the admin dashboard", () => {
  it("counts the same Unassigned list its link opens, for the payments roles only", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    for (let i = 0; i < 3; i += 1) await createPooledInvestment({ packageId: pkg.id });
    const board = (await get(admin, "/admin/dashboard")).body;
    const item = board.workQueue.find((x: { key: string }) => x.key === "pooled_investments_unassigned");
    expect(item).toMatchObject({ count: 3, link: { method: "GET", path: "/admin/investments", query: { pool: "unassigned" } } });
    const list = await get(admin, item.link.path, item.link.query);
    expect(list.body.total).toBe(item.count);
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await get(compliance, "/admin/dashboard")).body.workQueue.some((x: { key: string }) => x.key === "pooled_investments_unassigned")).toBe(false);
  });

  it("a pool's activation counts as one approval waiting for a decision, not one per member", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00", fund: true });
    const approver = await createAdminWith(["admin"]);
    const board = (await get(approver, "/admin/dashboard")).body;
    expect(board.workQueue.find((x: { key: string }) => x.key === "approvals_pending_decision").count).toBe(1);
    const listed = (await get(approver, "/admin/approvals")).body.approvalRequests as { entityType: string; entityId: string; subject: { internalRef: string } }[];
    expect(listed.filter((r) => r.entityType === "investment_pool")).toHaveLength(1);
    expect(listed.find((r) => r.entityType === "investment_pool")?.subject.internalRef).toBe(built.pool.internalRef);
    expect(listed.some((r) => r.entityType === "investment")).toBe(false);
    expect((await pendingPoolRequest(built.pool.id))!.id).toBeTruthy();
    await approveRequest(approver, (await pendingPoolRequest(built.pool.id))!.id);
  });
});
