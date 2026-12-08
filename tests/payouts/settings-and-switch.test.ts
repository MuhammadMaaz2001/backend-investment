import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { prisma } from "../../src/lib/prisma";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { assertAirwallexEnvironment, isAirwallexSandboxHost } from "../../src/config/airwallexEnvironment";
import { sendingEnabledDefault, getPayoutSettings } from "../../src/payouts/settings";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { PAYOUT_MINIMUM_DEFAULT } from "../../src/config/constants";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { sentEmails } from "../helpers/mailer";
import { createAdminWith } from "../factories/refunds";
import { followLink } from "../factories/dashboard";
import { AFTER_Q1, approvedBatch, buildAsOf, dueQuarterScenario, payoutApi, paymentOf, sendApproved } from "../factories/payouts";
import request from "supertest";
import { app } from "../../src/app";

// The environment guard, the sending switch (the kill switch) and the minimum payout setting.

let worker: ReturnType<typeof createNotificationWorker>;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

describe("the app refuses the wrong Airwallex for where it runs", () => {
  const SANDBOXES = ["https://api.sandbox.airwallex.com", "https://api-demo.airwallex.com/", "https://API-DEMO.airwallex.com"];
  const LIVE = ["https://api.airwallex.com", "https://api.airwallex.com/"];

  it("a process that is not production may only use a sandbox host", () => {
    for (const env of ["development", "test", "staging", ""]) {
      for (const url of SANDBOXES) expect(() => assertAirwallexEnvironment(env, url), `${env} ${url}`).not.toThrow();
      for (const url of LIVE) expect(() => assertAirwallexEnvironment(env, url), `${env} ${url}`).toThrow(/not an Airwallex sandbox host/);
    }
    expect(() => assertAirwallexEnvironment("development", "https://example.com")).toThrow(/sandbox/);
    expect(() => assertAirwallexEnvironment("development", "https://api.sandbox.airwallex.com.evil.example")).toThrow();
    expect(() => assertAirwallexEnvironment("development", "not a url")).toThrow(/valid URL/);
  });

  it("production refuses a sandbox host and accepts the live one", () => {
    for (const url of SANDBOXES) expect(() => assertAirwallexEnvironment("production", url), url).toThrow(/production must use the live Airwallex/);
    for (const url of LIVE) expect(() => assertAirwallexEnvironment("production", url), url).not.toThrow();
    expect(() => assertAirwallexEnvironment("PRODUCTION", "https://api.sandbox.airwallex.com")).toThrow();
  });

  it("an unset URL is fine anywhere: such a machine can receive webhooks and cannot send", () => {
    for (const env of ["development", "production", "test"]) expect(() => assertAirwallexEnvironment(env, undefined)).not.toThrow();
    expect(isAirwallexSandboxHost("https://api.sandbox.airwallex.com")).toBe(true);
    expect(isAirwallexSandboxHost("https://api.airwallex.com")).toBe(false);
  });

  const ROOT = path.resolve(__dirname, "../..");
  const tsNode = path.resolve(ROOT, "node_modules/ts-node/dist/bin.js");
  const load = (env: Record<string, string>) =>
    spawnSync(process.execPath, [tsNode, "--transpile-only", "-e", 'require("./src/config/env"); console.log("started");'], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", timeout: 90_000 });

  it("the real configuration module refuses to start, in both directions, and starts when they agree", () => {
    const productionOnSandbox = load({ NODE_ENV: "production", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" });
    expect(productionOnSandbox.status).not.toBe(0);
    expect(productionOnSandbox.stderr).toMatch(/production must use the live Airwallex/);

    const developmentOnLive = load({ NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.airwallex.com" });
    expect(developmentOnLive.status).not.toBe(0);
    expect(developmentOnLive.stderr).toMatch(/not an Airwallex sandbox host/);

    const developmentOnSandbox = load({ NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" });
    expect(developmentOnSandbox.stderr).not.toMatch(/Airwallex/);
    expect(developmentOnSandbox.stdout).toContain("started");
  }, 120_000);
});

describe("the sending switch", () => {
  it("is on by default outside production and off by default in production", async () => {
    expect(sendingEnabledDefault(false)).toBe(true);
    expect(sendingEnabledDefault(true)).toBe(false);
    const s = await getPayoutSettings();
    expect(s).toMatchObject({ sendingEnabled: true, sendingEnabledIsDefault: true });
  });

  it("only the super admin can change it, with a reason; every change is audited and emailed to the payments admins, naming who", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    expect((await payoutApi.setSending(finance, false)).status).toBe(403);
    expect((await payoutApi.setSending(admin, false)).status).toBe(403);
    expect((await payoutApi.setSending(await createAdminWith(["compliance_admin"]), false)).status).toBe(403);
    expect((await request(app).put("/admin/payouts/settings/sending").set(superAdmin.headers).send({ enabled: false })).status).toBe(422); // no reason
    expect((await request(app).put("/admin/payouts/settings/sending").set(superAdmin.headers).send({ enabled: "no", reason: "A reason here" })).status).toBe(422);
    expect(await prisma.payoutSettings.count()).toBe(0);

    const off = await payoutApi.setSending(superAdmin, false, "Pausing until the first live run is checked");
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ sendingEnabled: false, sendingEnabledIsDefault: false });
    expect(off.body.updatedBy.id).toBe(superAdmin.user.id);
    const trail = await prisma.auditLog.findFirstOrThrow({ where: { action: "payout_sending_disabled" } });
    expect(trail.actor).toBe(superAdmin.user.id);
    expect(JSON.parse(trail.details!)).toMatchObject({ from: true, to: false, reason: "Pausing until the first live run is checked" });
    await vi.waitFor(() => expect(sentEmails.filter((e) => e.to === finance.user.email && /switched on or off/i.test(e.subject))).toHaveLength(1));
    const mail = sentEmails.find((e) => e.to === finance.user.email && /switched on or off/i.test(e.subject))!;
    expect(mail.body).toContain(superAdmin.user.email);
    expect((await payoutApi.settings(finance)).body.sendingEnabled).toBe(false);
    expect((await payoutApi.setSending(superAdmin, true, "Checked, switching back on")).body.sendingEnabled).toBe(true);
  });

  it("while it is off, approved lines stay approved and unsent, nothing is claimed, and the dashboard says so; switching on sends them", async () => {
    const s = await dueQuarterScenario();
    const superAdmin = await createAdminWith(["super_admin"]);
    await payoutApi.setSending(superAdmin, false, "Pausing for a check");
    const { lines } = await approvedBatch(s);
    const payment = await paymentOf(lines[0].id);

    expect(await sendApproved()).toBe(0);
    expect(await sendOutboundPayment(payment.id)).toBe("not_claimed");
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } })).sendAttempts).toBe(0);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } })).status).toBe("approved");

    const dash = (await request(app).get("/admin/dashboard").set(superAdmin.headers)).body;
    const item = dash.workQueue.find((i: { key: string }) => i.key === "payout_sending_paused");
    expect(item).toMatchObject({ count: 1, link: { path: "/admin/payouts", query: { status: "approved" } } });
    expect((await followLink(superAdmin, item.link)).body.total).toBe(1);

    await payoutApi.setSending(superAdmin, true, "All checked, sending");
    expect((await request(app).get("/admin/dashboard").set(superAdmin.headers)).body.workQueue.some((i: { key: string }) => i.key === "payout_sending_paused")).toBe(false);
    expect(await sendApproved()).toBe(1);
    expect(fakeAirwallex.transfers).toHaveLength(1);
  });

  it("an admin's retry does not send while it is off either", async () => {
    const s = await dueQuarterScenario();
    const superAdmin = await createAdminWith(["super_admin"]);
    const { lines } = await approvedBatch(s);
    fakeAirwallex.failNext("definitive");
    await sendApproved();
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } })).status).toBe("failed");
    await payoutApi.setSending(superAdmin, false, "Pausing before retrying");
    const retried = await payoutApi.retry(s.maker, lines[0].id);
    expect(retried.status).toBe(200);
    expect(retried.body.payout.status).toBe("approved");
    expect(fakeAirwallex.createCalls).toHaveLength(1);
  });
});

describe("the minimum payout", () => {
  it("is 50.00 until someone changes it, and only an admin or the super admin can", async () => {
    expect(PAYOUT_MINIMUM_DEFAULT).toBe("50.00");
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    expect((await payoutApi.settings(finance)).body).toMatchObject({ minimumPayout: "50.00", minimumPayoutIsDefault: true, updatedBy: null });
    expect((await payoutApi.setMinimum(finance, "75")).status).toBe(403);
    expect((await payoutApi.setMinimum(await createAdminWith(["compliance_admin"]), "75")).status).toBe(403);
    for (const bad of ["-1", "abc", "75.555", ""]) expect((await payoutApi.setMinimum(admin, bad)).status, bad).toBe(422);
    expect(await prisma.payoutSettings.count()).toBe(0);

    const res = await payoutApi.setMinimum(admin, "75");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ minimumPayout: "75.00", minimumPayoutIsDefault: false });
    expect(res.body.updatedBy.id).toBe(admin.user.id);
    expect((await payoutApi.setMinimum(await createAdminWith(["super_admin"]), "0")).body.minimumPayout).toBe("0.00");
  });

  it("is audited with the old and new figure, and emailed to every payments admin, naming who changed it", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    await payoutApi.setMinimum(admin, "100");
    const trail = await prisma.auditLog.findFirstOrThrow({ where: { action: "payout_minimum_changed" } });
    expect(trail.actor).toBe(admin.user.id);
    expect(JSON.parse(trail.details!)).toEqual({ from: "50.00", to: "100.00" });
    await vi.waitFor(() => expect(sentEmails.filter((e) => e.to === finance.user.email && /minimum payout was changed/i.test(e.subject))).toHaveLength(1));
    expect(sentEmails.find((e) => /minimum payout was changed/i.test(e.subject))!.body).toContain(admin.user.email);
  });

  it("applies to the next build: an amount under it is not built, over it is", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" });
    const admin = await createAdminWith(["admin"]);
    await payoutApi.setMinimum(admin, "999999");
    expect(await buildAsOf(AFTER_Q1)).toMatchObject({ linesCreated: 0, belowMinimum: 1 });
    await payoutApi.setMinimum(admin, "50");
    expect(await buildAsOf(AFTER_Q1)).toMatchObject({ linesCreated: 1 });
    void s;
  });
});
