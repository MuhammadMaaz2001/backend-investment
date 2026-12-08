import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { verifyAirwallexSignature } from "../../src/payments/signature";
import { generateMaturityStatement, maturityStatementBlock } from "../../src/statements/maturity";
import { assertReplayAllowed, buildTransferDelivery, REPLAY_STATUS_TO_EVENT } from "../../scripts/lib/replayTransferWebhook";
import { approvedWithdrawal, paymentOfWithdrawal, payFinalPayout, sendQueued, settledInvestment } from "../factories/maturity";

// The dev command that stands in for the tunnel: a signed settlement notice for a transfer we sent, delivered to the backend's own webhook route.

const SANDBOX = "https://api.sandbox.airwallex.com";
const DEV_DB = "postgresql://u:p@localhost:5432/bricketx_portal_dev";

describe("the guard", () => {
  it("runs only with NODE_ENV exactly development, the local dev database and an Airwallex sandbox", () => {
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: SANDBOX })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined, "Development"]) {
      expect(() => assertReplayAllowed({ NODE_ENV, DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/NODE_ENV is exactly "development"/);
    }
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/Refusing to run against database/);
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: "https://api.airwallex.com" })).toThrow(/Refusing to run against/);
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: DEV_DB })).toThrow(/AIRWALLEX_BASE_URL/);
  });

  it("knows the three outcomes by name", () => {
    expect(REPLAY_STATUS_TO_EVENT).toEqual({ paid: "payout.transfer.paid", failed: "payout.transfer.failed", cancelled: "payout.transfer.cancelled" });
  });
});

describe("the delivery it builds", () => {
  const transfer = { airwallexRef: "tr_1", requestId: "bx-1-a1", amount: "100000.00", currency: "USD" };

  it("carries the transfer's own id, request id, amount and currency, is signed the way the route checks, and is new every time", () => {
    const a = buildTransferDelivery(transfer, "payout.transfer.paid", "a-secret");
    const b = buildTransferDelivery(transfer, "payout.transfer.paid", "a-secret");
    const event = JSON.parse(a.body);
    expect(event).toMatchObject({ name: "payout.transfer.paid", data: { id: "tr_1", request_id: "bx-1-a1", status: "PAID", transfer_amount: "100000.00", transfer_currency: "USD" } });
    expect(event.id).not.toBe(JSON.parse(b.body).id);
    expect(verifyAirwallexSignature(Buffer.from(a.body), a.headers["x-timestamp"], a.headers["x-signature"], "a-secret")).toBe(true);
    expect(verifyAirwallexSignature(Buffer.from(a.body), a.headers["x-timestamp"], a.headers["x-signature"], "another-secret")).toBe(false);
    expect(verifyAirwallexSignature(Buffer.from(a.body + " "), a.headers["x-timestamp"], a.headers["x-signature"], "a-secret")).toBe(false);
    expect(JSON.parse(buildTransferDelivery(transfer, "payout.transfer.failed", "s", { failureReason: "Account closed" }).body).data).toMatchObject({ status: "FAILED", failure_reason: "Account closed" });
  });
});

describe("settling a sent withdrawal with it", () => {
  const deliver = async (paymentId: string, name: "payout.transfer.paid" | "payout.transfer.failed" = "payout.transfer.paid") => {
    const payment = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    const { body, headers } = buildTransferDelivery({ airwallexRef: payment.airwallexRef!, requestId: payment.requestId!, amount: payment.amount.toFixed(2), currency: payment.currency }, name, env.AIRWALLEX_WEBHOOK_SECRET);
    return request(app).post("/aw-webhook").set(headers).send(body);
  };

  it("marks it paid, but the maturity statement waits for the final payout too; once that is paid the investment is closed out and the statement can be written", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    const payment = await paymentOfWithdrawal(withdrawal.id);
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("sent");

    expect((await deliver(payment.id)).status).toBe(200);
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("paid");
    // A second delivery changes nothing.
    expect((await deliver(payment.id)).status).toBe(200);

    // The withdrawal was the whole amount due, but the profit credited to the investment has not been paid out yet, so it is not closed out.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).status).toBe("matured");
    expect(await maturityStatementBlock(m.investment.id)).toBe("the investment is not closed out");
    expect(await generateMaturityStatement(m.investment.id)).toBe("not_ready");
    expect(await prisma.statement.count({ where: { investmentId: m.investment.id, kind: "maturity" } })).toBe(0);

    await payFinalPayout(m);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).status).toBe("withdrawn");
    expect(await maturityStatementBlock(m.investment.id)).toBeNull();
    expect(await generateMaturityStatement(m.investment.id)).toBe("created");
    expect(await generateMaturityStatement(m.investment.id)).toBe("exists");
    expect(await prisma.statement.count({ where: { investmentId: m.investment.id, kind: "maturity" } })).toBe(1);
  });

  it("a notice for a transfer the backend does not know changes nothing; a wrong secret is refused", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    const payment = await paymentOfWithdrawal(withdrawal.id);
    const wrong = buildTransferDelivery({ airwallexRef: payment.airwallexRef!, requestId: payment.requestId!, amount: "100000.00", currency: "USD" }, "payout.transfer.paid", "not-the-secret");
    expect((await request(app).post("/aw-webhook").set(wrong.headers).send(wrong.body)).status).toBe(400);
    const unknown = buildTransferDelivery({ airwallexRef: "tr_nobody", requestId: "bx-nobody", amount: "1.00", currency: "USD" }, "payout.transfer.paid", env.AIRWALLEX_WEBHOOK_SECRET);
    expect((await request(app).post("/aw-webhook").set(unknown.headers).send(unknown.body)).status).toBe(200);
    expect((await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } })).status).toBe("sent");
  });
});
