import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { airwallexConnected, assertAirwallexConfigConsistent, missingRequiredEnv } from "../../src/config/startupChecks";
import { prisma } from "../../src/lib/prisma";
import { getRailSettings } from "../../src/payments/channel";
import { runOutboundSweepOnce } from "../../src/payments/outbound";
import { validateStoredAccount } from "../../src/investors/bank/changes";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { bareAuthHeaderFor } from "../helpers/auth";
import { approveRequest, createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove } from "../factories/refunds";
import { approvedBatch, buildAsOf, dueQuarterScenario, AFTER_Q1, paymentOf } from "../factories/payouts";

// How outgoing payments are made: the default rail only the super admin changes (with the code), and a deployment with no Airwallex at all.

const connected = env.AIRWALLEX_CONNECTED;
const settings = (admin: { headers: Record<string, string> }) => request(app).get("/admin/payments/settings").set(admin.headers);
const setRail = (headers: Record<string, string>, rail: string, reason = "The bank network is being replaced") => request(app).put("/admin/payments/settings/outbound-rail").set(headers).send({ rail, reason });

afterEach(() => {
  (env as { AIRWALLEX_CONNECTED: boolean }).AIRWALLEX_CONNECTED = connected;
});

describe("the default outbound rail", () => {
  it("starts as Airwallex, and is read by every payments role", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const res = await settings(finance);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ airwallexConnected: true, webhooksEnabled: true, outboundRail: { configured: "airwallex", effective: "airwallex", isDefault: true, lockedReason: null }, sendingEnabled: expect.any(Boolean) });
    expect((await settings(await createAdminWith(["compliance_admin"]))).status).toBe(403);
  });

  it("is changed by the super admin alone, with the authenticator code, a reason, an audit entry and a notice to the payments admins", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    expect((await setRail(finance.headers, "manual")).status).toBe(403);
    expect((await setRail(admin.headers, "manual")).status).toBe(403);

    const superAdmin = await createAdminWith(["super_admin"]);
    const noCode = await setRail(bareAuthHeaderFor(superAdmin.user.id, { roles: ["super_admin"] }), "manual");
    expect(noCode.status).toBe(403);
    expect(noCode.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await setRail(superAdmin.headers, "manual", "no")).status).toBe(422);
    expect((await getRailSettings()).configured).toBe("airwallex");

    const done = await setRail(superAdmin.headers, "manual");
    expect(done.status).toBe(200);
    expect(done.body.outboundRail).toMatchObject({ configured: "manual", effective: "manual", isDefault: false });
    expect(done.body.updatedBy).toMatchObject({ id: superAdmin.user.id });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "outbound_rail_changed" } });
    expect(JSON.parse(String(audit.details))).toMatchObject({ from: "airwallex", to: "manual", reason: "The bank network is being replaced" });
    expect(await prisma.notification.count({ where: { userId: finance.user.id, type: "payments.outbound_rail_changed", channel: "in_app" } })).toBe(1);
  });

  it("is copied onto each payment when it is created: later payments are manual, earlier ones are left alone, and the sender sends only the earlier", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const early = await paymentOf(lines[0].id);
    expect(early.channel).toBe("airwallex");

    const superAdmin = await createAdminWith(["super_admin"]);
    expect((await setRail(superAdmin.headers, "manual")).status).toBe(200);

    const funded = await createFundedInvestment();
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(funded.investment.id));
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    const late = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: refund.paymentTransactionId! } });
    expect(late.channel).toBe("manual");
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: early.id } })).channel).toBe("airwallex");

    expect(await runOutboundSweepOnce()).toBe(1);
    expect(fakeAirwallex.createCalls).toHaveLength(1);
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: late.id } })).status).toBe("pending");

    expect((await setRail(superAdmin.headers, "airwallex")).body.outboundRail.configured).toBe("airwallex");
    void approveRequest;
  });
});

describe("a deployment with no Airwallex", () => {
  it("is recognised by the webhook secret alone, and half a configuration refuses to start", () => {
    expect(airwallexConnected({})).toBe(false);
    expect(airwallexConnected({ AIRWALLEX_WEBHOOK_SECRET: "  " })).toBe(false);
    expect(airwallexConnected({ AIRWALLEX_WEBHOOK_SECRET: "whsec" })).toBe(true);
    expect(() => assertAirwallexConfigConsistent({})).not.toThrow();
    expect(() => assertAirwallexConfigConsistent({ AIRWALLEX_WEBHOOK_SECRET: "whsec", AIRWALLEX_API_KEY: "k" })).not.toThrow();
    expect(() => assertAirwallexConfigConsistent({ AIRWALLEX_API_KEY: "k", AIRWALLEX_CLIENT_ID: "c" })).toThrow(/AIRWALLEX_CLIENT_ID, AIRWALLEX_API_KEY are set but AIRWALLEX_WEBHOOK_SECRET is not/);
    expect(missingRequiredEnv({}, false)).not.toContain("AIRWALLEX_WEBHOOK_SECRET");
  });

  it("starts without the webhook route: the path answers 404 like any unknown one", async () => {
    // A deployment with no Airwallex has none of its variables set (a half configuration refuses to start).
    const names = ["AIRWALLEX_WEBHOOK_SECRET", "AIRWALLEX_CLIENT_ID", "AIRWALLEX_API_KEY", "AIRWALLEX_BASE_URL"];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    vi.resetModules();
    try {
      const { app: manualOnlyApp } = await import("../../src/app");
      const { env: manualEnv } = await import("../../src/config/env");
      expect(manualEnv.AIRWALLEX_CONNECTED).toBe(false);
      expect(manualEnv.AIRWALLEX_WEBHOOK_SECRET).toBeUndefined();
      const res = await request(manualOnlyApp).post("/aw-webhook").set("Content-Type", "application/json").send("{}");
      expect(res.status).toBe(404);
    } finally {
      for (const n of names) if (saved[n] !== undefined) process.env[n] = saved[n];
      vi.resetModules();
    }
  });

  it("works fully manual: every payment is manual, nothing is sent or asked of Airwallex, and the rail cannot be set to it", async () => {
    (env as { AIRWALLEX_CONNECTED: boolean }).AIRWALLEX_CONNECTED = false;
    const view = await getRailSettings();
    expect(view).toMatchObject({ airwallexConnected: false, effective: "manual" });
    expect(view.lockedReason).toMatch(/not connected to Airwallex/);

    const superAdmin = await createAdminWith(["super_admin"]);
    const refused = await setRail(superAdmin.headers, "airwallex");
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("AIRWALLEX_NOT_CONNECTED");
    expect((await setRail(superAdmin.headers, "manual")).status).toBe(200);

    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const payment = await paymentOf(lines[0].id);
    expect(payment.channel).toBe("manual");
    expect(await runOutboundSweepOnce()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);

    // Going back to the bank network is not offered, and a send is never attempted.
    const back = await request(app).post(`/admin/payments/outbound/${payment.id}/use-airwallex`).set(s.maker.headers).send({});
    expect(back.status).toBe(409);
    expect(back.body.error.code).toBe("AIRWALLEX_NOT_CONNECTED");
    const shown = await settings(s.maker);
    expect(shown.body).toMatchObject({ airwallexConnected: false, webhooksEnabled: false, outboundRail: { effective: "manual" } });
  });

  it("does not ask Airwallex to check a bank account, and pays to a complete account that was never validated", async () => {
    (env as { AIRWALLEX_CONNECTED: boolean }).AIRWALLEX_CONNECTED = false;
    const s = await dueQuarterScenario();
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: s.investor.investorProfile.id } });
    await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "not_validated", validatedAt: null } });

    expect(await validateStoredAccount(account.id)).toBe("skipped");
    expect(fakeAirwallex.validateCalls).toHaveLength(0);

    const built = await buildAsOf(AFTER_Q1, s.maker.user.id);
    expect(built.batchId).toBeTruthy();
    const line = await prisma.payout.findFirstOrThrow({ where: { batchId: built.batchId! } });
    expect(line.status).not.toBe("held");
    expect(line.heldReason).toBeNull();
  });

  it("(contrast) while connected, an account Airwallex has not validated still holds a payout on the bank network", async () => {
    const s = await dueQuarterScenario();
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: s.investor.investorProfile.id } });
    await prisma.investingAccount.update({ where: { id: account.id }, data: { validationStatus: "not_validated", validatedAt: null } });
    const built = await buildAsOf(AFTER_Q1, s.maker.user.id);
    const line = await prisma.payout.findFirstOrThrow({ where: { investmentId: s.investor.investment.id } });
    expect(built.batchId === null || line.status === "held").toBe(true);
  });
});
