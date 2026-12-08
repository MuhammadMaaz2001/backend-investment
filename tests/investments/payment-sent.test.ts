import { env } from "../../src/config/env";
import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { InvestmentStatus } from "../../src/generated/prisma/client";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";

// A real BullMQ worker against the isolated test Redis DB, so the admin email is actually
// dispatched (notify -> enqueueDispatch -> job -> mailer) rather than assumed.
let worker: Worker;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

async function setup(status: InvestmentStatus = "docs_signed") {
  const { user, investorProfile } = await createApprovedInvestor();
  const { package: pkg } = await createPublishedPackageWithAllocations();
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.id, status });
  return { user, investorProfile, investment, headers: authHeaderFor(user.id, { roles: ["investor"] }) };
}

// The realistic route to "the investor has seen their instructions": the first funding-instructions
// read moves docs_signed -> pending_funding and freezes the bank details.
async function viewInstructions(investmentId: string, headers: Record<string, string>) {
  const res = await request(app).get(`/investments/${investmentId}/funding-instructions`).set(headers);
  expect(res.status).toBe(200);
}

async function ledgerCounts() {
  const [accounts, transactions, postings] = await Promise.all([
    prisma.ledgerAccount.count(),
    prisma.ledgerTransaction.count(),
    prisma.ledgerPosting.count(),
  ]);
  return { accounts, transactions, postings };
}

const declare = (id: string, headers: Record<string, string>) =>
  request(app).post(`/investments/${id}/payment-sent`).set(headers);

describe("Declaring a payment as sent", () => {
  it("records it and when, notifies admins, and posts nothing to the ledger or the investment", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);
    const { user: financeAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const { user: superAdmin } = await createAdmin({ roles: ["super_admin"] });
    const { user: complianceAdmin } = await createAdmin({ roles: ["compliance_admin"] });

    const before = await ledgerCounts();
    const started = Date.now();
    const res = await declare(investment.id, headers);
    expect(res.status).toBe(200);
    expect(res.body.investment.id).toBe(investment.id);
    expect(new Date(res.body.investment.paymentSentAt).getTime()).toBeGreaterThanOrEqual(started - 1000);

    // Information only: same status, no money recorded, ledger untouched, no reconciliation.
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } });
    expect(row.paymentSentAt).not.toBeNull();
    expect(row.status).toBe("pending_funding");
    expect(row.amountReceived).toBeNull();
    expect(await ledgerCounts()).toEqual(before);
    expect(await prisma.reconciliation.count()).toBe(0);
    expect(await prisma.paymentTransaction.count()).toBe(0);

    // Every payments admin is told; compliance (KYC-only) and the investor are not.
    const notified = (await prisma.notification.findMany({ where: { channel: "email", type: "investment.payment_declared" } })).map((n) => n.userId);
    expect(notified).toEqual(expect.arrayContaining([financeAdmin.id, admin.id, superAdmin.id]));
    expect(notified).not.toContain(complianceAdmin.id);
    expect(notified).toHaveLength(3);

    // The email is a static heads-up: no amounts, no reference, no names. The investment's id appears only in the button's link
    // (the approved deep link to the investment), never in the words.
    const recipients = [financeAdmin, admin, superAdmin];
    const isForAdmin = (e: { to: string }) => recipients.some((u) => u.email === e.to);
    await vi.waitFor(() => expect(sentEmails.filter(isForAdmin)).toHaveLength(3), { timeout: 5000, interval: 100 });
    const sent = sentEmails.filter(isForAdmin);
    for (const email of sent) {
      const message = email.body.split("\n\n")[1];
      const htmlWords = (email.html ?? "").replace(/href="[^"]*"/g, "");
      for (const secret of [investment.internalRef, investment.id, "50000", "50,000"]) {
        expect(`${email.subject}\n${message}`).not.toContain(secret);
        expect(htmlWords).not.toContain(secret);
      }
      expect(message).toMatch(/has not been received or confirmed yet/);
      expect(email.body).toContain(`Sign in: ${env.ADMIN_PORTAL_URL}/investments/${investment.id}`);
    }
  });

  it("declaring twice is a harmless repeat: same original time, no second notification", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);
    await createAdmin({ roles: ["finance_admin"] });

    const first = await declare(investment.id, headers);
    const second = await declare(investment.id, headers);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.investment.paymentSentAt).toBe(first.body.investment.paymentSentAt);
    expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(1);
  });

  it("two simultaneous declarations still notify admins only once", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);
    await createAdmin({ roles: ["finance_admin"] });

    const [a, b] = await Promise.all([declare(investment.id, headers), declare(investment.id, headers)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.investment.paymentSentAt).toBe(b.body.investment.paymentSentAt);
    expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(1);
  });

  it.each<InvestmentStatus>(["draft", "docs_signed"])("cannot be declared before payment instructions exist (%s)", async (status) => {
    const { investment, headers } = await setup(status);
    await createAdmin({ roles: ["finance_admin"] });

    const res = await declare(investment.id, headers);
    expect(res.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).paymentSentAt).toBeNull();
    expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(0);
  });

  it("cannot be declared without the instructions ever having been shown, even if the status says pending_funding", async () => {
    const { investment, headers } = await setup("pending_funding");
    const res = await declare(investment.id, headers);
    expect(res.status).toBe(409);
  });

  it.each<InvestmentStatus>(["funding_received", "pending_approval", "active", "funding_reversed", "cancelled"])(
    "cannot be declared once the investment is past the waiting-for-payment stage (%s)",
    async (status) => {
      const { investment, headers } = await setup(status);
      await createAdmin({ roles: ["finance_admin"] });

      const res = await declare(investment.id, headers);
      expect(res.status).toBe(409);
      expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).paymentSentAt).toBeNull();
      expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(0);
    },
  );

  describe("on a funding_shortfall investment (sending the difference)", () => {
    async function shortfallInvestment(declaredBefore: boolean) {
      const s = await setup();
      await viewInstructions(s.investment.id, s.headers);
      if (declaredBefore) await declare(s.investment.id, s.headers);
      await prisma.investment.update({ where: { id: s.investment.id }, data: { status: "funding_shortfall", amountReceived: "40000.00" } });
      return s;
    }

    it("can declare the top-up: recorded separately, original declaration kept, admins notified again, nothing moves", async () => {
      const { investment, headers } = await shortfallInvestment(true);
      await createAdmin({ roles: ["finance_admin"] });
      const original = (await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).paymentSentAt;
      expect(original).not.toBeNull();
      const notifiedBefore = await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } });
      const before = await ledgerCounts();

      const res = await declare(investment.id, headers);
      expect(res.status).toBe(200);
      expect(res.body.investment.topUpSentAt).not.toBeNull();
      expect(new Date(res.body.investment.paymentSentAt).getTime()).toBe(original!.getTime());
      expect(res.body.investment.status).toBe("funding_shortfall");
      expect(res.body.investment.amountReceived).toBe("40000");
      expect(await ledgerCounts()).toEqual(before);
      expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(notifiedBefore + 1);
    });

    it("can declare the top-up even if no earlier declaration was made", async () => {
      const { investment, headers } = await shortfallInvestment(false);
      const res = await declare(investment.id, headers);
      expect(res.status).toBe(200);
      expect(res.body.investment.topUpSentAt).not.toBeNull();
      expect(res.body.investment.paymentSentAt).toBeNull();
    });

    it("repeat clicks and simultaneous clicks on the top-up notify only once", async () => {
      const { investment, headers } = await shortfallInvestment(true);
      await createAdmin({ roles: ["finance_admin"] });
      const before = await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } });

      const [a, b] = await Promise.all([declare(investment.id, headers), declare(investment.id, headers)]);
      const c = await declare(investment.id, headers);
      expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
      expect(c.body.investment.topUpSentAt).toBe(a.body.investment.topUpSentAt);
      expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(before + 1);
    });

    it("is ownership scoped, and the admin chase list shows the top-up ahead of an ordinary declaration", async () => {
      const shortfall = await shortfallInvestment(true);
      const ordinary = await setup();
      await viewInstructions(ordinary.investment.id, ordinary.headers);
      await declare(ordinary.investment.id, ordinary.headers);
      const { user: other } = await createApprovedInvestor();
      expect((await declare(shortfall.investment.id, authHeaderFor(other.id, { roles: ["investor"] }))).status).toBe(404);
      expect((await prisma.investment.findUniqueOrThrow({ where: { id: shortfall.investment.id } })).topUpSentAt).toBeNull();

      // Before the top-up is declared the shortfall investment is not on the chase list
      // (its earlier declaration is history); after, it leads.
      const { user: adminUser } = await createAdmin({ roles: ["finance_admin"] });
      const adminHeaders = authHeaderFor(adminUser.id, { roles: ["finance_admin"] });
      const listIds = async () =>
        (await request(app).get("/admin/investments?paymentDeclared=true").set(adminHeaders)).body.investments.map((i: any) => i.id);
      expect(await listIds()).toEqual([ordinary.investment.id]);

      await declare(shortfall.investment.id, shortfall.headers);
      expect(await listIds()).toEqual([shortfall.investment.id, ordinary.investment.id]);
      const detail = await request(app).get(`/admin/investments/${shortfall.investment.id}`).set(adminHeaders);
      expect(detail.body.investment.topUpSentAt).not.toBeNull();
      expect(detail.body.investment.paymentSentAt).not.toBeNull();
    });
  });

  it("a declaration made earlier stays on record, and repeating it stays calm, after the funds arrive", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);
    const first = await declare(investment.id, headers);

    await prisma.investment.update({ where: { id: investment.id }, data: { status: "funding_received", amountReceived: "50000.00" } });

    const again = await declare(investment.id, headers);
    expect(again.status).toBe(200);
    expect(again.body.investment.paymentSentAt).toBe(first.body.investment.paymentSentAt);
    expect(again.body.investment.status).toBe("funding_received");
  });

  it("is ownership scoped: investor A cannot declare on investor B's investment (404) and nothing changes", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);
    const { user: other } = await createApprovedInvestor();
    await createAdmin({ roles: ["finance_admin"] });

    const res = await declare(investment.id, authHeaderFor(other.id, { roles: ["investor"] }));
    expect(res.status).toBe(404);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).paymentSentAt).toBeNull();
    expect(await prisma.notification.count({ where: { channel: "email", type: "investment.payment_declared" } })).toBe(0);

    const missing = await declare("00000000-0000-0000-0000-000000000000", headers);
    expect(missing.status).toBe(404);
  });

  it("requires authentication", async () => {
    const { investment } = await setup();
    const res = await request(app).post(`/investments/${investment.id}/payment-sent`);
    expect(res.status).toBe(401);
  });

  it("is visible to the investor on their own investment, null until declared", async () => {
    const { investment, headers } = await setup();
    await viewInstructions(investment.id, headers);

    const before = await request(app).get(`/investments/${investment.id}`).set(headers);
    expect(before.body.investment.paymentSentAt).toBeNull();

    const declared = await declare(investment.id, headers);
    const get = await request(app).get(`/investments/${investment.id}`).set(headers);
    const list = await request(app).get("/investments").set(headers);
    expect(get.body.investment.paymentSentAt).toBe(declared.body.investment.paymentSentAt);
    expect(list.body.investments[0].paymentSentAt).toBe(declared.body.investment.paymentSentAt);
  });
});

describe("What an admin sees of a declared payment", () => {
  it("shows paymentSentAt on the admin list and detail, and can filter to declared-but-unfunded, longest waiting first", async () => {
    const { user: adminUser } = await createAdmin({ roles: ["finance_admin"] });
    const adminHeaders = authHeaderFor(adminUser.id, { roles: ["finance_admin"] });

    const oldest = await setup();
    const newest = await setup();
    const undeclared = await setup();
    const funded = await setup();
    for (const s of [oldest, newest, undeclared, funded]) await viewInstructions(s.investment.id, s.headers);
    await declare(newest.investment.id, newest.headers);
    await declare(oldest.investment.id, oldest.headers);
    await declare(funded.investment.id, funded.headers);
    // Backdate one so ordering doesn't depend on test timing, then let one of them get funded.
    await prisma.investment.update({ where: { id: oldest.investment.id }, data: { paymentSentAt: new Date(Date.now() - 4 * 86_400_000) } });
    await prisma.investment.update({ where: { id: funded.investment.id }, data: { status: "funding_received" } });

    const all = await request(app).get("/admin/investments").set(adminHeaders);
    expect(all.status).toBe(200);
    const byId = Object.fromEntries(all.body.investments.map((i: any) => [i.id, i]));
    expect(byId[undeclared.investment.id].paymentSentAt).toBeNull();
    expect(byId[newest.investment.id].paymentSentAt).not.toBeNull();

    const chase = await request(app).get("/admin/investments?paymentDeclared=true").set(adminHeaders);
    expect(chase.status).toBe(200);
    expect(chase.body.investments.map((i: any) => i.id)).toEqual([oldest.investment.id, newest.investment.id]);
    expect(chase.body.total).toBe(2);

    const detail = await request(app).get(`/admin/investments/${oldest.investment.id}`).set(adminHeaders);
    expect(detail.body.investment.paymentSentAt).toBe(byId[oldest.investment.id].paymentSentAt);

    const bad = await request(app).get("/admin/investments?paymentDeclared=false").set(adminHeaders);
    expect(bad.status).toBe(422);
  });
});
