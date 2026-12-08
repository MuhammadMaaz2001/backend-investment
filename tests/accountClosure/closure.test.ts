import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { findClosureBlockers } from "../../src/accountClosure/blockers";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { issueRefreshToken, peekRefreshToken } from "../../src/security/refreshTokens";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { createAdmin, createApprovedInvestor, createUser, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { createActiveInvestment } from "../factories/dashboard";
import { createTestInvestment } from "../factories/investments";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";

const asAdmin = async (roles: string[] = ["admin"]) => {
  const { user } = await createAdmin({ roles });
  return { user, headers: authHeaderFor(user.id, { roles }) };
};
const ask = (userId: string, body: object = {}) => request(app).post("/account-closure").set(authHeaderFor(userId)).send(body);

describe("investor: ask, see the status, cancel", () => {
  it("asks (201), is told the same request when asking again (200), sees its status, and the admins are told", async () => {
    const { user } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });

    expect((await request(app).get("/account-closure").set(authHeaderFor(user.id))).body).toEqual({ request: null });

    const first = await ask(user.id, { reason: "I no longer need it" });
    expect(first.status).toBe(201);
    expect(first.body.request).toMatchObject({ status: "pending", reason: "I no longer need it", decidedAt: null, decisionReason: null });
    const again = await ask(user.id);
    expect(again.status).toBe(200);
    expect(again.body.request.id).toBe(first.body.request.id);
    expect(await prisma.accountClosureRequest.count({ where: { userId: user.id } })).toBe(1);

    expect((await request(app).get("/account-closure").set(authHeaderFor(user.id))).body.request.id).toBe(first.body.request.id);
    expect(await prisma.auditLog.count({ where: { action: "account_closure_requested", actor: user.id } })).toBe(1);

    // Told once each: admin and super admin, in the app and by email; not the finance admin.
    for (const who of [admin, superAdmin]) {
      const rows = await prisma.notification.findMany({ where: { userId: who.id, type: "account.closure_requested" } });
      expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    }
    expect(await prisma.notification.count({ where: { userId: finance.id, type: "account.closure_requested" } })).toBe(0);
    // The investor is not told anything yet.
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);
  });

  it("cancels while pending, then may ask again; cancelling with nothing pending is a 409", async () => {
    const { user } = await createUser();
    expect((await request(app).post("/account-closure/cancel").set(authHeaderFor(user.id))).status).toBe(409);
    await ask(user.id);
    const cancelled = await request(app).post("/account-closure/cancel").set(authHeaderFor(user.id));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.request).toMatchObject({ status: "cancelled", cancelledAt: expect.any(String) });
    expect(await prisma.auditLog.count({ where: { action: "account_closure_cancelled", actor: user.id } })).toBe(1);
    expect((await request(app).post("/account-closure/cancel").set(authHeaderFor(user.id))).status).toBe(409);
    expect((await ask(user.id)).status).toBe(201);
  });

  it("limits how often an investor can ask in a day", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 3; i += 1) {
      expect((await ask(user.id)).status).toBe(201);
      expect((await request(app).post("/account-closure/cancel").set(authHeaderFor(user.id))).status).toBe(200);
    }
    const fourth = await ask(user.id);
    expect(fourth.status).toBe(429);
    expect(fourth.headers["retry-after"]).toBeDefined();
  });

  it("is ownership-scoped (nothing names an investor), and closed to other roles", async () => {
    const { user: a } = await createUser();
    const { user: b } = await createUser();
    await ask(a.id, { reason: "mine" });
    expect((await request(app).get("/account-closure").set(authHeaderFor(b.id))).body).toEqual({ request: null });
    expect((await request(app).post("/account-closure/cancel").set(authHeaderFor(b.id))).status).toBe(409);
    expect((await prisma.accountClosureRequest.findFirstOrThrow({ where: { userId: a.id } })).status).toBe("pending");

    const { user: admin } = await createAdmin();
    expect((await request(app).get("/account-closure")).status).toBe(401);
    expect((await request(app).get("/account-closure").set(authHeaderFor(admin.id, { roles: ["admin"] }))).status).toBe(403);
    expect((await request(app).post("/account-closure").set(authHeaderFor(admin.id, { roles: ["super_admin"] })).send({})).status).toBe(403);
    expect((await request(app).post("/account-closure").set(authHeaderFor(a.id)).send({ reason: "x", investorId: "someone" })).status).toBe(422);
    expect((await request(app).post("/account-closure").set(authHeaderFor(a.id)).send({ reason: "x".repeat(1001) })).status).toBe(422);
  });
});

describe("admin: queue, detail and blockers", () => {
  it("lists pending requests oldest first with the investor, and filters by status", async () => {
    const { headers } = await asAdmin();
    const { user: first, investorProfile } = await createUser({ fullName: "First Asker" });
    const { user: second } = await createUser({ fullName: "Second Asker" });
    await ask(first.id);
    await new Promise((r) => setTimeout(r, 5));
    await ask(second.id);

    const list = await request(app).get("/admin/account-closures").set(headers);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    expect(list.body.requests.map((r: { investor: { fullName: string } }) => r.investor.fullName)).toEqual(["First Asker", "Second Asker"]);
    expect(list.body.requests[0].investor).toMatchObject({ id: investorProfile.id, email: first.email });
    expect((await request(app).get("/admin/account-closures?status=approved").set(headers)).body.total).toBe(0);
    expect((await request(app).get("/admin/account-closures?status=all").set(headers)).body.total).toBe(2);
    expect((await request(app).get("/admin/account-closures?status=nonsense").set(headers)).status).toBe(422);
  });

  it("detail shows what stands in the way: an open investment and the money still held, in plain words", async () => {
    const { headers } = await asAdmin();
    const active = await createActiveInvestment({ principal: "60000.00" });
    const userId = active.investorProfile.userId;
    await ask(userId);
    const row = await prisma.accountClosureRequest.findFirstOrThrow({ where: { userId } });

    const res = await request(app).get(`/admin/account-closures/${row.id}`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.request.canApprove).toBe(false);
    const kinds = res.body.request.blockers.map((b: { kind: string }) => b.kind);
    expect(kinds).toContain("investment_not_closed");
    expect(kinds).toContain("money_owed");
    const money = res.body.request.blockers.find((b: { ledgerAccount: string | null }) => b.ledgerAccount === "locked_principal");
    expect(money).toMatchObject({ kind: "money_owed", owed: "to_investor", amount: "60000.00" });
    for (const b of res.body.request.blockers) expect(b.message).not.toMatch(/[a-z]+_[a-z]+/);
    expect(res.body.request.investor).toMatchObject({ email: active.user.email, accountStatus: "active" });
    // Opening a request is audited (it shows an investor's details).
    expect(await prisma.auditLog.count({ where: { action: "account_closure_viewed", entityId: row.id } })).toBe(1);
  });

  it("counts a refund, a payout line and a withdrawal still in flight, but not finished ones, drafts or cancelled investments", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const draft = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "draft" });
    const cancelled = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "cancelled" });
    const reversed = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "funding_reversed" });
    expect(await prisma.$transaction((tx) => findClosureBlockers(tx, investorProfile.id))).toEqual([]);

    const now = new Date();
    const settle = (status: "settled" | "rejected") =>
      prisma.maturitySettlement.create({
        data: { investmentId: draft.id, investorId: investorProfile.id, kind: "maturity", status, principalUnlocked: "100.00", amountDue: "100.00", effectiveDate: now, raisedBy: user.id, settledAt: status === "settled" ? now : null, createdAt: now, updatedAt: now },
      });
    const rejected = await settle("rejected");
    const settled = await settle("settled");
    const withdrawal = (settlementId: string, amount: string, status: "pending_approval" | "approved" | "sent" | "failed" | "held" | "paid" | "rejected" | "cancelled") =>
      prisma.withdrawal.create({ data: { investorId: investorProfile.id, investmentId: draft.id, settlementId, amount, kind: "principal", status, ...(status === "held" ? { heldReason: "admin_hold" } : {}), createdAt: now, updatedAt: now } });
    await withdrawal(rejected.id, "11.00", "paid");
    await withdrawal(rejected.id, "12.00", "rejected");
    await withdrawal(rejected.id, "13.00", "cancelled");
    await withdrawal(settled.id, "10.00", "pending_approval");
    const day = new Date("2026-06-30");
    await prisma.payout.create({ data: { investmentId: cancelled.id, status: "held", heldReason: "investment_not_payable", heldAt: now, cadenceEnd: day, coveredFrom: day, coveredThrough: day, grossAmount: "75.00", netAmount: "75.00", createdAt: now, updatedAt: now } });
    await prisma.payout.create({ data: { investmentId: cancelled.id, status: "paid", cadenceEnd: day, coveredFrom: day, coveredThrough: day, grossAmount: "76.00", netAmount: "76.00", createdAt: now, updatedAt: now } });
    await prisma.refund.create({
      data: {
        source: "investment",
        status: "queued",
        investmentId: reversed.id,
        investorId: investorProfile.id,
        amount: "500.00",
        currency: "USD",
        reason: "test",
        destination: { accountReference: "1234" },
        requestedBy: user.id,
        createdAt: now,
        updatedAt: now,
      },
    });

    const blockers = await prisma.$transaction((tx) => findClosureBlockers(tx, investorProfile.id));
    expect(blockers.map((b) => [b.kind, b.amount, b.status])).toEqual([
      ["pending_refund", "500.00", "queued"],
      ["pending_payout", "75.00", "held"],
      ["pending_withdrawal", "10.00", "pending_approval"],
    ]);
    // Every in-flight status counts, not only the first two.
    for (const status of ["approved", "sent", "failed", "held"] as const) {
      await prisma.withdrawal.updateMany({ where: { settlementId: settled.id }, data: { status, heldReason: status === "held" ? "admin_hold" : null } });
      expect((await prisma.$transaction((tx) => findClosureBlockers(tx, investorProfile.id))).map((b) => [b.kind, b.status]).filter(([kind]) => kind === "pending_withdrawal")).toEqual([["pending_withdrawal", status]]);
    }
  });

  it("is closed to finance and compliance admins, investors and the unauthenticated, and 404s an unknown id", async () => {
    const { user } = await createUser();
    await ask(user.id);
    const row = await prisma.accountClosureRequest.findFirstOrThrow({ where: { userId: user.id } });
    const finance = await asAdmin(["finance_admin"]);
    const compliance = await asAdmin(["compliance_admin"]);
    for (const h of [finance.headers, compliance.headers, authHeaderFor(user.id)]) {
      expect((await request(app).get("/admin/account-closures").set(h)).status).toBe(403);
      expect((await request(app).get(`/admin/account-closures/${row.id}`).set(h)).status).toBe(403);
      expect((await request(app).post(`/admin/account-closures/${row.id}/approve`).set(h)).status).toBe(403);
      expect((await request(app).post(`/admin/account-closures/${row.id}/reject`).set(h).send({ reason: "no" })).status).toBe(403);
    }
    expect((await request(app).get("/admin/account-closures")).status).toBe(401);
    const { headers } = await asAdmin();
    expect((await request(app).get("/admin/account-closures/00000000-0000-4000-8000-000000000000").set(headers)).status).toBe(404);
    expect((await request(app).get("/admin/account-closures/not-a-uuid").set(headers)).status).toBe(422);
    expect((await prisma.accountClosureRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("pending");
  });
});

describe("admin: approve and reject", () => {
  it("refuses to approve while anything stands in the way, and changes nothing", async () => {
    const { headers } = await asAdmin();
    const active = await createActiveInvestment();
    const userId = active.investorProfile.userId;
    await ask(userId);
    const row = await prisma.accountClosureRequest.findFirstOrThrow({ where: { userId } });

    const res = await request(app).post(`/admin/account-closures/${row.id}/approve`).set(headers);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ACCOUNT_CLOSURE_BLOCKED");
    expect(res.body.error.details.blockers.length).toBeGreaterThan(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).status).toBe("active");
    expect((await prisma.accountClosureRequest.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("pending");
    expect(await prisma.auditLog.count({ where: { action: "account_closure_approved" } })).toBe(0);
  });

  it("approves a clean account: closed, sessions ended at once, sign-in refused, the investor emailed, nothing deleted", async () => {
    const { user: admin, headers } = await asAdmin();
    const clean = await createApprovedInvestor();
    const token = await issueRefreshToken(clean.user.id, 0);
    const ask1 = await ask(clean.user.id);
    expect(ask1.status).toBe(201);

    const res = await request(app).post(`/admin/account-closures/${ask1.body.request.id}/approve`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "approved", decidedBy: { id: admin.id }, canApprove: false, investor: { accountStatus: "closed" } });

    const closed = await prisma.user.findUniqueOrThrow({ where: { id: clean.user.id } });
    expect(closed.status).toBe("closed");
    expect(closed.tokenVersion).toBe(1);
    // Nothing deleted.
    expect(await prisma.investorProfile.count({ where: { id: clean.investorProfile.id } })).toBe(1);
    expect(await prisma.kycProfile.count({ where: { investorId: clean.investorProfile.id } })).toBe(1);

    // Sessions: the family is gone, and neither refresh nor sign-in works (web and mobile).
    expect(await peekRefreshToken(token)).toBeNull();
    expect((await request(app).post("/auth/refresh").set("Cookie", `refreshToken=${token}`)).status).toBe(401);
    for (const path of ["/auth/login", "/auth/mobile/login"]) {
      const login = await request(app).post(path).send({ email: clean.user.email, password: DEFAULT_TEST_PASSWORD });
      expect(login.status, path).toBe(403);
      expect(login.body.error.message).toBe("This account has been closed.");
    }
    // No password reset for a closed account.
    sentEmails.length = 0;
    await request(app).post("/auth/forgot-password").send({ email: clean.user.email });
    expect(sentEmails.filter((e) => e.to === clean.user.email)).toEqual([]);

    // The investor is emailed (the one email an investor gets about this), and told nothing in the app.
    const rows = await prisma.notification.findMany({ where: { userId: clean.user.id } });
    expect(rows.map((r) => [r.type, r.channel])).toEqual([["investor.account_closed", "email"]]);
    await dispatchNotification(rows[0].id);
    const mail = sentEmails.find((e) => e.to === clean.user.email);
    expect(mail?.subject).toBe("Your Investment Portal account has been closed");
    expect(mail?.body).not.toMatch(/\$|USD|balance/i);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "account_closure_approved", entityId: ask1.body.request.id } });
    expect(audit.actor).toBe(admin.id);
    expect(audit.details).not.toContain(clean.user.email);

    // Decided: it cannot be decided again, cancelled or changed.
    expect((await request(app).post(`/admin/account-closures/${ask1.body.request.id}/approve`).set(headers)).status).toBe(409);
    expect((await request(app).post(`/admin/account-closures/${ask1.body.request.id}/reject`).set(headers).send({ reason: "late" })).status).toBe(409);
    await expect(prisma.accountClosureRequest.update({ where: { id: ask1.body.request.id }, data: { reason: "edited" } })).rejects.toThrow();
  });

  it("approving cancels the investor's draft investments in the same transaction, with an event and an audit entry each; others are left alone", async () => {
    const { user: admin, headers } = await asAdmin();
    const { user, investorProfile } = await createApprovedInvestor();
    const other = await createApprovedInvestor();
    const category = await createCategory();
    const pkgA = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const pkgB = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const draftA = await createTestInvestment({ investorId: investorProfile.id, packageId: pkgA.package.id, status: "draft" });
    const draftB = await createTestInvestment({ investorId: investorProfile.id, packageId: pkgB.package.id, status: "draft" });
    const alreadyCancelled = await createTestInvestment({ investorId: investorProfile.id, packageId: pkgA.package.id, status: "cancelled" });
    const othersDraft = await createTestInvestment({ investorId: other.investorProfile.id, packageId: pkgA.package.id, status: "draft" });
    const made = await ask(user.id);

    const res = await request(app).post(`/admin/account-closures/${made.body.request.id}/approve`).set(headers);
    expect(res.status).toBe(200);

    for (const draft of [draftA, draftB]) {
      expect((await prisma.investment.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("cancelled");
      const events = await prisma.investmentEvent.findMany({ where: { investmentId: draft.id, type: "cancelled_by_account_closure" } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ fromStatus: "draft", toStatus: "cancelled", actorKind: "admin", actorId: admin.id });
      expect(await prisma.auditLog.count({ where: { action: "investment_cancelled_by_account_closure", entityId: draft.id, actor: admin.id } })).toBe(1);
    }
    // Only this investor's drafts; an investment already cancelled gets no second event.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: othersDraft.id } })).status).toBe("draft");
    expect(await prisma.investmentEvent.count({ where: { investmentId: alreadyCancelled.id, type: "cancelled_by_account_closure" } })).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "account_closure_approved", entityId: made.body.request.id } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ draftInvestmentsCancelled: 2 });
  });

  it("a refused approval (blocked) cancels no draft", async () => {
    const { headers } = await asAdmin();
    const { user, investorProfile } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const pkg2 = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const draft = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "draft" });
    await createTestInvestment({ investorId: investorProfile.id, packageId: pkg2.package.id, status: "pending_funding" });
    const made = await ask(user.id);
    expect((await request(app).post(`/admin/account-closures/${made.body.request.id}/approve`).set(headers)).status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("draft");
    expect(await prisma.investmentEvent.count({ where: { investmentId: draft.id, type: "cancelled_by_account_closure" } })).toBe(0);
  });

  it("the super admin can decide too", async () => {
    const { headers } = await asAdmin(["super_admin"]);
    const clean = await createApprovedInvestor();
    const made = await ask(clean.user.id);
    expect((await request(app).post(`/admin/account-closures/${made.body.request.id}/approve`).set(headers)).status).toBe(200);
  });

  it("rejects with a reason the investor sees and a bell entry, never naming the admin; the account is untouched", async () => {
    const { user: admin, headers } = await asAdmin();
    const { user } = await createUser();
    const made = await ask(user.id);
    const id = made.body.request.id as string;

    expect((await request(app).post(`/admin/account-closures/${id}/reject`).set(headers).send({})).status).toBe(422);
    expect((await request(app).post(`/admin/account-closures/${id}/reject`).set(headers).send({ reason: "   " })).status).toBe(422);

    const res = await request(app).post(`/admin/account-closures/${id}/reject`).set(headers).send({ reason: "You still have an open payout." });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "rejected", decisionReason: "You still have an open payout.", decidedBy: { id: admin.id } });

    const own = await request(app).get("/account-closure").set(authHeaderFor(user.id));
    expect(own.body.request).toMatchObject({ status: "rejected", decisionReason: "You still have an open payout." });
    expect(JSON.stringify(own.body)).not.toContain(admin.id);

    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.body.items).toHaveLength(1);
    expect(bell.body.items[0]).toMatchObject({ type: "investor.account_closure_rejected", link: { type: "account_closure", id } });
    expect(JSON.stringify(bell.body)).not.toContain("open payout");
    expect(await prisma.notification.count({ where: { userId: user.id, channel: "email" } })).toBe(0);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe("active");
    expect(await prisma.auditLog.count({ where: { action: "account_closure_rejected", entityId: id, actor: admin.id } })).toBe(1);
    // After a rejection the investor may ask again.
    expect((await ask(user.id)).status).toBe(201);
  });

  it("an investor's cancel and an admin's decision cannot both win", async () => {
    const { headers } = await asAdmin();
    const clean = await createApprovedInvestor();
    const made = await ask(clean.user.id);
    const results = await Promise.all([
      request(app).post("/account-closure/cancel").set(authHeaderFor(clean.user.id)),
      request(app).post(`/admin/account-closures/${made.body.request.id}/approve`).set(headers),
    ]);
    const final = await prisma.accountClosureRequest.findUniqueOrThrow({ where: { id: made.body.request.id } });
    expect(["approved", "cancelled"]).toContain(final.status);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: clean.user.id } });
    expect(user.status).toBe(final.status === "approved" ? "closed" : "active");
  });
});
