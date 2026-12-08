import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { backfillInvestorRfids, ensureInvestorRfid, INVESTOR_RFID_PATTERN, normalizeRfidFilter, randomRfid } from "../../src/investors/rfid";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import {
  approveRequest,
  createAdminWith,
  createFundedInvestment,
  createInvestorWithPayoutAccount,
  createPendingFundingInvestment,
  deliverDeposit,
  investmentRefundBody,
  raiseRefund,
  type TestAdmin,
} from "../factories/refunds";

// An investor's RFID: BX-RFID-xxxxxx, six random digits, generated once at first activation.

async function rfidOf(investorId: string) {
  return (await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId } })).investorRfid;
}

async function activationRequestOf(investmentId: string) {
  return prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investmentId, action: "activate", status: "pending" } });
}

/** An investor whose first investment has been funded and activated the real way. */
async function activatedInvestor() {
  const funded = await createFundedInvestment();
  const approver = await createAdminWith(["admin"]);
  expect((await approveRequest(approver, (await activationRequestOf(funded.investment.id)).id)).status).toBe(200);
  return { ...funded, rfid: (await rfidOf(funded.investorProfile.id))! };
}

describe("RFID format", () => {
  it("is BX-RFID- and six digits, leading zeros allowed", () => {
    for (let i = 0; i < 300; i += 1) expect(randomRfid()).toMatch(INVESTOR_RFID_PATTERN);
    expect(INVESTOR_RFID_PATTERN.test("BX-RFID-000042")).toBe(true);
    expect(INVESTOR_RFID_PATTERN.test("BX-RFID-12345")).toBe(false);
    expect(INVESTOR_RFID_PATTERN.test("BX-RFID-1234567")).toBe(false);
    expect(INVESTOR_RFID_PATTERN.test("BX-ID-123456")).toBe(false);
  });

  it("a filter accepts the digits alone or with the prefix, in any case, and nothing else", () => {
    expect(normalizeRfidFilter("004217")).toBe("BX-RFID-004217");
    expect(normalizeRfidFilter("BX-RFID-004217")).toBe("BX-RFID-004217");
    expect(normalizeRfidFilter(" bx-rfid-004217 ")).toBe("BX-RFID-004217");
    expect(normalizeRfidFilter("4217")).toBeNull();
    expect(normalizeRfidFilter("BX-RFID-12ab56")).toBeNull();
  });

  it("a number with leading zeros is stored as drawn", async () => {
    const { investorProfile } = await createApprovedInvestor();
    const result = await prisma.$transaction((tx) => ensureInvestorRfid(tx, investorProfile.id, () => "BX-RFID-000042"));
    expect(result).toEqual({ rfid: "BX-RFID-000042", assigned: true });
    expect(await rfidOf(investorProfile.id)).toBe("BX-RFID-000042");
  });
});

describe("RFID assignment", () => {
  it("is generated at first activation, in the activation, and returned to the investor on /auth/me and on their investments", async () => {
    const funded = await createFundedInvestment();
    const headers = authHeaderFor(funded.user.id, { roles: ["investor"] });
    expect(await rfidOf(funded.investorProfile.id)).toBeNull();
    expect((await request(app).get("/auth/me").set(headers)).body.investorRfid).toBeNull();
    expect((await request(app).get(`/investments/${funded.investment.id}`).set(headers)).body.investment.investorRfid).toBeNull();

    const approver = await createAdminWith(["admin"]);
    expect((await approveRequest(approver, (await activationRequestOf(funded.investment.id)).id)).status).toBe(200);

    const rfid = await rfidOf(funded.investorProfile.id);
    expect(rfid).toMatch(INVESTOR_RFID_PATTERN);
    expect((await request(app).get("/auth/me").set(headers)).body.investorRfid).toBe(rfid);
    expect((await request(app).get(`/investments/${funded.investment.id}`).set(headers)).body.investment.investorRfid).toBe(rfid);
    expect((await request(app).get("/investments").set(headers)).body.investments[0].investorRfid).toBe(rfid);
  });

  it("an admin account has no RFID on /auth/me", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get("/auth/me").set(admin.headers)).body.investorRfid).toBeNull();
  });

  it("two investments of one investor activating at the same moment assign exactly one RFID", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const first = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const second = await createPendingFundingInvestment(investor.investorProfile.id, "60000.00");
    await deliverDeposit({ amount: 50000, reference: first.internalRef });
    await deliverDeposit({ amount: 60000, reference: second.internalRef });
    const a = await createAdminWith(["admin"]);
    const b = await createAdminWith(["admin"]);

    const [r1, r2] = await Promise.all([
      approveRequest(a, (await activationRequestOf(first.id)).id),
      approveRequest(b, (await activationRequestOf(second.id)).id),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);

    const rfid = await rfidOf(investor.investorProfile.id);
    expect(rfid).toMatch(INVESTOR_RFID_PATTERN);
    const activations = await prisma.investmentEvent.findMany({ where: { type: "activated", investmentId: { in: [first.id, second.id] } } });
    expect(activations).toHaveLength(2);
    const assigned = activations.filter((e) => (e.metadata as Record<string, unknown>).investorRfidAssigned !== undefined);
    expect(assigned).toHaveLength(1);
    expect((assigned[0].metadata as Record<string, unknown>).investorRfidAssigned).toBe(rfid);
  });

  it("never changes on a later activation, and the database refuses any change to it", async () => {
    const first = await activatedInvestor();
    const second = await createPendingFundingInvestment(first.investorProfile.id, "70000.00");
    await deliverDeposit({ amount: 70000, reference: second.internalRef });
    const approver = await createAdminWith(["admin"]);
    expect((await approveRequest(approver, (await activationRequestOf(second.id)).id)).status).toBe(200);
    expect(await rfidOf(first.investorProfile.id)).toBe(first.rfid);
    const later = (await prisma.investmentEvent.findMany({ where: { investmentId: second.id, type: "activated" } }))[0];
    expect((later.metadata as Record<string, unknown>).investorRfidAssigned).toBeUndefined();

    await expect(prisma.investorProfile.update({ where: { id: first.investorProfile.id }, data: { investorRfid: "BX-RFID-999999" } })).rejects.toThrow();
    await expect(prisma.investorProfile.update({ where: { id: first.investorProfile.id }, data: { investorRfid: null } })).rejects.toThrow();
    expect(await rfidOf(first.investorProfile.id)).toBe(first.rfid);
  });

  it("two investors can never hold the same number, and a malformed one is refused", async () => {
    const one = await createApprovedInvestor();
    const two = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: one.investorProfile.id }, data: { investorRfid: "BX-RFID-123456" } });
    await expect(prisma.investorProfile.update({ where: { id: two.investorProfile.id }, data: { investorRfid: "BX-RFID-123456" } })).rejects.toThrow();
    await expect(prisma.investorProfile.update({ where: { id: two.investorProfile.id }, data: { investorRfid: "BX-RFID-12345" } })).rejects.toThrow();
  });

  it("a number somebody already holds is drawn again", async () => {
    const holder = await createApprovedInvestor();
    const other = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: holder.investorProfile.id }, data: { investorRfid: "BX-RFID-000007" } });
    const draws = ["BX-RFID-000007", "BX-RFID-000007", "BX-RFID-000008"];
    let calls = 0;
    const result = await prisma.$transaction((tx) => ensureInvestorRfid(tx, other.investorProfile.id, () => draws[calls++]));
    expect(result).toEqual({ rfid: "BX-RFID-000008", assigned: true });
    expect(calls).toBe(3);
  });

  it("an investor who already has one keeps it untouched", async () => {
    const { investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { investorRfid: "BX-RFID-555555" } });
    const result = await prisma.$transaction((tx) => ensureInvestorRfid(tx, investorProfile.id, () => "BX-RFID-111111"));
    expect(result).toEqual({ rfid: "BX-RFID-555555", assigned: false });
  });
});

describe("RFID backfill", () => {
  async function investorWithActiveInvestment(decidedAt: Date) {
    const { investorProfile } = await createApprovedInvestor();
    const pkg = await createPublishedPackageWithAllocations();
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, status: "active" });
    await prisma.approvalRequest.create({
      data: { entityType: "investment", action: "activate", entityId: investment.id, maker: randomUUID(), status: "approved", requiredApprovals: 1, approverRoles: ["admin"], createdAt: decidedAt, decidedAt },
    });
    return investorProfile.id;
  }

  it("gives an RFID to every investor with an activated investment, in order of first activation, and leaves the rest alone", async () => {
    const latest = await investorWithActiveInvestment(new Date("2026-09-30T10:00:00Z"));
    const earliest = await investorWithActiveInvestment(new Date("2026-09-01T10:00:00Z"));
    const middle = await investorWithActiveInvestment(new Date("2026-09-15T10:00:00Z"));
    const alreadyHas = await investorWithActiveInvestment(new Date("2026-08-01T10:00:00Z"));
    await prisma.investorProfile.update({ where: { id: alreadyHas }, data: { investorRfid: "BX-RFID-000001" } });
    const notActivated = (await createApprovedInvestor()).investorProfile.id;
    const pendingOnly = await createPendingFundingInvestment((await createApprovedInvestor()).investorProfile.id);

    let n = 100;
    const assigned = await backfillInvestorRfids(() => `BX-RFID-${String(n++).padStart(6, "0")}`);

    expect(assigned.map((a) => a.investorId)).toEqual([earliest, middle, latest]);
    expect(await rfidOf(earliest)).toBe("BX-RFID-000100");
    expect(await rfidOf(middle)).toBe("BX-RFID-000101");
    expect(await rfidOf(latest)).toBe("BX-RFID-000102");
    expect(await rfidOf(alreadyHas)).toBe("BX-RFID-000001");
    expect(await rfidOf(notActivated)).toBeNull();
    expect(await rfidOf(pendingOnly.investorId)).toBeNull();
  });

  it("is idempotent: a second run assigns nothing and changes nothing", async () => {
    const one = await investorWithActiveInvestment(new Date("2026-09-01T10:00:00Z"));
    const first = await backfillInvestorRfids();
    expect(first).toHaveLength(1);
    const rfid = await rfidOf(one);
    expect(await backfillInvestorRfids()).toEqual([]);
    expect(await rfidOf(one)).toBe(rfid);
  });
});

describe("RFID in admin views and searches", () => {
  async function asAdmin(roles: string[]): Promise<TestAdmin> {
    return createAdminWith(roles);
  }

  it("shows the investor's RFID on admin investments, and filters by it with or without the prefix", async () => {
    const active = await activatedInvestor();
    const other = await createFundedInvestment(); // not activated: no RFID
    const admin = await asAdmin(["finance_admin"]);

    const list = await request(app).get("/admin/investments").set(admin.headers);
    const byId = new Map((list.body.investments as { id: string; investor: { rfid: string | null } }[]).map((i) => [i.id, i.investor.rfid]));
    expect(byId.get(active.investment.id)).toBe(active.rfid);
    expect(byId.get(other.investment.id)).toBeNull();

    for (const q of [active.rfid, active.rfid.replace("BX-RFID-", ""), active.rfid.toLowerCase()]) {
      const res = await request(app).get("/admin/investments").query({ rfid: q }).set(admin.headers);
      expect(res.status).toBe(200);
      expect((res.body.investments as { id: string }[]).map((i) => i.id)).toEqual([active.investment.id]);
    }
    const none = await request(app).get("/admin/investments").query({ rfid: "BX-RFID-000000" }).set(admin.headers);
    expect(none.body.investments).toEqual([]);
    expect((await request(app).get("/admin/investments").query({ rfid: "12ab" }).set(admin.headers)).status).toBe(422);

    const detail = await request(app).get(`/admin/investments/${active.investment.id}`).set(admin.headers);
    expect(detail.body.investment.investor.rfid).toBe(active.rfid);
  });

  it("shows the RFID on approval subjects and filters pending and decided approvals by it", async () => {
    // A: activated (decided). B: funded, activation still pending, investor with an RFID from an earlier activation.
    const a = await activatedInvestor();
    const second = await createPendingFundingInvestment(a.investorProfile.id, "60000.00");
    await deliverDeposit({ amount: 60000, reference: second.internalRef });
    const unrelated = await createFundedInvestment();
    const approver = await asAdmin(["admin"]);

    const pending = await request(app).get("/admin/approvals").query({ rfid: a.rfid }).set(approver.headers);
    expect(pending.status).toBe(200);
    const rows = pending.body.approvalRequests as { entityId: string; subject: { investorRfid: string | null } }[];
    expect(rows.map((r) => r.entityId)).toEqual([second.id]);
    expect(rows[0].subject.investorRfid).toBe(a.rfid);
    expect(rows.some((r) => r.entityId === unrelated.investment.id)).toBe(false);

    const unfiltered = await request(app).get("/admin/approvals").set(approver.headers);
    const unrelatedRow = (unfiltered.body.approvalRequests as { entityId: string; subject: { investorRfid: string | null } }[]).find((r) => r.entityId === unrelated.investment.id);
    expect(unrelatedRow?.subject.investorRfid).toBeNull();

    const history = await request(app).get("/admin/approvals/history").query({ rfid: a.rfid.replace("BX-RFID-", "") }).set(approver.headers);
    expect(history.status).toBe(200);
    expect((history.body.approvalRequests as { entityId: string }[]).map((r) => r.entityId)).toEqual([a.investment.id]);
    expect(history.body.total).toBe(1);

    const nobody = await request(app).get("/admin/approvals/history").query({ rfid: "BX-RFID-000000" }).set(approver.headers);
    expect(nobody.body.approvalRequests).toEqual([]);
  });

  it("an RFID filter never reveals whom a request the caller may not read is about", async () => {
    const a = await activatedInvestor();
    const compliance = await asAdmin(["compliance_admin"]);
    // Compliance may see that approvals happened, but not what they were about — so the filter finds nothing for them.
    const res = await request(app).get("/admin/approvals/history").query({ rfid: a.rfid }).set(compliance.headers);
    expect(res.status).toBe(200);
    expect(res.body.approvalRequests).toEqual([]);
  });

  it("shows the RFID on refunds and filters them by it", async () => {
    const a = await activatedInvestor();
    const funded = await createFundedInvestment();
    const maker = await asAdmin(["finance_admin"]);
    const refund = await raiseRefund(maker, investmentRefundBody(funded.investment.id));
    expect(refund.status).toBe(201);
    expect(refund.body.refund.investorRfid).toBeNull(); // funded but never activated: no RFID yet

    await prisma.investorProfile.update({ where: { id: funded.investorProfile.id }, data: { investorRfid: "BX-RFID-424242" } });
    const shown = await request(app).get(`/admin/refunds/${refund.body.refund.id}`).set(maker.headers);
    expect(shown.body.refund.investorRfid).toBe("BX-RFID-424242");

    const filtered = await request(app).get("/admin/refunds").query({ rfid: "424242" }).set(maker.headers);
    expect((filtered.body.refunds as { id: string }[]).map((r) => r.id)).toEqual([refund.body.refund.id]);
    const other = await request(app).get("/admin/refunds").query({ rfid: a.rfid }).set(maker.headers);
    expect(other.body.refunds).toEqual([]);
    expect((await request(app).get("/admin/refunds").query({ rfid: "nope" }).set(maker.headers)).status).toBe(422);
  });
});
