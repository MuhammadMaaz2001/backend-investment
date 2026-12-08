import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { settleAgentBankValidations, runAgentBankValidationRetry } from "../../src/agents/bank";
import { createAdminWith } from "../factories/refunds";
import { agentApi, createAgent } from "../factories/agents";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { emailedCode } from "../helpers/mfa";

// The agent's own payout account: entered only by the agent, a change to existing details waits for an emailed code, Airwallex's answer is
// recorded for admins and never shown to the agent, and a refused account holds their payments.

const FIRST = {
  accountHolder: { firstName: "Alex", lastName: "Agent" },
  accountAddress: { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" },
  bankDetails: { bankName: "West Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" },
};

describe("entering the account", () => {
  it("first details apply at once, no code, masked in every view, validated in the background, history and notice written", async () => {
    const agent = await createAgent({ bank: false });
    const api = agentApi(agent);
    const res = await api.post("/bank-account/changes", FIRST);
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    expect(res.body.outcome.bankAccount.bankDetails.accountReference).toBe("••••5432");
    expect(JSON.stringify(res.body)).not.toContain("GB82WEST12345698765432");
    // The bank network's answer is never in the agent's own view.
    expect(res.body.outcome.bankAccount.validation).toBeUndefined();
    expect(res.body.outcome.readiness).toEqual({ complete: true, missing: [] });

    await settleAgentBankValidations();
    expect((await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).validationStatus).toBe("validated");
    expect(await prisma.agentBankAccountChange.count({ where: { agentId: agent.agent.id, kind: "first_entry" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "agent_bank_details_changed", actor: agent.user.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.bank_details_changed", channel: "in_app" } })).toBe(1);
    // The one security message an agent is also emailed (sent by the notification worker, which these tests do not start).
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.bank_details_changed", channel: "email" } })).toBe(1);
    // Stored encrypted.
    const [raw] = await prisma.$queryRaw<{ bank_details_enc: string }[]>`SELECT bank_details_enc FROM agent_bank_accounts WHERE agent_id = ${agent.agent.id}::uuid`;
    expect(String(raw.bank_details_enc)).toMatch(/^bx1\./);
    expect(String(raw.bank_details_enc)).not.toContain("WESTGB2L");
  });

  it("is refused only for an empty required field, with every empty field named", async () => {
    const agent = await createAgent({ bank: false });
    const res = await agentApi(agent).post("/bank-account/changes", { accountHolder: { firstName: "Alex" }, bankDetails: { country: "GB" } });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    expect(res.body.error.details.fieldErrors["accountHolder.lastName"]).toBeDefined();
    expect(res.body.error.details.fieldErrors["bankDetails.bankName"]).toBeDefined();
    expect(res.body.error.details.fieldErrors["bankDetails.swiftBic"]).toBeDefined();
    expect(await prisma.agentBankAccount.count()).toBe(0);
    // A masked value sent back is never saved.
    const masked = await agentApi(agent).post("/bank-account/changes", { ...FIRST, bankDetails: { ...FIRST.bankDetails, iban: "••••5555" } });
    expect(masked.status).toBe(422);
  });

  it("saving identical details does nothing at all", async () => {
    const agent = await createAgent({ bank: false });
    await agentApi(agent).post("/bank-account/changes", FIRST);
    const again = await agentApi(agent).post("/bank-account/changes", FIRST);
    expect(again.status).toBe(200);
    expect(again.body.outcome.status).toBe("unchanged");
    expect(await prisma.agentBankAccountChange.count()).toBe(1);
  });
});

describe("changing existing details", () => {
  const CHANGE = { bankDetails: { ...FIRST.bankDetails, bankName: "Other Bank", iban: "GB29NWBK60161331926819", swiftBic: "NWBKGB2L" } };

  it("waits for the 6-digit code emailed to the agent, and applies only when it is confirmed", async () => {
    const agent = await createAgent();
    const api = agentApi(agent);
    const before = (await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).detailsChangedAt;
    const res = await api.post("/bank-account/changes", CHANGE);
    expect(res.status).toBe(202);
    expect(res.body.outcome.status).toBe("pending_confirmation");
    const changeId = res.body.outcome.change.id as string;
    expect((await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).detailsChangedAt).toEqual(before);

    // The proposal is held encrypted and never shown.
    const own = await api.get("/bank-account");
    expect(own.body.pendingChange.id).toBe(changeId);
    expect(JSON.stringify(own.body)).not.toContain("NWBKGB2L");
    const admin = await createAdminWith(["compliance_admin"]);
    const adminView = await request(app).get(`/admin/agents/${agent.agent.id}/bank-account`).set(admin.headers);
    expect(adminView.status).toBe(200);
    expect(adminView.body.pendingChange).toHaveProperty("expiresAt");
    expect(JSON.stringify(adminView.body)).not.toMatch(/NWBKGB2L|GB29NWBK|GB82WEST12345698765432/);

    const wrong = await api.post(`/bank-account/changes/${changeId}/confirm`, { code: "000000" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("BANK_CHANGE_CODE_INVALID");
    const code = emailedCode(agent.user.email, "bank details confirmation code");
    const ok = await api.post(`/bank-account/changes/${changeId}/confirm`, { code });
    expect(ok.status).toBe(200);
    expect(ok.body.bankAccount.bankDetails.accountReference).toBe("••••6819");
    expect((await api.post(`/bank-account/changes/${changeId}/confirm`, { code })).status).toBe(409);
    await settleAgentBankValidations();
    expect(await prisma.agentBankAccountChange.count({ where: { agentId: agent.agent.id, kind: "change", viaCode: true } })).toBe(1);
    expect((await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).validationStatus).toBe("validated");
  });

  it("can be cancelled while waiting; another agent's change is a 404", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const res = await agentApi(agent).post("/bank-account/changes", CHANGE);
    const changeId = res.body.outcome.change.id as string;
    expect((await agentApi(other).post(`/bank-account/changes/${changeId}/cancel`)).status).toBe(404);
    expect((await agentApi(other).post(`/bank-account/changes/${changeId}/confirm`, { code: "123456" })).status).toBe(404);
    expect((await agentApi(agent).post(`/bank-account/changes/${changeId}/cancel`)).status).toBe(200);
    expect((await agentApi(agent).post(`/bank-account/changes/${changeId}/cancel`)).status).toBe(409);
  });

  it("five wrong codes use the change up", async () => {
    const agent = await createAgent();
    const res = await agentApi(agent).post("/bank-account/changes", CHANGE);
    const changeId = res.body.outcome.change.id as string;
    let last = 0;
    for (let i = 0; i < 6; i += 1) last = (await agentApi(agent).post(`/bank-account/changes/${changeId}/confirm`, { code: "000000" })).status;
    expect(last).toBe(429);
  });
});

describe("the bank network's answer", () => {
  it("a refusal is recorded for admins, tells the payments admins, and is never shown to the agent", async () => {
    await createAdminWith(["finance_admin"]);
    const agent = await createAgent({ bank: false });
    fakeAirwallex.failNextValidate("refuse");
    await agentApi(agent).post("/bank-account/changes", FIRST);
    await settleAgentBankValidations();
    const row = await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } });
    expect(row.validationStatus).toBe("refused");
    expect(row.validationMessage).toBeTruthy();
    const own = await agentApi(agent).get("/bank-account");
    expect(JSON.stringify(own.body)).not.toContain(row.validationMessage!);
    expect(own.body.bankAccount.validation).toBeUndefined();
    const admin = await createAdminWith(["admin"]);
    const adminView = await request(app).get(`/admin/agents/${agent.agent.id}/bank-account`).set(admin.headers);
    expect(adminView.body.bankAccount.validation.status).toBe("refused");
    expect(await prisma.notification.count({ where: { type: "payments.bank_details_refused" } })).toBeGreaterThan(0);
  });

  it("details saved while the bank network was unreachable are checked again by the retry job", async () => {
    const agent = await createAgent({ bank: false });
    fakeAirwallex.failNextValidate("unreachable");
    await agentApi(agent).post("/bank-account/changes", FIRST);
    await settleAgentBankValidations();
    expect((await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).validationStatus).toBe("not_validated");
    expect(await runAgentBankValidationRetry()).toMatchObject({ validated: 1, unavailable: false });
    expect((await prisma.agentBankAccount.findUniqueOrThrow({ where: { agentId: agent.agent.id } })).validationStatus).toBe("validated");
  });
});

describe("who can reach it", () => {
  it("only the agent changes their account: no admin route writes it, and the requirements list is the same for every country", async () => {
    const agent = await createAgent({ bank: false });
    const admin = await createAdminWith(["super_admin"]);
    expect((await request(app).post(`/admin/agents/${agent.agent.id}/bank-account`).set(admin.headers).send(FIRST)).status).toBe(404);
    expect((await request(app).put(`/admin/agents/${agent.agent.id}/bank-account`).set(admin.headers).send(FIRST)).status).toBe(404);
    const reqs = await agentApi(agent).get("/bank-account/requirements?country=KE");
    expect(reqs.status).toBe(200);
    expect(reqs.body.requirements.entityType).toBe("individual");
  });
});
