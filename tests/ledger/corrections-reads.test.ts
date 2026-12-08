import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { authHeaderFor } from "../helpers/auth";
import { createAgent } from "../factories/agents";
import { createApprovedInvestor } from "../factories/users";
import { createSpv } from "../factories/catalog";
import { CORRECTIONS, approveRequest, createAdminWith, raiseCorrection, scenario, uploadedDocument } from "../factories/ledgerCorrections";

// The picker's account list, and what a correction says about who decided it and whether the viewer may still withdraw it.

describe("GET /admin/ledger/corrections/accounts", () => {
  it("lists the company's share first, then every ACTIVE category by name, whether or not it has a ledger account yet", async () => {
    const spv = await createSpv();
    await prisma.category.createMany({
      data: [
        { spvId: spv.id, name: "Zebra Farming", payoutCadence: "yearly", active: true },
        { spvId: spv.id, name: "Agriculture", payoutCadence: "yearly", active: true },
        { spvId: spv.id, name: "Retired vertical", payoutCadence: "yearly", active: false },
      ],
    });
    expect(await prisma.ledgerAccount.count({ where: { ownerType: "category" } })).toBe(0);
    const admin = await createAdminWith(["finance_admin"]);
    const res = await request(app).get(`${CORRECTIONS}/accounts`).set(admin.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const accounts = res.body.accounts as { ownerType: string; ownerId: string; ownerName: string; accountType: string; accountName: string }[];
    expect(accounts.map((a) => a.accountName)).toEqual(["Company's share", "Agriculture capital allocation", "Zebra Farming capital allocation"]);
    expect(accounts[0]).toEqual({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, ownerName: "Company", accountType: "bricketx_share", accountName: "Company's share" });
    expect(accounts[1]).toMatchObject({ ownerType: "category", ownerName: "Agriculture", accountType: "category_allocation" });
    expect(JSON.stringify(accounts)).not.toContain("Retired vertical");
    expect(Object.keys(accounts[0]).sort()).toEqual(["accountName", "accountType", "ownerId", "ownerName", "ownerType"]);
  });

  it("every account it lists can be used in a correction (the allowlist and the list agree)", async () => {
    const s = await scenario();
    const res = await request(app).get(`${CORRECTIONS}/accounts`).set(s.maker.headers);
    const share = res.body.accounts[0];
    const category = res.body.accounts.find((a: { ownerId: string }) => a.ownerId === s.from.id);
    const preview = await request(app).post(`${CORRECTIONS}/preview`).set(s.maker.headers).send({
      debit: { ownerType: category.ownerType, ownerId: category.ownerId, accountType: category.accountType },
      credit: { ownerType: share.ownerType, ownerId: share.ownerId, accountType: share.accountType },
      amount: "1.00",
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  });

  it("is for the payments roles only, and is not mistaken for a correction id", async () => {
    for (const role of ["finance_admin", "admin", "super_admin"]) {
      expect((await request(app).get(`${CORRECTIONS}/accounts`).set((await createAdminWith([role])).headers)).status, role).toBe(200);
    }
    const { user } = await createApprovedInvestor();
    const agent = await createAgent();
    for (const headers of [(await createAdminWith(["compliance_admin"])).headers, agent.headers, authHeaderFor(user.id)]) {
      expect((await request(app).get(`${CORRECTIONS}/accounts`).set(headers as never)).status).toBe(403);
    }
    expect((await request(app).get(`${CORRECTIONS}/accounts`)).status).toBe(401);
  });
});

describe("decidedBy, decidedAt and canWithdraw", () => {
  it("while it waits: nobody decided, and only the maker can withdraw", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect(raised.body.correction).toMatchObject({ status: "pending_approval", decidedBy: null, decidedAt: null, canWithdraw: true });

    const asMaker = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(s.maker.headers);
    const asChecker = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(s.checker.headers);
    expect(asMaker.body.correction.canWithdraw).toBe(true);
    expect(asChecker.body.correction.canWithdraw).toBe(false);

    const listed = (viewer: { headers: object }) => request(app).get(CORRECTIONS).set(viewer.headers as never);
    expect((await listed(s.maker)).body.corrections[0].canWithdraw).toBe(true);
    expect((await listed(s.checker)).body.corrections[0].canWithdraw).toBe(false);
    // The flag matches the real rule: the checker's withdraw is refused, the maker's works.
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(s.checker.headers).send({})).status).toBe(403);
  });

  it("once approved: decided by the approver, by name, with the time; nobody can withdraw it", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    for (const viewer of [s.maker, s.checker]) {
      const res = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(viewer.headers);
      expect(res.body.correction).toMatchObject({ status: "posted", decidedBy: { id: s.checker.user.id, email: s.checker.user.email }, canWithdraw: false });
      expect(res.body.correction.decidedBy).toHaveProperty("name");
      expect(new Date(res.body.correction.decidedAt).getTime()).toBeGreaterThan(0);
    }
  });

  it("once rejected: decided by the person who rejected it; cannot be withdrawn", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/reject`).set(s.checker.headers).send({ remarks: "No supporting evidence" })).status).toBe(200);
    const res = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(s.maker.headers);
    expect(res.body.correction).toMatchObject({ status: "rejected", decidedBy: { id: s.checker.user.id }, canWithdraw: false });
    expect(res.body.correction.decidedAt).not.toBeNull();
  });

  it("once withdrawn by its maker: no decider, a time, and no further withdrawal", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect((await request(app).post(`/admin/approvals/${raised.body.approvalRequest.id}/withdraw`).set(s.maker.headers).send({})).status).toBe(200);
    const res = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(s.maker.headers);
    expect(res.body.correction).toMatchObject({ status: "withdrawn", decidedBy: null, canWithdraw: false });
    expect(res.body.correction.decidedAt).not.toBeNull();
  });

  it("a correction the super admin raises is carried out at once and cannot be withdrawn", async () => {
    const s = await scenario();
    const superAdmin = await createAdminWith(["super_admin"]);
    const raised = await raiseCorrection(superAdmin, await s.body({ document: await uploadedDocument(superAdmin) }));
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    expect(raised.body.correction).toMatchObject({ status: "posted", canWithdraw: false });
    expect(raised.body.correction.decidedAt).not.toBeNull();
  });
});
