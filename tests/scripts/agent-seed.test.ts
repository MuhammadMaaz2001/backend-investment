import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import * as esignAdmin from "../../src/esign/adminService";
import { publishTestTemplate } from "../factories/esign";
import * as earlyExit from "../../src/maturity/earlyExit";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { verifyPassword } from "../../src/lib/password";
import { expectLedgerConsistent } from "../helpers/ledger";
import { createAdmin } from "../factories/users";
import { createSpv } from "../factories/catalog";
import { createAgent, agentInvestorScenario, seedTiers } from "../factories/agents";
import { AGREEMENT_FIELDS, positionFor } from "../../scripts/lib/agreementTemplateFields";
import { AGENT_SEED_2_EMAIL, AGENT_SEED_EMAIL, AGENT_SEED_EXTRAS, AGENT_SEED_INVESTORS, AGENT_SEED_NOTES, assertAgentSeedAllowed, seedAgentScenarios, type AgentSeedReport } from "../../scripts/lib/agentScenarios";
import { readSeedSecrets } from "../../scripts/lib/devSeedGuard";

// The dev agent seed, run for real against the test database: through the real services, ending with the books balanced, the clock put back, nothing of
// anyone else touched, and a second run that builds nothing.

const MAKER_EMAIL = "seed-finance@test.example.local";
const CHECKER_EMAIL = "seed-admin@test.example.local";
const PASSWORD = "Agent-Seed-Passw0rd!";
const TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const secrets = { password: PASSWORD, totpSecret: TOTP_SECRET };
const validated = async () => ({ outcome: "validated" as const });
const options = { secrets, makerEmail: MAKER_EMAIL, checkerEmail: CHECKER_EMAIL, validate: validated };
const DAY = 24 * 60 * 60 * 1000;

async function registerRealTemplate() {
  const pdfBytes = readFileSync(join(__dirname, "..", "fixtures", "agreement-template.pdf"));
  const objectKey = `esign/templates/agent-seed-test-${Date.now()}.pdf`;
  await putObject(objectKey, pdfBytes, "application/pdf");
  const { template } = await esignAdmin.registerTemplate("00000000-0000-0000-0000-000000000000", { name: PRIMARY_AGREEMENT_TEMPLATE_NAME, objectKey });
  const { role: investor } = await esignAdmin.createTemplateRole(template.id, { roleKey: EsignRoleKey.investor, label: "Investor", signingOrder: 1, required: true });
  const { role: witness } = await esignAdmin.createTemplateRole(template.id, { roleKey: EsignRoleKey.witness, label: "Witness", signingOrder: 2, required: false });
  for (const spec of AGREEMENT_FIELDS) {
    await esignAdmin.createField(template.id, {
      templateRoleId: spec.role === "investor" ? investor.id : witness.id,
      type: spec.type,
      label: spec.label,
      fillMode: spec.fillMode,
      dataBinding: spec.dataBinding,
      page: spec.page,
      position: positionFor(spec),
      required: spec.required,
    });
  }
  await publishTestTemplate(template.id);
}

async function setUp() {
  await createSpv({ name: "Agent seed test SPV" });
  await createAdmin({ email: MAKER_EMAIL, roles: ["finance_admin"] });
  await createAdmin({ email: CHECKER_EMAIL, roles: ["admin"] });
  await registerRealTemplate();
}

/** The agent's own payments, read through the agent's own service. */
async function agentPaymentsOf(agentUserId: string) {
  const { listOwnPayments } = await import("../../src/agents/portal");
  return (await listOwnPayments(agentUserId, { page: 1, pageSize: 100 })).payments;
}

/** The agent's own book, read through the agent's own service. */
async function agentBook(agentUserId: string) {
  const { listOwnInvestors } = await import("../../src/agents/portal");
  return (await listOwnInvestors(agentUserId, { page: 1, pageSize: 100 })).investors;
}

const stageOf = (report: AgentSeedReport, key: string) => [...report.investors, ...report.extras].find((r) => r.key === key)!;

describe("the guard", () => {
  const dev = "postgresql://u:p@localhost:5432/bricketx_portal_dev";
  it("runs only with NODE_ENV exactly development and against the local dev database", () => {
    expect(() => assertAgentSeedAllowed({ NODE_ENV: "development", DATABASE_URL: dev })).not.toThrow();
    for (const NODE_ENV of ["production", "test", "", undefined]) expect(() => assertAgentSeedAllowed({ NODE_ENV, DATABASE_URL: dev })).toThrow(/NODE_ENV is exactly "development"/);
    expect(() => assertAgentSeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test" })).toThrow(/Refusing to run against database/);
    expect(() => assertAgentSeedAllowed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev" })).toThrow(/Refusing to run against host/);
  });
  it("needs both secrets and never echoes them", () => {
    expect(() => readSeedSecrets({ DEV_SEED_PASSWORD: PASSWORD })).toThrow(/DEV_SEED_TOTP_SECRET/);
    try {
      readSeedSecrets({ DEV_SEED_PASSWORD: "short", DEV_SEED_TOTP_SECRET: TOTP_SECRET });
    } catch (err) {
      expect(String(err)).not.toContain("short");
    }
  });
});

describe("the agent seed", () => {
  it("builds the agent, an investor at each pipeline stage, a paid commission, a clawed-back one, a debt and a held payment, through the real services", async () => {
    await setUp();
    const realNow = Date.now();
    const lines: string[] = [];
    const report = await seedAgentScenarios({ ...options, log: (l) => lines.push(l) });

    // The agent: the shared password and no two-factor sign-in (agents use none), a validated bank account, a licence 60 days out, a BXA- code.
    const user = await prisma.user.findUniqueOrThrow({ where: { email: AGENT_SEED_EMAIL }, include: { agentProfile: { include: { bankAccount: true } }, userRoles: true } });
    expect(user.userRoles.map((r) => r.roleKey)).toEqual(["agent"]);
    expect(user).toMatchObject({ status: "active", twoFactorEnabled: false, twoFactorSecret: null, passwordPending: false, emailVerified: true });
    expect(await verifyPassword(user.password, PASSWORD)).toBe(true);
    expect(user.agentProfile!.agentCode).toMatch(/^BXA-/);
    expect(user.agentProfile!.bankAccount!.validationStatus).toBe("validated");
    const licence = user.agentProfile!.licenceExpiresOn!.toISOString().slice(0, 10);
    expect(licence).toBe(new Date(new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z").getTime() + 60 * DAY).toISOString().slice(0, 10));
    expect(await prisma.adminInvitation.count({ where: { userId: user.id, usedAt: null, revokedAt: null } })).toBe(0); // no live link to a password it already has
    expect(report.agent).toMatchObject({ outcome: "created", code: user.agentProfile!.agentCode });

    // Seven throwaway investors on the .test domain, every one linked to the agent by code, each at the stage it was meant to show.
    expect(report.investors).toHaveLength(7);
    for (const spec of AGENT_SEED_INVESTORS) {
      expect(spec.email.endsWith("@example.test")).toBe(true);
      const row = await prisma.user.findUniqueOrThrow({ where: { email: spec.email }, include: { investorProfile: true } });
      expect(row.investorProfile!.referredByAgentId).toBe(user.agentProfile!.id);
      expect(await verifyPassword(row.password, PASSWORD)).toBe(true);
      expect(await prisma.agentReferralLink.count({ where: { investorId: row.investorProfile!.id, agentId: user.agentProfile!.id, source: "referral_code", status: "approved" } })).toBe(1);
    }
    expect(report.investors.map((r) => [r.key, r.stage])).toEqual([
      ["lead", "lead"],
      ["kyc_in_progress", "kyc_in_progress"],
      ["kyc_approved", "kyc_approved"],
      ["committed", "committed"],
      ["funded", "funded"],
      ["active", "active"],
      ["early_exit", "active"],
    ]);
    expect(stageOf(report, "committed").status).toBe("pending_funding");
    expect(stageOf(report, "funded").status).toBe("pending_approval");
    expect(stageOf(report, "active").status).toBe("active");
    expect(stageOf(report, "early_exit").status).toBe("matured");
    // The investor with an approved case has a validated account; the lead and the in-progress case have none and no investment.
    const lead = await prisma.investorProfile.findFirstOrThrow({ where: { user: { email: AGENT_SEED_INVESTORS[0].email } }, include: { investingAccounts: true, kycProfile: true } });
    expect([lead.investingAccounts.length, lead.kycProfile]).toEqual([0, null]);

    // Every investment follows the agent frozen at commit.
    const investments = await prisma.investment.findMany({ where: { id: { in: report.investors.map((r) => r.investmentId).filter((id): id is string => Boolean(id)) } } });
    expect(investments).toHaveLength(4);
    for (const inv of investments) expect(inv.agentId).toBe(user.agentProfile!.id);

    // The $300,000 investor's commission accrued (the 250,000 tier, 2.5%), was built into the draft by the real build, and was paid with the debt
    // investor's: the batch raised, approved by a second admin, the transfer sent and settled.
    const active = await prisma.commission.findUniqueOrThrow({ where: { investmentId: stageOf(report, "active").investmentId! }, include: { payment: { include: { batch: true } } } });
    expect(active.amount.toFixed(2)).toBe("7500.00");
    expect(active.status).toBe("paid");
    expect(active.payment!.batch.status).toBe("approved");
    expect(active.payment!.status).toBe("paid");
    expect(report.draft).toMatchObject({ outcome: "built", reference: active.payment!.batch.reference });
    expect(await prisma.commissionBatch.count()).toBe(2); // the paid one, and the draft holding the held payment
    expect(await prisma.commissionPayment.count()).toBe(2);

    // The early-exit investor's commission was taken back: reversed before it could be paid, so it is in no payment.
    const exit = await prisma.investment.findUniqueOrThrow({ where: { id: stageOf(report, "early_exit").investmentId! } });
    expect(exit.originalMaturityDate).not.toBeNull();
    expect(exit.maturityDate!.getTime()).toBeLessThan(exit.originalMaturityDate!.getTime());
    const clawed = await prisma.commission.findUniqueOrThrow({ where: { investmentId: exit.id } });
    expect(clawed).toMatchObject({ status: "clawed_back", paymentId: null });
    expect(clawed.amount.toFixed(2)).toBe("6250.00");
    expect(report.commissions.map((c) => [c.key, c.status, c.inDraftBatch])).toEqual([
      ["active", "paid", false],
      ["early_exit", "clawed_back", false],
      ["debt", "clawed_back", false],
      ["held", "accrued", true],
    ]);
    // It was activated 30 days ago (the moved clock), and ended inside its clawback period.
    expect(exit.startDate!.getTime()).toBeLessThan(Date.now() - 29 * DAY);

    // The two outcome flags.
    expect(report.extras.map((r) => r.key)).toEqual(["kyc_rejected", "account_closed", "debt", "held"]);
    for (const spec of AGENT_SEED_EXTRAS) {
      const row = await prisma.investorProfile.findFirstOrThrow({ where: { user: { email: spec.email } } });
      expect(row.referredByAgentId, spec.key).toBe(user.agentProfile!.id);
    }
    expect((await prisma.kycProfile.findFirstOrThrow({ where: { investor: { user: { email: AGENT_SEED_EXTRAS[0].email } } } })).status).toBe("rejected");
    expect((await prisma.user.findUniqueOrThrow({ where: { email: AGENT_SEED_EXTRAS[1].email } })).status).toBe("closed");
    const flags = Object.fromEntries((await agentBook(user.id)).map((i) => [i.name, i.flags]));
    expect(flags["Rita Rejected"]).toEqual({ kycRejected: true, accountClosed: false });
    expect(flags["Colin Closed"]).toEqual({ kycRejected: false, accountClosed: true });

    // A debt: the debt investor's commission was paid, then her investment ended early inside the clawback period.
    const debtCommission = await prisma.commission.findUniqueOrThrow({ where: { investmentId: stageOf(report, "debt").investmentId! }, include: { payment: true } });
    expect(debtCommission.payment!.status).toBe("paid");
    const debt = await prisma.commissionDebt.findUniqueOrThrow({ where: { commissionId: debtCommission.id } });
    expect(debt).toMatchObject({ agentId: user.agentProfile!.id, status: "open" });
    expect(debt.amount.toFixed(2)).toBe(debtCommission.amount.toFixed(2));
    expect(report.debt).toMatchObject({ outcome: "opened", amount: debt.amount.toFixed(2), status: "open" });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: stageOf(report, "debt").investmentId! } })).startDate!.getTime()).toBeLessThan(Date.now() - 39 * DAY);

    // A held payment: the held investor's commission, less what is owed back, held by an admin in a new draft batch.
    const heldCommission = await prisma.commission.findUniqueOrThrow({ where: { investmentId: stageOf(report, "held").investmentId! }, include: { payment: { include: { batch: true } } } });
    const heldPayment = heldCommission.payment!;
    expect(heldPayment).toMatchObject({ status: "held", heldReason: "admin_hold", heldAgentReason: "documents_needed" });
    expect(heldPayment.batch.status).toBe("draft");
    expect(heldPayment.offsetAmount.toFixed(2)).toBe((debt.amount.lt(heldPayment.commissionAmount) ? debt.amount : heldPayment.commissionAmount).toFixed(2));
    expect(report.heldPayment).toMatchObject({ outcome: "held", reference: heldPayment.batch.reference, reason: "documents_needed", agentMessage: expect.stringMatching(/document/) });
    // ...and the agent reads exactly that reason, and nothing of the note.
    const own = await agentPaymentsOf(user.id);
    const heldView = own.find((p) => p.id === heldPayment.id)!;
    expect(heldView).toMatchObject({ status: "held", holdMessage: report.heldPayment.agentMessage });
    expect(JSON.stringify(own)).not.toContain("Dev seed: held");

    // The agent's notes: overdue, due today, upcoming, done.
    const notes = await prisma.agentNote.findMany({ where: { agentId: user.agentProfile!.id } });
    expect(notes).toHaveLength(AGENT_SEED_NOTES.length);
    const today = new Date().toISOString().slice(0, 10);
    const noteOf = (key: string) => notes.find((n) => n.body === AGENT_SEED_NOTES.find((x) => x.key === key)!.body)!;
    expect(noteOf("overdue").remindOn!.toISOString().slice(0, 10) < today).toBe(true);
    expect(noteOf("today").remindOn!.toISOString().slice(0, 10)).toBe(today);
    expect(noteOf("upcoming").remindOn!.toISOString().slice(0, 10) > today).toBe(true);
    expect(noteOf("done").doneAt).not.toBeNull();
    for (const key of ["overdue", "today", "upcoming"]) expect(noteOf(key).doneAt, key).toBeNull();

    // The second agent: lapsed by an admin, with a reason, and the same shared password (no two-factor sign-in).
    const second = await prisma.user.findUniqueOrThrow({ where: { email: AGENT_SEED_2_EMAIL }, include: { agentProfile: true } });
    expect(second).toMatchObject({ status: "active", twoFactorEnabled: false, twoFactorSecret: null, passwordPending: false });
    expect(second.agentProfile).toMatchObject({ lapseReason: "admin_set" });
    expect(second.agentProfile!.lapsedAt).not.toBeNull();
    expect(second.agentProfile!.lapseNote).toMatch(/Dev seed/);
    expect(report.secondAgent).toMatchObject({ outcome: "created", lapsed: true, reason: "admin_set" });

    // Books balanced, the clock put back, and no secret in anything printed or returned.
    await expectLedgerConsistent();
    expect(Math.abs(Date.now() - realNow)).toBeLessThan(5 * 60 * 1000);
    expect(new Date().getFullYear()).toBe(new Date(realNow).getFullYear());
    const printed = JSON.stringify(report) + lines.join("\n");
    expect(printed).not.toContain(PASSWORD);
    expect(printed).not.toContain(TOTP_SECRET);
  });

  it("a second run builds nothing and leaves everything as it is", async () => {
    await setUp();
    const first = await seedAgentScenarios(options);
    const counts = async () => [
      await prisma.user.count(),
      await prisma.investment.count(),
      await prisma.commission.count(),
      await prisma.commissionBatch.count(),
      await prisma.commissionPayment.count(),
      await prisma.ledgerTransaction.count(),
      await prisma.approvalRequest.count(),
      await prisma.agentReferralLink.count(),
      await prisma.earlyExitRequest.count(),
      await prisma.auditLog.count(),
      await prisma.commissionDebt.count(),
      await prisma.agentNote.count(),
      await prisma.accountClosureRequest.count(),
      await prisma.notification.count(),
    ];
    const before = await counts();
    const second = await seedAgentScenarios(options);
    expect(await counts()).toEqual(before);
    expect(second.agent).toMatchObject({ outcome: "already_exists", code: first.agent.code });
    expect(second.investors.map((r) => r.account)).toEqual(Array(7).fill("already_exists"));
    expect(second.investors.filter((r) => r.principal).map((r) => r.investment)).toEqual(Array(4).fill("already_there"));
    expect(second.draft).toMatchObject({ outcome: "already_there", reference: first.draft.reference });
    expect(second.tiers).toBe("already_there");
    expect(second.extras.map((r) => r.account)).toEqual(Array(4).fill("already_exists"));
    expect(second.debt).toMatchObject({ outcome: "already_there", amount: first.debt.amount });
    expect(second.heldPayment).toMatchObject({ outcome: "already_there", reference: first.heldPayment.reference });
    expect(second.notes.map((n) => n.outcome)).toEqual(Array(4).fill("already_there"));
    expect(second.secondAgent).toMatchObject({ outcome: "already_exists", code: first.secondAgent.code, lapsed: true });
  });

  it("carries on from an early exit that stopped half way instead of starting another, and puts the clock back after the failure", async () => {
    await setUp();
    const realNow = Date.now();
    const spy = vi.spyOn(earlyExit, "raiseEarlyExitSettlement").mockRejectedValueOnce(new Error("the deductions could not be raised"));
    await expect(seedAgentScenarios(options)).rejects.toThrow(/could not be raised/);
    spy.mockRestore();
    expect(Math.abs(Date.now() - realNow)).toBeLessThan(5 * 60 * 1000);

    // Stopped after the investor asked and the company agreed: still running, one request, no settlement, and no draft batch yet.
    const exit = await prisma.investment.findFirstOrThrow({ where: { investor: { user: { email: AGENT_SEED_INVESTORS[6].email } } } });
    expect(exit.status).toBe("active");
    expect(await prisma.earlyExitRequest.findMany({ where: { investmentId: exit.id } })).toMatchObject([{ status: "approved" }]);
    expect(await prisma.maturitySettlement.count({ where: { investmentId: exit.id } })).toBe(0);
    expect(await prisma.commissionBatch.count()).toBe(0);

    const second = await seedAgentScenarios(options);
    expect(stageOf(second, "early_exit").status).toBe("matured");
    expect(await prisma.earlyExitRequest.count({ where: { investmentId: exit.id } })).toBe(1);
    expect(await prisma.maturitySettlement.count({ where: { investmentId: exit.id } })).toBe(1);
    expect((await prisma.commission.findUniqueOrThrow({ where: { investmentId: exit.id } })).status).toBe("clawed_back");
    expect(second.draft.outcome).toBe("built");
    await expectLedgerConsistent();
  });

  it("does not touch an agent, or an investor, it did not create", async () => {
    await setUp();
    const stranger = await prisma.user.create({ data: { email: AGENT_SEED_EMAIL, password: "x", status: "active", emailVerified: true, createdAt: new Date(), updatedAt: new Date() } });
    await expect(seedAgentScenarios(options)).rejects.toThrow(/not an agent/);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: stranger.id } })).password).toBe("x");
    expect(await prisma.investment.count()).toBe(0);
  });

  it("leaves another agent's waiting commission alone unless told to build the draft anyway", async () => {
    await setUp();
    await seedTiers();
    const other = await createAgent();
    const s = await agentInvestorScenario(other);
    const theirs = await s.activate("250000.00");
    const commissionOf = () => prisma.commission.findUniqueOrThrow({ where: { investmentId: theirs.id } });
    expect((await commissionOf()).paymentId).toBeNull();

    const held = await seedAgentScenarios(options);
    expect(held.draft.outcome).toBe("not_built");
    expect(held.draft.note).toMatch(/other agents/);
    expect(held.debt).toMatchObject({ outcome: "not_built" });
    expect(held.debt.note).toMatch(/other agents/);
    expect(held.heldPayment).toMatchObject({ outcome: "not_built" });
    expect(await prisma.commissionBatch.count()).toBe(0);
    expect((await commissionOf()).paymentId).toBeNull(); // not built into anything

    const built = await seedAgentScenarios({ ...options, buildDraftAnyway: true });
    expect(built.draft.outcome).toBe("built");
    expect(await prisma.commissionBatch.count()).toBe(1);
    expect(await prisma.commissionPayment.count()).toBe(2); // the seed agent's and the other agent's, which the build covers by design
    expect((await commissionOf()).paymentId).not.toBeNull();
    // ...but nothing is ever PAID from a batch that holds another agent's payment: approving it would pay them too.
    expect(built.debt).toMatchObject({ outcome: "not_built" });
    expect(built.debt.note).toMatch(/other agents' payments/);
    expect(await prisma.commissionBatch.count({ where: { status: { not: "draft" } } })).toBe(0);
  });
});
