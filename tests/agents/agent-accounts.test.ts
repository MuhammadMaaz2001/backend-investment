import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { runCapabilityPass, runLicencePass } from "../../src/agents/passes";
import { updateCommissionSettings } from "../../src/commissions/settings";
import { createUser } from "../factories/users";
import { createAdminWith } from "../factories/refunds";
import { createAgent, agentApi, agentInvestorScenario, seedTiers } from "../factories/agents";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";

// The agent account: invited by an admin (no self-registration), a password and no two-factor sign-in, deactivated/reactivated, licence, lapse and
// reinstatement, and the two daily passes that lapse an agent. (The super admin's creation with a password: tests/accounts.)

const PASSWORD = "Fresh@Pass123";
const invite = (admin: { headers: object }, body: Record<string, unknown>) => request(app).post("/admin/agents").set(admin.headers).send(body);
const act = (admin: { headers: object }, id: string, what: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/agents/${id}/${what}`).set(admin.headers).send(body);
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function tokenFor(to: string): string {
  const mail = [...sentEmails].reverse().find((m) => m.to === to && /set-password\?token=/.test(m.body));
  const token = mail?.body.match(/set-password\?token=([0-9a-f]{64})/)?.[1];
  if (!token) throw new Error(`no invitation link emailed to ${to}`);
  return token;
}

async function invited(overrides: Record<string, unknown> = {}) {
  const admin = await createAdminWith(["admin"]);
  const email = `agent-${Math.random().toString(36).slice(2)}@test.example.local`;
  const res = await invite(admin, { email, name: "Alex Agent", ...overrides });
  expect(res.status).toBe(201);
  await vi.waitFor(() => tokenFor(email), { timeout: 5000 });
  return { admin, email, id: res.body.agent.id as string, body: res.body.agent, token: tokenFor(email) };
}

beforeEach(async () => {
  await seedTiers();
});

describe("inviting an agent", () => {
  it("creates an agent account with no password, a code, the agent role, and a link to the AGENT portal", async () => {
    const { id, email, body, token } = await invited({ licenceNumber: "FCA-123", licenceAuthority: "FCA", licenceExpiresOn: day(400) });
    expect(body).toMatchObject({ email, name: "Alex Agent", status: "invited", mfaEnrolled: false, investors: 0, lapse: null });
    expect(body.code).toMatch(/^BXA-[A-Z0-9]{6}$/);
    expect(body.licence).toMatchObject({ number: "FCA-123", authority: "FCA", expired: false });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: body.userId }, include: { userRoles: true } });
    expect(user.passwordPending).toBe(true);
    expect(user.userRoles.map((r) => r.roleKey)).toEqual(["agent"]);
    const mail = sentEmails.find((m) => m.to === email)!;
    expect(mail.body).toContain(`${env.AGENT_PORTAL_URL}/set-password?token=${token}`);
    expect(mail.body).toMatch(/72 hours/);
    expect(await prisma.auditLog.count({ where: { action: "agent_invited", entityId: id } })).toBe(1);
  });

  it("is for admin and super admin only; every admin role may read; an existing address is refused", async () => {
    const body = { email: "someone@test.example.local", name: "Some One" };
    for (const role of ["finance_admin", "compliance_admin"]) expect((await invite(await createAdminWith([role]), body)).status).toBe(403);
    expect((await request(app).post("/admin/agents").set(authHeaderFor((await createUser()).user.id)).send(body)).status).toBe(403);
    const sa = await createAdminWith(["super_admin"]);
    expect((await invite(sa, body)).status).toBe(201);
    expect((await invite(await createAdminWith(["admin"]), body)).status).toBe(409);
    expect((await request(app).get("/admin/agents").set(sa.headers)).status).toBe(200);
    for (const role of ["admin", "finance_admin", "compliance_admin"]) {
      expect((await request(app).get("/admin/agents").set((await createAdminWith([role])).headers)).status).toBe(200);
    }
    const bad = await createAdminWith(["admin"]);
    expect((await invite(bad, { ...body, email: "x@y.com", status: "active" })).status).toBe(422);
    expect((await invite(bad, { email: "nope", name: "x" })).status).toBe(422);
  });

  it("the agent sets a password from the link and then signs in with the password alone: no two-factor sign-in", async () => {
    const { email, token, body } = await invited();
    // The invitation never tells an agent to set up two-factor sign-in.
    const mail = sentEmails.find((m) => m.to === email)!;
    expect(mail.body).not.toMatch(/two-factor|authenticator/i);
    expect(mail.body).toMatch(/sign in to the agent portal/);
    expect((await request(app).post("/auth/login").send({ email, password: PASSWORD })).status).toBe(401); // no password yet
    expect((await request(app).post("/auth/set-password").send({ token, password: PASSWORD })).status).toBe(200);
    expect((await request(app).post("/auth/set-password").send({ token, password: PASSWORD })).status).toBe(400); // single use

    const login = await request(app).post("/auth/login").send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBeUndefined();
    expect(login.body.mfaEnrollmentRequired).toBeUndefined();
    expect(login.body.mfaToken).toBeUndefined();
    expect(String(login.headers["set-cookie"])).toContain("refreshToken="); // a full session at once
    const me = await request(app).get("/agent/me").set({ Authorization: `Bearer ${login.body.accessToken}` });
    expect(me.status).toBe(200);
    expect(me.body.agent).toMatchObject({ code: body.code, email });
    // The two-factor routes are for admins only now.
    expect((await request(app).post("/auth/mfa/enroll/request-code").set({ Authorization: `Bearer ${login.body.accessToken}` }).send()).status).toBe(403);
    expect(await prisma.auditLog.count({ where: { action: "login_mfa_enrollment_required", entityId: body.userId } })).toBe(0);
  });

  it("an agent who set up an authenticator before agents stopped using it is never asked for it, and it stays stored", async () => {
    const agent = await createAgent({ legacyMfaSecret: true });
    const login = await request(app).post("/auth/login").send({ email: agent.user.email, password: "TestPass@1234" });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBeUndefined();
    expect(login.body.mfaEnrollmentRequired).toBeUndefined();
    expect(login.body.accessToken).toEqual(expect.any(String));
    const cookie = String(login.headers["set-cookie"]).match(/refreshToken=([^;]+)/)![1];
    // A refresh does not demand two-factor sign-in either.
    const refreshed = await request(app).post("/auth/refresh").set("Cookie", [`refreshToken=${cookie}`]).send();
    expect(refreshed.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: agent.user.id } });
    expect(user.twoFactorEnabled).toBe(true);
    expect(user.twoFactorSecret).toBe(agent.legacyMfaSecret);
  });

  it("an agent is refused by the investor app and by every investor and admin route", async () => {
    const agent = await createAgent();
    const mobile = await request(app).post("/auth/mobile/login").send({ email: agent.user.email, password: "TestPass@1234" });
    expect(mobile.status).toBe(403);
    expect((await request(app).get("/portfolio").set(agent.headers)).status).toBe(403);
    expect((await request(app).get("/admin/agents").set(agent.headers)).status).toBe(403);
    expect((await request(app).get("/admin/commissions").set(agent.headers)).status).toBe(403);
    // An investor cannot reach the agent portal.
    const investor = await createUser();
    expect((await request(app).get("/agent/me").set(authHeaderFor(investor.user.id))).status).toBe(403);
    // No token, no entry.
    expect((await request(app).get("/agent/me")).status).toBe(401);
  });
});

describe("deactivation", () => {
  it("ends the agent's sessions at once, keeps commission accruing, and reactivation lets them back", async () => {
    const agent = await createAgent();
    const admin = await createAdminWith(["admin"]);
    expect((await agentApi(agent).get("/me")).status).toBe(200);
    expect((await act(admin, agent.agent.id, "deactivate")).status).toBe(200);
    expect((await agentApi(agent).get("/me")).status).toBe(401); // the live check stops the old token now
    const login = await request(app).post("/auth/login").send({ email: agent.user.email, password: "TestPass@1234" });
    expect(login.status).toBe(403);
    const detail = await request(app).get(`/admin/agents/${agent.agent.id}`).set(admin.headers);
    expect(detail.body.agent.status).toBe("deactivated");
    // Accrual is unaffected.
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    expect((await prisma.commission.findUnique({ where: { investmentId: inv.id } }))!.amount.toFixed(2)).toBe("6250.00");

    expect((await act(admin, agent.agent.id, "reactivate")).status).toBe(200);
    expect((await request(app).post("/auth/login").send({ email: agent.user.email, password: "TestPass@1234" })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: { in: ["agent_deactivated", "agent_reactivated"] } } })).toBe(2);
  });

  it("there is no route to reset an agent's two-factor sign-in any more: a stored secret is left untouched", async () => {
    const agent = await createAgent({ legacyMfaSecret: true });
    const admin = await createAdminWith(["admin"]);
    expect((await act(admin, agent.agent.id, "reset-mfa")).status).toBe(404);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: agent.user.id } });
    expect(user.twoFactorSecret).toBe(agent.legacyMfaSecret);
    expect((await agentApi(agent).get("/me")).status).toBe(200);
  });

  it("a new invitation replaces the old link, and only while no password is set", async () => {
    const { admin, id, email, token } = await invited();
    expect((await act(admin, id, "reinvite")).status).toBe(200);
    await vi.waitFor(() => expect(tokenFor(email)).not.toBe(token));
    expect((await request(app).post("/auth/set-password").send({ token, password: PASSWORD })).status).toBe(400);
    expect((await request(app).post("/auth/set-password").send({ token: tokenFor(email), password: PASSWORD })).status).toBe(200);
    expect((await act(admin, id, "reinvite")).status).toBe(409);
  });
});

describe("licence, lapse and reinstatement", () => {
  it("an admin records the licence; the agent is lapsed by hand and reinstated with a note, each leaving a history row", async () => {
    const agent = await createAgent();
    const admin = await createAdminWith(["admin"]);
    const lic = await request(app).put(`/admin/agents/${agent.agent.id}/licence`).set(admin.headers).send({ licenceNumber: "L-1", licenceExpiresOn: day(200) });
    expect(lic.status).toBe(200);
    expect(lic.body.agent.licence).toMatchObject({ number: "L-1", expired: false });
    expect((await request(app).put(`/admin/agents/${agent.agent.id}/licence`).set(admin.headers).send({})).status).toBe(422);

    expect((await act(admin, agent.agent.id, "lapse", { note: "x" })).status).toBe(422);
    const lapsed = await act(admin, agent.agent.id, "lapse", { note: "Complaint under review" });
    expect(lapsed.status).toBe(200);
    expect(lapsed.body.agent.lapse).toMatchObject({ reason: "admin_set", note: "Complaint under review" });
    expect((await act(admin, agent.agent.id, "lapse", { note: "Complaint under review" })).status).toBe(409);
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.lapsed" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: admin.user.id, type: "agents.agent_lapsed", channel: "in_app" } })).toBe(1);
    // The agent sees a message they can act on.
    expect((await agentApi(agent).get("/me")).body.agent.lapse.message).toMatch(/lapsed/i);

    expect((await act(admin, agent.agent.id, "reinstate", { note: "Complaint resolved" })).status).toBe(200);
    const history = await request(app).get(`/admin/agents/${agent.agent.id}/lapse-history`).set(admin.headers);
    expect(history.body.events.map((e: { type: string }) => e.type).sort()).toEqual(["lapsed", "reinstated"]);
    expect((await act(admin, agent.agent.id, "reinstate", { note: "Complaint resolved" })).status).toBe(409);
  });

  it("an agent whose licence ran out is lapsed by the daily pass, told beforehand, and cannot be reinstated until the renewal is recorded", async () => {
    const soon = await createAgent({ licenceExpiresOn: day(10) });
    const gone = await createAgent({ licenceExpiresOn: day(-1) });
    const fine = await createAgent({ licenceExpiresOn: day(300) });
    const admin = await createAdminWith(["admin"]);

    const result = await runLicencePass();
    expect(result).toMatchObject({ alerts: 1, lapses: 1 });
    expect(await prisma.notification.count({ where: { userId: soon.user.id, type: "agent.licence_expiring" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: admin.user.id, type: "agents.licence_expiring", channel: "in_app" } })).toBe(1);
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: gone.agent.id } })).lapseReason).toBe("licence_expired");
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: soon.agent.id } })).lapsedAt).toBeNull();
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: fine.agent.id } })).lapsedAt).toBeNull();
    // Run again: no second alert, no second lapse.
    expect(await runLicencePass()).toMatchObject({ alerts: 0, lapses: 0 });

    expect((await act(admin, gone.agent.id, "reinstate", { note: "Renewal received" })).status).toBe(409);
    await request(app).put(`/admin/agents/${gone.agent.id}/licence`).set(admin.headers).send({ licenceExpiresOn: day(365) });
    expect((await act(admin, gone.agent.id, "reinstate", { note: "Renewal received" })).status).toBe(200);
  });
});

describe("capability targets", () => {
  async function setTargets(body: Record<string, unknown>) {
    const admin = await createAdminWith(["admin"]);
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, body);
    return admin;
  }

  it("nothing is judged while the board has set no target", async () => {
    await createAgent({ capabilityStart: day(-400) });
    expect(await runCapabilityPass()).toEqual({ reviews: 0, lapses: 0 });
  });

  it("targets need a review period, and setting them starts the first period that day", async () => {
    const agent = await createAgent({ capabilityStart: day(-400) });
    const admin = await createAdminWith(["admin"]);
    await expect(updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { capabilityMinInvestors: 2 })).rejects.toThrow(/review period/);
    await updateCommissionSettings({ id: admin.user.id, roles: ["super_admin"] }, { capabilityMinInvestors: 2, capabilityReviewMonths: 6 });
    const started = (await prisma.agentProfile.findUniqueOrThrow({ where: { id: agent.agent.id } })).capabilityPeriodStartedOn!;
    expect(started.toISOString().slice(0, 10)).toBe(day(0));
    expect(await runCapabilityPass()).toEqual({ reviews: 0, lapses: 0 }); // the period has only begun
  });

  it("an agent who missed the target at the end of a review period is lapsed and the admins told; one who met it is not; each result is kept", async () => {
    const missed = await createAgent({ capabilityStart: day(-200) });
    const met = await createAgent({ capabilityStart: day(-200) });
    const s = await agentInvestorScenario(met);
    await s.activate("250000.00");
    // The assessment is permanent, so its time is moved inside the review period with the append-only guard stepped over for this one statement.
    await prisma.$executeRaw`ALTER TABLE commission_assessments DISABLE TRIGGER commission_assessments_append_only`;
    await prisma.$executeRaw`UPDATE commission_assessments SET assessed_at = NOW() - INTERVAL '100 days'`;
    await prisma.$executeRaw`ALTER TABLE commission_assessments ENABLE TRIGGER commission_assessments_append_only`;
    const admin = await setTargets({ capabilityMinClearedCapital: "200000.00", capabilityReviewMonths: 6 });
    // The period ran from 200 days ago; the targets were set today, which reset it, so put the start back to test the review.
    await prisma.agentProfile.updateMany({ data: { capabilityPeriodStartedOn: new Date(`${day(-200)}T00:00:00Z`) } });

    const result = await runCapabilityPass();
    expect(result.reviews).toBe(2);
    expect(result.lapses).toBe(1);
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: missed.agent.id } })).lapseReason).toBe("capability_target_missed");
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: met.agent.id } })).lapsedAt).toBeNull();
    const periods = await request(app).get(`/admin/agents/${missed.agent.id}/capability`).set(admin.headers);
    expect(periods.body.periods).toHaveLength(1);
    expect(periods.body.periods[0]).toMatchObject({ met: false, clearedCapital: "0.00", targetClearedCapital: "200000.00" });
    const metPeriod = await prisma.agentCapabilityPeriod.findFirstOrThrow({ where: { agentId: met.agent.id } });
    expect(metPeriod.met).toBe(true);
    expect(metPeriod.clearedCapital.toFixed(2)).toBe("250000.00");
    expect(metPeriod.eligibleInvestors).toBe(1);
    // The result is permanent.
    await expect(prisma.agentCapabilityPeriod.delete({ where: { id: metPeriod.id } })).rejects.toThrow(/append-only/);
    // Running the pass again judges nothing twice, and a lapsed agent is not judged again.
    expect(await runCapabilityPass()).toMatchObject({ lapses: 0 });
    // Reinstating after a missed target starts a fresh period.
    expect((await act(admin, missed.agent.id, "reinstate", { note: "Board agreed a new period" })).status).toBe(200);
    expect((await prisma.agentProfile.findUniqueOrThrow({ where: { id: missed.agent.id } })).capabilityPeriodStartedOn!.toISOString().slice(0, 10)).toBe(day(0));
  });
});
