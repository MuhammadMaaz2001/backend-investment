import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { verifyAirwallexSignature } from "../../src/payments/signature";
import { assertReplayAllowed, buildDepositDelivery, DEPOSIT_NOTICE_CHOICES, newReplayDepositId, noticesFor } from "../../scripts/lib/replayDepositWebhook";
import { createInvestorWithPayoutAccount, createPendingFundingInvestment } from "../factories/refunds";

// The dev command that stands in for the tunnel on the way IN: the signed notices Airwallex sends for an incoming deposit, delivered to the
// backend's own webhook route. Development and the Airwallex sandbox only.

const SANDBOX = "https://api.sandbox.airwallex.com";
const DEV_DB = "postgresql://u:p@localhost:5432/bricketx_portal_dev";

describe("the guard", () => {
  it("runs only with NODE_ENV exactly development, the local dev database and an Airwallex sandbox", () => {
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: SANDBOX })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined, "Development"]) {
      expect(() => assertReplayAllowed({ NODE_ENV, DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/NODE_ENV is exactly "development"/);
    }
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/Refusing to run against database/);
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/Refusing to run against host/);
    expect(() => assertReplayAllowed({ NODE_ENV: "development", DATABASE_URL: DEV_DB, AIRWALLEX_BASE_URL: "https://api.airwallex.com" })).toThrow(/Refusing to run against/);
  });

  it("knows its three choices, and a new deposit id looks like no real one", () => {
    expect(DEPOSIT_NOTICE_CHOICES).toEqual(["settled", "top_up", "both"]);
    expect(noticesFor("both")).toEqual(["settled", "top_up"]);
    expect(newReplayDepositId()).toMatch(/^dev_replay_dep_/);
    expect(newReplayDepositId()).not.toBe(newReplayDepositId());
  });
});

describe("the notices it builds", () => {
  const deposit = { depositId: "dep_1", reference: "BX-100041", amount: "15000", currency: "USD", payerName: "Pooled Investor Three", payerBankName: "Some Bank", fee: "12.50" };

  it("are shaped as the live ones were captured, signed the way the route checks", () => {
    const settled = buildDepositDelivery(deposit, "settled", "a-secret");
    expect(JSON.parse(settled.body)).toMatchObject({ name: "deposit.settled", data: { id: "dep_1", amount: "15000", currency: "USD", reference: "BX-100041", status: "SETTLED", payer: { name: "Pooled Investor Three" }, fee: { amount: "12.50", currency: "USD" } } });
    const topUp = buildDepositDelivery(deposit, "top_up", "a-secret");
    expect(JSON.parse(topUp.body)).toMatchObject({ name: "balance.ga.top_up", data: { amount: "15000", ccy: "USD", reference: "BX-100041", transaction_reference: { deposit_id: "dep_1", payer_name: "Pooled Investor Three", payer_bank_name: "Some Bank" } } });
    expect(verifyAirwallexSignature(Buffer.from(settled.body), settled.headers["x-timestamp"], settled.headers["x-signature"], "a-secret")).toBe(true);
    expect(verifyAirwallexSignature(Buffer.from(settled.body), settled.headers["x-timestamp"], settled.headers["x-signature"], "another")).toBe(false);
  });
});

describe("delivering one to the backend", () => {
  const deliver = (deposit: Parameters<typeof buildDepositDelivery>[0], notice: "settled" | "top_up") => {
    const { body, headers } = buildDepositDelivery(deposit, notice, env.AIRWALLEX_WEBHOOK_SECRET);
    return request(app).post("/aw-webhook").set(headers).send(body);
  };

  it("funds the investment whose reference it carries, through the real handler; sending both notices, or the same deposit again, applies it once", async () => {
    const investor = await createInvestorWithPayoutAccount();
    const investment = await createPendingFundingInvestment(investor.investorProfile.id, "50000.00");
    const deposit = { depositId: newReplayDepositId(), reference: investment.internalRef, amount: "50000", currency: "USD", payerName: investor.investorProfile.fullName, payerBankName: "Some Bank", fee: null };

    expect((await deliver(deposit, "settled")).status).toBe(200);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).status).toBe("pending_approval");
    expect((await deliver(deposit, "top_up")).status).toBe(200);
    expect((await deliver(deposit, "settled")).status).toBe(200);
    expect(await prisma.paymentTransaction.count({ where: { direction: "inbound", airwallexRef: deposit.depositId } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { type: "deposit_received", sourceId: investment.id } })).toBe(1);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: investment.id } })).amountReceived!.toFixed(2)).toBe("50000.00");
  });

  it("a notice signed with the wrong secret is refused like any other", async () => {
    const deposit = { depositId: newReplayDepositId(), reference: "BX-000000", amount: "10", currency: "USD", payerName: null, payerBankName: null, fee: null };
    const { body, headers } = buildDepositDelivery(deposit, "settled", "not-the-secret");
    expect((await request(app).post("/aw-webhook").set(headers).send(body)).status).toBe(400);
  });
});
