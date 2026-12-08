import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import type { ApprovalEntityType } from "../../src/generated/prisma/client";
import { createAdmin } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// The approvals routes are open to every admin role, but a request carries whatever the owning
// module put in it. GET /admin/approvals/history used to return every payload wholesale, so an
// admin who is refused by /admin/bank-details (or /admin/investments, /admin/reconciliations)
// could read the same account numbers, amounts and references back out through it. What a request
// was ABOUT is now shown only to a role that could raise or decide it (or super_admin); the fact
// that it happened stays visible to every admin, as an audit trail.

const ACCOUNT_NUMBER = "8801234567890";
const DEPOSIT_REF = "DEP-SECRET-REF-77";
const SECRET_REMARK = "Matched against the account ending 7890";

interface Seed {
  entityType: ApprovalEntityType;
  action: string;
  approverRoles: string[];
  payload: unknown;
  requestedAmount: string | null;
  remarks: string;
}

async function seedDecided(seed: Seed) {
  // Not super admins: there is only ever one, and the viewer in each test may need to be it.
  const { user: maker } = await createAdmin({ roles: ["admin"] });
  const { user: checker } = await createAdmin({ roles: ["finance_admin"] });
  const now = new Date();
  const row = await prisma.approvalRequest.create({
    data: {
      entityType: seed.entityType,
      entityId: randomUUID(),
      action: seed.action,
      maker: maker.id,
      checker: checker.id,
      status: "approved",
      remarks: seed.remarks,
      payload: seed.payload as object,
      requestedAmount: seed.requestedAmount,
      requiredApprovals: 1,
      approverRoles: seed.approverRoles,
      createdAt: now,
      decidedAt: now,
      executedAt: now,
    },
  });
  await prisma.approvalDecision.create({
    data: { approvalRequestId: row.id, decidedBy: checker.id, decision: "approved", remarks: SECRET_REMARK, createdAt: now },
  });
  return row;
}

const SEEDS: Record<string, Seed> = {
  // Recorded while bank details still needed a second approval; the action is no longer
  // registered, but the rows are permanent and carry a full account number.
  legacyBankDetails: {
    entityType: "bank_details",
    action: "update",
    approverRoles: ["super_admin"],
    payload: { bankName: "Some Bank", accountNumber: ACCOUNT_NUMBER, iban: "GB29NWBK60161331926819" },
    requestedAmount: null,
    remarks: "Moving to a new account",
  },
  reconciliation: {
    entityType: "reconciliation",
    action: "manual_match",
    approverRoles: ["admin", "super_admin"],
    payload: { investmentId: randomUUID() },
    requestedAmount: "51234.56",
    remarks: `Proposed match: deposit ${DEPOSIT_REF} ($51234.56 USD) against investment BX-100234.`,
  },
  activation: {
    entityType: "investment",
    action: "activate",
    approverRoles: ["admin", "super_admin"],
    payload: { note: "shortfall detail" },
    requestedAmount: "75000.00",
    remarks: "Funds were received for this investment — a $40.00 shortfall is absorbed.",
  },
};

async function historyAs(roles: string[]) {
  const { user } = await createAdmin({ roles });
  const res = await request(app).get("/admin/approvals/history").set(authHeaderFor(user.id, { roles }));
  expect(res.status).toBe(200);
  return res.body as { approvalRequests: Array<Record<string, any>> };
}

function find(body: { approvalRequests: Array<Record<string, any>> }, id: string) {
  const row = body.approvalRequests.find((r) => r.id === id);
  expect(row, "the request itself must stay visible in the audit trail").toBeDefined();
  return row!;
}

describe("Approvals history does not return contents a role couldn't read through the owning module", () => {
  it("bank details: admin, finance_admin and compliance_admin see that it happened, never the account", async () => {
    const seeded = await seedDecided(SEEDS.legacyBankDetails);
    for (const role of ["admin", "finance_admin", "compliance_admin"]) {
      const body = await historyAs([role]);
      const row = find(body, seeded.id);
      expect(row.contentRedacted).toBe(true);
      expect(row.payload).toBeNull();
      expect(row.remarks).toBeNull();
      expect(row.requestedAmount).toBeNull();
      expect(row.decisions[0].remarks).toBeNull();
      // Audit facts survive.
      expect(row).toMatchObject({ entityType: "bank_details", action: "update", status: "approved", maker: { id: seeded.maker }, checker: { id: seeded.checker } });
      expect(row.decisions[0]).toMatchObject({ decision: "approved", decidedBy: { id: seeded.checker } });
      expect(JSON.stringify(body)).not.toContain(ACCOUNT_NUMBER);
    }
  });

  it("bank details: a super_admin still reads the full record", async () => {
    const seeded = await seedDecided(SEEDS.legacyBankDetails);
    const row = find(await historyAs(["super_admin"]), seeded.id);
    expect(row.contentRedacted).toBe(false);
    // A list never prints a full account number, even to the super admin; the single request does.
    expect(row.payload.accountNumber).toBe("••••7890");
    expect(JSON.stringify(row)).not.toContain(ACCOUNT_NUMBER);
    // historyAs just created the (one) super admin; the single request is read as them.
    const superAdmin = await prisma.userRole.findFirstOrThrow({ where: { roleKey: "super_admin" } });
    const detail = await request(app).get(`/admin/approvals/${seeded.id}`).set(authHeaderFor(superAdmin.userId, { roles: ["super_admin"] }));
    expect(detail.body.approvalRequest.payload.accountNumber).toBe(ACCOUNT_NUMBER);
    expect(row.remarks).toBe("Moving to a new account");
    expect(row.decisions[0].remarks).toBe(SECRET_REMARK);
  });

  it("filtering the history to bank_details doesn't reveal it either", async () => {
    const seeded = await seedDecided(SEEDS.legacyBankDetails);
    const { user } = await createAdmin({ roles: ["finance_admin"] });
    const res = await request(app)
      .get("/admin/approvals/history?entityType=bank_details")
      .set(authHeaderFor(user.id, { roles: ["finance_admin"] }));
    expect(res.status).toBe(200);
    expect(find(res.body, seeded.id).payload).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain(ACCOUNT_NUMBER);
  });

  it("payments requests (reconciliation match, investment activation): compliance_admin can't read them, payments admins can", async () => {
    const recon = await seedDecided(SEEDS.reconciliation);
    const activation = await seedDecided(SEEDS.activation);

    const compliance = await historyAs(["compliance_admin"]);
    for (const seeded of [recon, activation]) {
      const row = find(compliance, seeded.id);
      expect(row.contentRedacted).toBe(true);
      expect(row.payload).toBeNull();
      expect(row.remarks).toBeNull();
      expect(row.requestedAmount).toBeNull();
      expect(row.decisions[0].remarks).toBeNull();
    }
    const text = JSON.stringify(compliance);
    for (const secret of [DEPOSIT_REF, "51234.56", "75000", "BX-100234", SECRET_REMARK, "shortfall"]) {
      expect(text).not.toContain(secret);
    }

    // The roles that can use those modules keep everything they had.
    for (const role of ["admin", "finance_admin", "super_admin"]) {
      const body = await historyAs([role]);
      const reconRow = find(body, recon.id);
      expect(reconRow.contentRedacted).toBe(false);
      expect(reconRow.requestedAmount).toBe("51234.56");
      expect(reconRow.remarks).toContain(DEPOSIT_REF);
      expect(reconRow.decisions[0].remarks).toBe(SECRET_REMARK);
      expect(find(body, activation.id).requestedAmount).toBe("75000");
    }
  });

  it("the single-request read redacts too, and never runs describe() for a role that can't read it", async () => {
    const seeded = await seedDecided(SEEDS.legacyBankDetails);
    // The maker of a request can always look it up; make the viewer the maker with a role that has
    // no business reading the contents.
    const roles = ["compliance_admin"];
    const detail = await request(app)
      .get(`/admin/approvals/${seeded.id}`)
      .set(authHeaderFor(seeded.maker!, { roles }));
    expect(detail.status).toBe(200);
    expect(detail.body.approvalRequest.contentRedacted).toBe(true);
    expect(detail.body.approvalRequest.payload).toBeNull();
    // subject is content too — nulled wholesale alongside payload/remarks, not partially.
    expect(detail.body.approvalRequest.subject).toEqual({
      investorId: null,
      investorName: null,
      investorEmail: null,
      investorRfid: null,
      investmentId: null,
      internalRef: null,
      packageName: null,
      accountLast4: null,
      accountDetailsChangedAt: null,
      accountDetailsNote: null,
      accountChangedAfterRaised: null,
      amount: null,
      currency: null,
    });
    expect(detail.body.description).toBeNull();
    expect(detail.body.decisions[0].remarks).toBeNull();
    expect(JSON.stringify(detail.body)).not.toContain(ACCOUNT_NUMBER);
  });
});
