import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runMaturityPass } from "../../src/maturity/job";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { followLink, listSize } from "../factories/dashboard";

// The admin side of maturity: the list, the investor's notice, and the dashboard items that count the same lists.

const NOW = new Date();
const dayFromNow = (n: number) => new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + n)).toISOString().slice(0, 10);
const list = (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/maturity/investments").query(query).set(admin.headers);
const notice = (admin: TestAdmin, id: string) => request(app).post(`/admin/maturity/investments/${id}/notice`).set(admin.headers).send({});

async function making(packageId: string, maturityInDays: number, fullName = "Amara Okafor") {
  return createActiveFor(packageId, { start: "2024-01-01", maturity: dayFromNow(maturityInDays), fullName });
}

/** A settlement row as the settlement step will write it (a plain figure set that satisfies the table's checks). */
async function settlementRow(investmentId: string, investorId: string, status: "pending_approval" | "settled" | "rejected" | "cancelled", raisedBy: string) {
  const now = new Date();
  return prisma.maturitySettlement.create({
    data: {
      investmentId,
      investorId,
      kind: "maturity",
      status,
      principalUnlocked: "100000.00",
      amountDue: "100000.00",
      effectiveDate: now,
      raisedBy,
      settledAt: status === "settled" ? now : null,
      createdAt: now,
      updatedAt: now,
    },
  });
}

describe("GET /admin/maturity/investments", () => {
  it("lists upcoming investments soonest first with the days left, and is for the payments roles only", async () => {
    const { pkg } = await createReturnsPackage();
    const finance = await createAdminWith(["finance_admin"]);
    const a = await making(pkg.id, 20, "Later Lola");
    const b = await making(pkg.id, 5, "Sooner Sade");
    await createActiveFor(pkg.id, { start: "2024-01-01", maturity: dayFromNow(400) }).then((x) => x.investment);

    const res = await list(finance);
    expect(res.status).toBe(200);
    expect(res.body.investments.map((r: { id: string }) => r.id).slice(0, 2)).toEqual([b.investment.id, a.investment.id]);
    expect(res.body.investments[0]).toMatchObject({ state: "upcoming", status: "active", daysToMaturity: 5, noticeSentAt: null, alertRaisedAt: null, settlement: null, investor: { fullName: "Sooner Sade" } });
    expect(res.body.investments[0].investor.rfid === null || typeof res.body.investments[0].investor.rfid === "string").toBe(true);
    expect(res.body.total).toBe(3);

    expect((await list(finance, { withinDays: "30" })).body.total).toBe(2);
    expect((await list(finance, { withinDays: "5" })).body.total).toBe(1);
    expect((await list(finance, { page: "2", pageSize: "2" })).body.investments).toHaveLength(1);

    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await list(compliance)).status).toBe(403);
    const investor = await createUser();
    expect((await request(app).get("/admin/maturity/investments").set(authHeaderFor(investor.user.id))).status).toBe(403);
    expect((await request(app).get("/admin/maturity/investments")).status).toBe(401);
    expect((await list(finance, { state: "bogus" })).status).toBe(422);
    expect((await list(finance, { withinDays: "-1" })).status).toBe(422);
  });

  it("separates the states: matured with nothing raised, settling, settled; a rejected or cancelled settlement leaves it awaiting settlement again", async () => {
    const { pkg } = await createReturnsPackage();
    const admin = await createAdminWith(["admin"]);
    const awaiting = await making(pkg.id, -2);
    const settling = await making(pkg.id, -2);
    const settled = await making(pkg.id, -2);
    const redone = await making(pkg.id, -2);
    await making(pkg.id, 60); // still running
    await runMaturityPass();
    await settlementRow(settling.investment.id, settling.investorProfile.id, "pending_approval", admin.user.id);
    await settlementRow(settled.investment.id, settled.investorProfile.id, "settled", admin.user.id);
    await settlementRow(redone.investment.id, redone.investorProfile.id, "rejected", admin.user.id);

    const ids = async (state: string) => (await list(admin, { state })).body.investments.map((r: { id: string }) => r.id).sort();
    expect(await ids("awaiting_settlement")).toEqual([awaiting.investment.id, redone.investment.id].sort());
    expect(await ids("settling")).toEqual([settling.investment.id]);
    expect(await ids("settled")).toEqual([settled.investment.id]);
    expect((await list(admin, { state: "all" })).body.total).toBe(5);
    const row = (await list(admin, { state: "settled" })).body.investments[0];
    expect(row).toMatchObject({ state: "settled", status: "matured", settlement: { status: "settled" } });
    expect(row.daysToMaturity).toBeLessThanOrEqual(0);
  });
});

describe("POST /admin/maturity/investments/:id/notice", () => {
  it("tells the investor in the app only, once: a repeat is a 200 that sends nothing; the audit entry holds ids only", async () => {
    const { pkg } = await createReturnsPackage();
    const admin = await createAdminWith(["admin"]);
    const target = await making(pkg.id, 25);
    const other = await making(pkg.id, 25);
    await prisma.notification.deleteMany({});

    const first = await notice(admin, target.investment.id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ investmentId: target.investment.id, alreadySent: false });
    const rows = await prisma.notification.findMany({ where: { type: "investor.maturity_notice" } });
    expect(rows.map((r) => [r.userId, r.channel])).toEqual([[target.user.id, "in_app"]]);
    expect(JSON.stringify(rows[0].payload)).toBe(JSON.stringify({ investmentId: target.investment.id }));

    const row = await prisma.investment.findUniqueOrThrow({ where: { id: target.investment.id } });
    expect(row.maturityNoticeSentAt?.toISOString()).toBe(first.body.noticeSentAt);
    expect(row.maturityNoticeSentBy).toBe(admin.user.id);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: other.investment.id } })).maturityNoticeSentAt).toBeNull();

    const again = await notice(admin, target.investment.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ alreadySent: true, noticeSentAt: first.body.noticeSentAt });
    expect(await prisma.notification.count({ where: { type: "investor.maturity_notice" } })).toBe(1);

    const bell = await request(app).get("/notifications").set(authHeaderFor(target.user.id));
    expect(bell.body.items[0]).toMatchObject({ type: "investor.maturity_notice", title: "Your investment is approaching maturity", link: { type: "investment", id: target.investment.id } });
    const audits = await prisma.auditLog.findMany({ where: { action: "maturity_notice_sent", entityId: target.investment.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe(admin.user.id);
  });

  it("two admins sending at the same moment send one notice", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createAdminWith(["admin"]);
    const b = await createAdminWith(["super_admin"]);
    const target = await making(pkg.id, 10);
    const [x, y] = await Promise.all([notice(a, target.investment.id), notice(b, target.investment.id)]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect([x.body.alreadySent, y.body.alreadySent].sort()).toEqual([false, true]);
    expect(await prisma.notification.count({ where: { type: "investor.maturity_notice" } })).toBe(1);
  });

  it("works for a matured investment, refuses one that is not running, and is for admin and super admin only", async () => {
    const { pkg } = await createReturnsPackage();
    const admin = await createAdminWith(["admin"]);
    const matured = await making(pkg.id, -1);
    await runMaturityPass();
    expect((await notice(admin, matured.investment.id)).status).toBe(200);

    const draft = await making(pkg.id, 30);
    await prisma.investment.update({ where: { id: draft.investment.id }, data: { status: "draft" } });
    const refused = await notice(admin, draft.investment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("Only an investment that is running, or has matured, has a maturity notice to send.");

    const live = await making(pkg.id, 30);
    for (const roles of [["finance_admin"], ["compliance_admin"]]) expect((await notice(await createAdminWith(roles), live.investment.id)).status).toBe(403);
    const investor = await createUser();
    expect((await request(app).post(`/admin/maturity/investments/${live.investment.id}/notice`).set(authHeaderFor(investor.user.id)).send({})).status).toBe(403);
    expect((await notice(admin, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await request(app).post("/admin/maturity/investments/not-an-id/notice").set(admin.headers).send({})).status).toBe(422);
    expect(await prisma.notification.count({ where: { userId: live.user.id } })).toBe(0);
  });
});

describe("the dashboard's maturity items", () => {
  it("count exactly the rows the list their link opens returns, and shrink as the work is done", async () => {
    const { pkg } = await createReturnsPackage();
    const admin = await createAdminWith(["admin"]);
    const finance = await createAdminWith(["finance_admin"]);
    const soon = await making(pkg.id, 12);
    await making(pkg.id, 29);
    await making(pkg.id, 90);
    await making(pkg.id, -1);
    await runMaturityPass();

    const item = async (who: TestAdmin, key: string) => {
      const body = (await request(app).get("/admin/dashboard").set(who.headers)).body;
      return body.workQueue.find((i: { key: string }) => i.key === key) as { count: number; link: { path: string; query: Record<string, string> } };
    };
    const noNotice = await item(finance, "maturing_notice_not_sent");
    expect(noNotice.count).toBe(2);
    expect(listSize((await followLink(finance, noNotice.link)).body)).toBe(2);
    const awaiting = await item(finance, "matured_awaiting_settlement");
    expect(awaiting.count).toBe(1);
    expect(listSize((await followLink(finance, awaiting.link)).body)).toBe(1);

    await notice(admin, soon.investment.id);
    expect((await item(finance, "maturing_notice_not_sent")).count).toBe(1);
    // Compliance does not see the payments queue.
    const compliance = await createAdminWith(["compliance_admin"]);
    const keys = (await request(app).get("/admin/dashboard").set(compliance.headers)).body.workQueue.map((i: { key: string }) => i.key);
    expect(keys).not.toContain("maturing_notice_not_sent");
  });
});
