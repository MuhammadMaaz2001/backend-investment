import { randomUUID } from "node:crypto";
import { authenticator } from "otplib";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import type { Prisma } from "../../src/generated/prisma/client";
import type { AgentLapseReason } from "../../src/generated/prisma/client";
import { hashPassword } from "../../src/lib/password";
import { seedDefaultTiers } from "../../src/commissions/seedTiers";
import { clawBackUnpaidCommission } from "../../src/maturity/commissionHook";
import { authHeaderFor } from "../helpers/auth";
import { validatedAccountData } from "./bank";
import { createRealActivatedInvestment } from "./portfolio";
import { approveRequest, createAdminWith, createInvestorWithPayoutAccount, type TestAdmin } from "./refunds";
import { createReturnsPackage } from "./returns";
import { DEFAULT_TEST_PASSWORD } from "./users";

/** The five default tiers, as `npm run db:seed` makes them (the test reset empties the table between tests). */
export const seedTiers = () => seedDefaultTiers(prisma);

export const AGENT_BANK = { bankName: "West Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" };

/**
 * An agent: a user with the `agent` role (password only: agents use no two-factor sign-in), an agent profile with a code, and (by default) a
 * validated bank account so commission can be paid to it. `lapsed` makes them lapsed; `licenceExpiresOn` records a licence. `legacyMfaSecret`
 * gives them the stored authenticator an agent may still hold from before agents stopped using it (never asked for).
 */
export async function createAgent(
  options: { name?: string; email?: string; lapsed?: AgentLapseReason; licenceExpiresOn?: string | null; bank?: Record<string, unknown> | false; status?: "active" | "inactive"; passwordPending?: boolean; capabilityStart?: string | null; legacyMfaSecret?: boolean } = {},
) {
  const now = new Date();
  const secret = options.legacyMfaSecret ? authenticator.generateSecret() : null;
  const user = await prisma.user.create({
    data: {
      email: options.email ?? `agent-${randomUUID()}@test.example.local`,
      password: await hashPassword(DEFAULT_TEST_PASSWORD),
      status: options.status ?? "active",
      emailVerified: true,
      passwordPending: options.passwordPending ?? false,
      displayName: options.name ?? "Test Agent",
      twoFactorEnabled: secret !== null,
      twoFactorSecret: secret,
      createdAt: now,
      updatedAt: now,
    },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleKey: "agent" } });
  const agent = await prisma.agentProfile.create({
    data: {
      userId: user.id,
      agentCode: `BXA-${randomUUID().slice(0, 6).toUpperCase()}`,
      createdAt: now,
      updatedAt: now,
      licenceExpiresOn: options.licenceExpiresOn ? new Date(`${options.licenceExpiresOn}T00:00:00Z`) : null,
      capabilityPeriodStartedOn: options.capabilityStart === null ? null : new Date(`${options.capabilityStart ?? now.toISOString().slice(0, 10)}T00:00:00Z`),
      ...(options.lapsed ? { lapsedAt: now, lapseReason: options.lapsed } : {}),
    },
  });
  if (options.bank !== false) await createAgentBank(agent.id, `${options.name ?? "Test"} Agent`, options.bank);
  return { user, agent, legacyMfaSecret: secret, headers: authHeaderFor(user.id, { roles: ["agent"] }) };
}

export type TestAgent = Awaited<ReturnType<typeof createAgent>>;

/** A complete bank account for an agent, by default one the bank network has accepted. */
export async function createAgentBank(agentId: string, holder = "Test Agent", bank?: Record<string, unknown>, validation: "validated" | "not_validated" | "refused" = "validated") {
  const data = validatedAccountData(agentId, holder, { bankDetails: (bank ?? AGENT_BANK) as object });
  const [firstName, ...rest] = holder.split(" ");
  return prisma.agentBankAccount.create({
    data: {
      agentId,
      legalName: data.legalName,
      firstName,
      lastName: rest.join(" ") || "Agent",
      addressStreet: data.addressStreet,
      addressCity: data.addressCity,
      addressPostcode: data.addressPostcode,
      addressCountry: data.addressCountry,
      bankDetails: data.bankDetails as Prisma.InputJsonValue,
      detailsChangedAt: new Date(),
      validationStatus: validation,
      validatedAt: validation === "validated" ? new Date() : null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}

export const agentApi = (agent: { headers: { Authorization: string } }) => ({
  get: (path: string) => request(app).get(`/agent${path}`).set(agent.headers),
  post: (path: string, body: Record<string, unknown> = {}) => request(app).post(`/agent${path}`).set(agent.headers).send(body),
  patch: (path: string, body: Record<string, unknown>) => request(app).patch(`/agent${path}`).set(agent.headers).send(body),
  delete: (path: string) => request(app).delete(`/agent${path}`).set(agent.headers),
});

/**
 * One investor and one package, and a way to activate the investor's investments under an agent the real way (a deposit through the webhook, the
 * activation approval decided by another admin): each call is a new investment, so the investor's running total under the agent grows.
 */
export async function agentInvestorScenario(agent: { agent: { id: string } }, options: { weights?: string[]; fullName?: string } = {}) {
  const { pkg, categories } = await createReturnsPackage({ weights: options.weights });
  const investor = await createInvestorWithPayoutAccount({ fullName: options.fullName ?? "Amara Okafor" });
  await prisma.investorProfile.update({ where: { id: investor.investorProfile.id }, data: { referredByAgentId: agent.agent.id } });
  const activate = async (principal: string, extra: { amount?: number; agentId?: string | null } = {}) => {
    const r = await createRealActivatedInvestment({ existing: { investor, pkg, categories }, principal, amount: extra.amount, agentId: extra.agentId === undefined ? agent.agent.id : (extra.agentId ?? undefined) });
    return r.investment;
  };
  return { investor, pkg, categories, activate };
}

export const commissionOf = (investmentId: string) => prisma.commission.findUnique({ where: { investmentId } });
export const assessmentOf = (investmentId: string) => prisma.commissionAssessment.findUnique({ where: { investmentId } });

/**
 * The investment early-exits today (or on `exitDate`): the signed maturity date is kept and the date it moved to is the exit date, which is what
 * the exit's approval does, and then the commission hook runs.
 */
export async function earlyExit(investmentId: string, exitDate: Date = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z")) {
  const inv = await prisma.investment.findUniqueOrThrow({ where: { id: investmentId } });
  if (!inv.originalMaturityDate) await prisma.investment.update({ where: { id: investmentId }, data: { originalMaturityDate: inv.maturityDate, maturityDate: exitDate } });
  return prisma.$transaction((tx) => clawBackUnpaidCommission(tx, investmentId));
}

export const maker = () => createAdminWith(["finance_admin"]);
export const checker = () => createAdminWith(["admin"]);

export const batchApi = {
  build: (admin: TestAdmin) => request(app).post("/admin/commissions/batches/build").set(admin.headers).send({}),
  raise: (admin: TestAdmin, batchId: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/commissions/batches/${batchId}/raise`).set(admin.headers).send(body),
  get: (admin: TestAdmin, batchId: string) => request(app).get(`/admin/commissions/batches/${batchId}`).set(admin.headers),
};

/** Builds the draft, raises it as the maker and approves it as the checker; returns the batch id. */
export async function payBatch(makerAdmin: TestAdmin, checkerAdmin: TestAdmin) {
  const built = await batchApi.build(makerAdmin);
  if (built.status !== 200 || !built.body.batchId) throw new Error(`build failed: ${built.status} ${JSON.stringify(built.body)}`);
  const raised = await batchApi.raise(makerAdmin, built.body.batchId);
  if (raised.status !== 201) throw new Error(`raise failed: ${raised.status} ${JSON.stringify(raised.body)}`);
  const approved = await approveRequest(checkerAdmin, raised.body.approvalRequest.id);
  if (approved.status !== 200) throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  return built.body.batchId as string;
}
