import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { assertTransferSimulationAllowed, planTransitions, simulateTransfer, type AirwallexCall } from "../../scripts/lib/simulateTransfer";
import { buildTransferEvent, postSignedWebhook } from "../helpers/airwallex";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createFundedInvestment, getRefund, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";

// scripts/dev-simulate-transfer.ts settles a sandbox transfer, which the sandbox never does by itself. It
// is guarded to local development against an Airwallex sandbox, only ever calls Airwallex, and leaves
// every change to the real webhook path.

const DEV_URL = "postgresql://user:pass@localhost:5432/bricketx_portal_dev";
const SANDBOX = "https://api-demo.airwallex.com";

describe("the simulation refuses to run outside local development against the sandbox", () => {
  it("accepts the local dev database, outside production, against a sandbox host", () => {
    expect(assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "development", AIRWALLEX_BASE_URL: `${SANDBOX}/` })).toBe(SANDBOX);
    expect(assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" })).toBe("https://api.sandbox.airwallex.com");
  });

  it("refuses production, the test database, a remote database, a missing URL, and any host that is not the sandbox", () => {
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "production", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/NODE_ENV=production/);
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "PRODUCTION", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/NODE_ENV=production/);
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: process.env.DATABASE_URL, AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/Refusing to run against database/);
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/Refusing to run against host/);
    expect(() => assertTransferSimulationAllowed({ AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/DATABASE_URL is not set/);
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "https://api.airwallex.com" })).toThrow(/only ever go to the Airwallex sandbox/);
    expect(() => assertTransferSimulationAllowed({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "" })).toThrow(/AIRWALLEX_BASE_URL/);
  });

  const tsNode = path.resolve(__dirname, "../../node_modules/ts-node/dist/bin.js");
  const script = path.resolve(__dirname, "../../scripts/dev-simulate-transfer.ts");
  function runCli(extraEnv: Record<string, string>) {
    return spawnSync(process.execPath, [tsNode, "--transpile-only", script, "--id", "00000000-0000-0000-0000-000000000000", "--status", "paid"], {
      cwd: path.resolve(__dirname, "../.."),
      env: { PATH: process.env.PATH ?? "", AIRWALLEX_CLIENT_ID: "x", AIRWALLEX_API_KEY: "x", ...extraEnv },
      encoding: "utf8",
      timeout: 90_000,
    });
  }

  it("the command line itself exits non-zero for production, the test database and a live host, before any call", () => {
    const production = runCli({ DATABASE_URL: DEV_URL, NODE_ENV: "production", AIRWALLEX_BASE_URL: SANDBOX });
    expect(production.status).toBe(1);
    expect(production.stderr).toMatch(/NODE_ENV=production/);

    const testDb = runCli({ DATABASE_URL: process.env.DATABASE_URL!, NODE_ENV: "development", AIRWALLEX_BASE_URL: SANDBOX });
    expect(testDb.status).toBe(1);
    expect(testDb.stderr).toMatch(/Refusing to run against database/);

    const live = runCli({ DATABASE_URL: DEV_URL, NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.airwallex.com" });
    expect(live.status).toBe(1);
    expect(live.stderr).toMatch(/only ever go to the Airwallex sandbox/);
  }, 180_000);
});

describe("which sandbox steps settle a transfer", () => {
  it("walks forward through the valid statuses to paid, or fails in one step", () => {
    expect(planTransitions("SCHEDULED", "paid")).toEqual(["PROCESSING", "SENT", "PAID"]);
    expect(planTransitions("PROCESSING", "paid")).toEqual(["SENT", "PAID"]);
    expect(planTransitions("SENT", "paid")).toEqual(["PAID"]);
    expect(planTransitions("PAID", "paid")).toEqual([]);
    expect(planTransitions("PROCESSING", "failed")).toEqual(["FAILED"]);
    expect(planTransitions("PAID", "failed")).toEqual(["FAILED"]); // a bank return
  });

  it("says plainly when it cannot", () => {
    expect(() => planTransitions("FAILED", "paid")).toThrow(/cannot be paid/);
    expect(() => planTransitions("CANCELLED", "failed")).toThrow(/cannot be failed/);
    expect(() => planTransitions("IN_APPROVAL", "paid")).toThrow(/not a state it can be settled from/);
  });
});

/** A stand-in for Airwallex's sandbox: each simulated step moves the fake transfer and, as Airwallex does,
 * delivers the matching signed webhook to this backend's real route. Nothing else touches the database. */
function sandboxCall(transferId: string, requestId: string, seen: string[]): AirwallexCall {
  return async (method, urlPath, body) => {
    if (method === "GET") return { status: 200, body: { status: fakeAirwallex.transfers.find((t) => t.id === transferId)!.status } };
    const next = (body as { next_status: string }).next_status;
    seen.push(next);
    fakeAirwallex.setStatus(transferId, next);
    if (next === "PAID") await postSignedWebhook(app, buildTransferEvent("payout.transfer.paid", { transferId, requestId }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    if (next === "FAILED") await postSignedWebhook(app, buildTransferEvent("payout.transfer.failed", { transferId, requestId, failureReason: "Returned by the beneficiary bank" }), { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(urlPath).toContain(`/simulation/transfers/${transferId}/transition`);
    return { status: 200, body: { id: transferId, status: next } };
  };
}

async function sentRefund() {
  const { investment } = await createFundedInvestment({ principal: "50000.00" });
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));
  await sendApprovedRefunds();
  const transfer = fakeAirwallex.transfers[0];
  return { maker, refundId, transfer };
}

describe("settling a sandbox refund through the real webhook path", () => {
  it("paid: the refund stays 'sent' through every simulated step and completes only when the webhook arrives", async () => {
    const { maker, refundId, transfer } = await sentRefund();
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("sent");
    expect(transfer.status).toBe("SCHEDULED");

    const seen: string[] = [];
    const result = await simulateTransfer(sandboxCall(transfer.id, transfer.requestId!, seen), { id: transfer.id, target: "paid" });
    expect(result.refused).toBeNull();
    expect(result.startedAt).toBe("SCHEDULED");
    expect(seen).toEqual(["PROCESSING", "SENT", "PAID"]);

    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("completed");
    expect(refund.payment.status).toBe("completed");
    await expectLedgerConsistent();
  });

  it("a step Airwallex refuses stops the walk and reports what it said, changing nothing here", async () => {
    const { maker, refundId, transfer } = await sentRefund();
    const call: AirwallexCall = async (method) => (method === "GET" ? { status: 200, body: { status: "SCHEDULED" } } : { status: 400, body: { message: "Invalid status transition" } });
    const result = await simulateTransfer(call, { id: transfer.id, target: "paid" });
    expect(result.refused).toEqual({ to: "PROCESSING", message: "Invalid status transition" });
    expect(result.steps).toHaveLength(1);
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("sent");
  });

  it("failed: the refund fails exactly as when Airwallex really fails it", async () => {
    const { maker, refundId, transfer } = await sentRefund();
    await simulateTransfer(sandboxCall(transfer.id, transfer.requestId!, []), { id: transfer.id, target: "failed" });
    const refund = (await getRefund(maker, refundId)).body.refund;
    expect(refund.status).toBe("failed");
    expect(refund.failure.reason).toContain("Returned by the beneficiary bank");
  });

  it("paid, then failed: a simulated bank return ends as a returned refund", async () => {
    const { maker, refundId, transfer } = await sentRefund();
    const call = sandboxCall(transfer.id, transfer.requestId!, []);
    await simulateTransfer(call, { id: transfer.id, target: "paid" });
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("completed");
    await simulateTransfer(call, { id: transfer.id, target: "failed" });
    expect((await getRefund(maker, refundId)).body.refund.status).toBe("returned");
    expect(await prisma.notification.count({ where: { channel: "email", type: "payments.refund_returned" } })).toBe(2);
    await expectLedgerConsistent();
  });
});
