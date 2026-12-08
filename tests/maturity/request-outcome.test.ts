import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getPackagePayoutOptions } from "../../src/packages/service";
import { authHeaderFor } from "../helpers/auth";
import { approveRequest, rejectRequest } from "../factories/refunds";
import { createReturnsPackage } from "../factories/returns";
import { approvedWithdrawal, sendQueued, settledInvestment, withdrawalApi, withdrawalSettlement } from "../factories/maturity";

// A maturity request follows what is raised from it: once a withdrawal has been raised the investor can no longer cancel it (and an admin can no longer
// decline it), and it is completed when its outcome is done - a withdrawal when it is paid, a reinvestment when it is activated.

type Settled = Awaited<ReturnType<typeof settledInvestment>>;

const view = (userId: string, investmentId: string) => request(app).get(`/investments/${investmentId}/maturity`).set(authHeaderFor(userId));
const ask = (userId: string, investmentId: string, body: Record<string, unknown> = { option: "withdraw" }) => request(app).post(`/investments/${investmentId}/maturity/request`).set(authHeaderFor(userId)).send(body);
const cancel = (userId: string, investmentId: string) => request(app).post(`/investments/${investmentId}/maturity/request/cancel`).set(authHeaderFor(userId)).send({});
const decline = (admin: Settled["maker"], requestId: string) => request(app).post(`/admin/maturity/requests/${requestId}/decline`).set(admin.headers).send({ note: "Not possible this quarter" });
const requestRow = (id: string) => prisma.maturityRequest.findUniqueOrThrow({ where: { id } });

const REFUSED = "We have already started paying this out, so the request can no longer be cancelled. If something is not right, contact us and we will help.";

async function askedForWithdrawal() {
  const m = await settledInvestment({ scenario: "none" });
  const asked = await ask(m.user.id, m.investment.id);
  expect(asked.status).toBe(201);
  return { m, requestId: asked.body.request.id as string };
}

describe("cancelling a request once a withdrawal has been raised from it", () => {
  it("is refused while the withdrawal waits for approval, after it is approved, and when it is held; the request and the withdrawal are untouched", async () => {
    const { m, requestId } = await askedForWithdrawal();
    const raised = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(raised.status).toBe(201);

    const waiting = await cancel(m.user.id, m.investment.id);
    expect(waiting.status).toBe(409);
    expect(waiting.body.error.message).toBe(REFUSED);
    expect((await requestRow(requestId)).status).toBe("requested");

    expect((await approveRequest(m.checker, raised.body.approvalRequestId)).status).toBe(200);
    expect((await cancel(m.user.id, m.investment.id)).body.error.message).toBe(REFUSED);

    expect((await withdrawalApi.hold(m.maker, raised.body.withdrawal.id)).status).toBe(200);
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(409);
    expect((await requestRow(requestId)).status).toBe("requested");
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: raised.body.withdrawal.id } })).status).toBe("held");
  });

  it("an admin cannot decline it either", async () => {
    const { m, requestId } = await askedForWithdrawal();
    await withdrawalApi.raise(m.maker, m.investment.id);
    const refused = await decline(m.checker, requestId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("A withdrawal has already been raised for this investment, so the request can no longer be declined.");
    expect((await requestRow(requestId)).status).toBe("requested");
  });

  it("a withdrawal that came to nothing (rejected, or its approval withdrawn) raised nothing: the request can still be cancelled", async () => {
    const { m } = await askedForWithdrawal();
    const first = await withdrawalApi.raise(m.maker, m.investment.id);
    expect((await rejectRequest(m.checker, first.body.approvalRequestId)).status).toBe(200);
    const cancelled = await cancel(m.user.id, m.investment.id);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.request.status).toBe("cancelled");
  });

  it("a request nothing has been raised from can still be cancelled, as before", async () => {
    const { m } = await askedForWithdrawal();
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(200);
  });
});

describe("a withdrawal that is paid completes the request", () => {
  it("moves it to completed, refuses a cancel afterwards, shows nothing left to ask, and refuses a new request", async () => {
    const { m, requestId } = await askedForWithdrawal();
    const { withdrawal } = await approvedWithdrawal(m);
    expect((await requestRow(requestId)).status).toBe("requested");
    await sendQueued();
    expect((await requestRow(requestId)).status).toBe("requested"); // on its way is not paid
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");

    expect((await requestRow(requestId)).status).toBe("completed");
    expect(await prisma.auditLog.count({ where: { action: "maturity_request_completed", entityId: requestId } })).toBe(1);

    const afterPayment = await cancel(m.user.id, m.investment.id);
    expect(afterPayment.status).toBe(409);
    expect((await requestRow(requestId)).status).toBe("completed");

    const shown = (await view(m.user.id, m.investment.id)).body.maturity;
    expect(shown).toMatchObject({ request: { id: requestId, status: "completed" }, canRequest: false, withdrawal: { state: "paid" } });
    const again = await ask(m.user.id, m.investment.id);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe("Everything from this investment has already been paid out or set aside, so there is nothing left to ask about.");
    expect(await prisma.maturityRequest.count()).toBe(1);
  });

  it("a paid withdrawal that the bank then sends back opens the request again, and it is cancellable no more than before (the withdrawal is live again)", async () => {
    const { m, requestId } = await askedForWithdrawal();
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await requestRow(requestId)).status).toBe("completed");

    await withdrawalSettlement(withdrawal.id, "payout.transfer.failed", "Account closed");
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("held");
    expect((await requestRow(requestId)).status).toBe("requested");
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(409); // a withdrawal is live again
  });

  it("completes a request that only asked to reinvest if the administrator withdrew everything instead", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { pkg } = await createReturnsPackage({ name: "Elsewhere" });
    const freq = (await getPackagePayoutOptions(pkg.id))[0];
    const asked = await ask(m.user.id, m.investment.id, { option: "reinvest", reinvest: { packageId: pkg.id, payoutFrequency: freq } });
    expect(asked.status).toBe(201);
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await requestRow(asked.body.request.id)).status).toBe("completed");
  });
});

describe("a reinvestment raised from the request", () => {
  it("cannot be cancelled by the investor once the terms are confirmed, and a withdrawal paid beside it does not complete the request", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { pkg } = await createReturnsPackage({ name: "Elsewhere" });
    const freq = (await getPackagePayoutOptions(pkg.id))[0];
    const asked = await ask(m.user.id, m.investment.id, { option: "partial", reinvest: { packageId: pkg.id, amount: "60000.00", payoutFrequency: freq } });
    expect(asked.status).toBe(201);
    const plan = await request(app).post(`/admin/maturity/investments/${m.investment.id}/plan`).set(m.checker.headers).send({ packageId: pkg.id, amount: "60000.00", payoutFrequency: freq });
    expect(plan.status).toBe(200);
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(409);

    // The other 40,000 is withdrawn and paid; the request is still waiting for its reinvestment, so it is not complete.
    const { withdrawal } = await approvedWithdrawal(m);
    expect(withdrawal.amount.toFixed(2)).toBe("40000.00");
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await requestRow(asked.body.request.id)).status).toBe("plan_confirmed");
    expect((await cancel(m.user.id, m.investment.id)).status).toBe(409);
    expect((await view(m.user.id, m.investment.id)).body.maturity).toMatchObject({ canRequest: false, request: { status: "plan_confirmed" } });
  });
});
