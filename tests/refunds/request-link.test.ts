import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { approveRequest, createAdminWith, createFundedInvestment, investmentRefundBody, raiseRefund } from "../factories/refunds";

// Batch B, item 6a: a refund is sent only by the approval request it is itself linked to (as a payout batch already is). A second
// request of the same kind that merely names the refund must not be able to send it.

describe("refund execute checks the approval request is the refund's own", () => {
  it("another refund:send request naming the same refund cannot send it; the real one still can", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const raised = await raiseRefund(finance, investmentRefundBody(funded.investment.id));
    expect(raised.status).toBe(201);
    const refundId = raised.body.refund.id as string;
    const ownRequestId = raised.body.approvalRequestId as string;

    // A stray request for the same refund (a stale or crafted one), pending and decidable by an admin.
    const stray = await prisma.approvalRequest.create({
      data: {
        id: randomUUID(),
        entityType: "refund",
        entityId: refundId,
        action: "send",
        maker: finance.user.id,
        status: "pending",
        requestedAmount: "50000.00",
        requiredApprovals: 1,
        approverRoles: ["admin", "super_admin"],
        createdAt: new Date(),
      },
    });

    const res = await approveRequest(admin, stray.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not the current request for this refund/);
    // Nothing happened: the stray stays pending, the refund still waits, the investment is untouched, no payment exists.
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: stray.id } })).status).toBe("pending");
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "pending_approval", approvalRequestId: ownRequestId });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: funded.investment.id } })).status).toBe("pending_approval");
    expect(await prisma.paymentTransaction.count({ where: { direction: "outbound" } })).toBe(0);

    // The refund's own request still sends it.
    expect((await approveRequest(admin, ownRequestId)).status).toBe(200);
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "queued" });
  });

  it("the same holds when the super admin decides the stray one directly", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const finance = await createAdminWith(["finance_admin"]);
    const raised = await raiseRefund(finance, investmentRefundBody(funded.investment.id));
    const stray = await prisma.approvalRequest.create({
      data: { entityType: "refund", entityId: raised.body.refund.id, action: "send", maker: finance.user.id, status: "pending", requestedAmount: "50000.00", requiredApprovals: 1, approverRoles: ["admin"], createdAt: new Date() },
    });
    const sup = await createAdminWith(["super_admin"]);
    expect((await approveRequest(sup, stray.id)).status).toBe(409);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: raised.body.refund.id } })).status).toBe("pending_approval");
  });
});
