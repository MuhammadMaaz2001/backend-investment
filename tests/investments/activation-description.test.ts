import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { fundingDifferenceView } from "../../src/investments/fundingGap";
import { createAdminWith, createFundedInvestment } from "../factories/refunds";

// The activation approval's description carries the difference between what arrived and what was agreed,
// taken from fundingGap.ts (the judgement activation itself makes), so admin-web does no arithmetic.

async function activationDescription(principal: string, amount: number) {
  const { investment } = await createFundedInvestment({ principal, amount });
  const pending = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "investment", entityId: investment.id, status: "pending" } });
  const admin = await createAdminWith(["admin"]);
  const res = await request(app).get(`/admin/approvals/${pending.id}`).set(admin.headers);
  expect(res.status).toBe(200);
  return res.body.description as Record<string, unknown>;
}

describe("the activation request's description carries the funding difference", () => {
  it("exact: a difference of nothing", async () => {
    const d = await activationDescription("50000.00", 50000);
    expect(d.fundingGap).toEqual({ difference: "0.00", kind: "exact", absorbed: false });
    expect(d.principal).toBe("50000.00");
    expect(d.amountReceived).toBe("50000.00");
  });

  it("short, within what the company absorbs as bank charges: negative, and absorbed", async () => {
    const d = await activationDescription("50000.00", 49950);
    expect(d.fundingGap).toEqual({ difference: "-50.00", kind: "short", absorbed: true });
  });

  it("over: positive, not absorbed", async () => {
    const d = await activationDescription("50000.00", 50500);
    expect(d.fundingGap).toEqual({ difference: "500.00", kind: "over", absorbed: false });
  });

  it("is the same judgement activation makes: the limit itself is absorbed, a cent beyond it is not", () => {
    const principal = new Prisma.Decimal("50000.00");
    expect(fundingDifferenceView(principal, new Prisma.Decimal("49900.00"))).toEqual({ difference: "-100.00", kind: "short", absorbed: true });
    expect(fundingDifferenceView(principal, new Prisma.Decimal("49899.99"))).toEqual({ difference: "-100.01", kind: "short", absorbed: false });
    expect(fundingDifferenceView(principal, new Prisma.Decimal("50000.01"))).toEqual({ difference: "0.01", kind: "over", absorbed: false });
    expect(fundingDifferenceView(principal, principal).difference).toBe("0.00"); // never "-0.00"
  });
});
