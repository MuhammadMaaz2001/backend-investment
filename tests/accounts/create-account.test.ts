import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { getRedis } from "../../src/lib/redis";
import { setLogSink } from "../../src/lib/logger";
import { ACCOUNT_CREATIONS_PER_HOUR } from "../../src/config/constants";
import { createAdmin, createUser } from "../factories/users";
import { createAdminWith } from "../factories/refunds";
import { createAgent, seedTiers } from "../factories/agents";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { freshTotp } from "../helpers/mfa";
import { failNextSends, sentEmails } from "../helpers/mailer";

// The super admin creates an investor, an admin or an agent with a password (POST /admin/accounts). The password follows the registration rule,
// is emailed to the account's address and appears nowhere else: not in a log line, an audit row, a notification row or the response.

const PASSWORD = "Chosen@Pass123";
let counter = 0;
const freshEmail = (prefix: string) => `${prefix}-${Date.now()}-${++counter}@test.example.local`;

async function superAdmin() {
  const { user } = await createAdmin({ roles: ["super_admin"] });
  return { user, headers: authHeaderFor(user.id, { roles: ["super_admin"] }) };
}

const create = (headers: object, body: Record<string, unknown>) => request(app).post("/admin/accounts").set(headers).send(body);
const investorBody = (overrides: Record<string, unknown> = {}) => ({ kind: "investor", name: "Ivy Investor", email: freshEmail("investor"), password: PASSWORD, phone: "+447700900123", ...overrides });
const adminBody = (overrides: Record<string, unknown> = {}) => ({ kind: "admin", name: "Ada Admin", email: freshEmail("admin"), password: PASSWORD, roles: ["finance_admin"], ...overrides });
const agentBody = (overrides: Record<string, unknown> = {}) => ({ kind: "agent", name: "Alex Agent", email: freshEmail("agent"), password: PASSWORD, ...overrides });
const login = (email: string, password = PASSWORD) => request(app).post("/auth/login").send({ email, password });
const credentialsMailTo = (to: string) => sentEmails.find((m) => m.to === to && m.subject === "Your Investment Portal account");
const alerts = () => sentEmails.filter((m) => env.SECURITY_ALERT_EMAILS.includes(m.to));

let logLines: string[] = [];
beforeEach(async () => {
  await seedTiers();
  logLines = [];
  setLogSink((line) => void logLines.push(line));
});
afterEach(() => {
  setLogSink(null);
});

describe("creating an investor", () => {
  it("creates a pending_kyc investor with the email already verified, emails the sign-in details, and they sign in straight into KYC", async () => {
    const sa = await superAdmin();
    const body = investorBody({ country: "gb" });
    const res = await create(sa.headers, body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: "investor", credentialsEmailSent: true });
    expect(res.body.investor).toMatchObject({ fullName: "Ivy Investor", email: body.email, phone: "+447700900123", country: "GB", accountStatus: "pending_kyc", emailVerified: true, referredByAgentId: null });

    const user = await prisma.user.findUniqueOrThrow({ where: { email: body.email }, include: { userRoles: true } });
    expect(user).toMatchObject({ status: "pending_kyc", emailVerified: true, passwordPending: false, twoFactorEnabled: false });
    expect(user.userRoles.map((r) => r.roleKey)).toEqual(["investor"]);
    expect(await prisma.auditLog.count({ where: { action: "investor_created", actor: sa.user.id, entityId: user.id } })).toBe(1);
    const verified = await prisma.auditLog.findFirstOrThrow({ where: { action: "email_verified", entityId: user.id } });
    expect(JSON.parse(String(verified.details))).toEqual({ method: "created_by_super_admin" });

    const mail = credentialsMailTo(body.email)!;
    expect(mail.body).toContain(env.PORTAL_URL);
    expect(mail.body).toContain(`Email: ${body.email}`);
    expect(mail.body).toContain(`Password: ${PASSWORD}`);
    expect(mail.body).toMatch(/security settings/);
    expect(mail.body).not.toMatch(/two-factor/i);
    expect(mail.html).toBeUndefined();

    // Signs in with the emailed password: a full session, no MFA, and the KYC routes open (no "verify your email" refusal).
    const signedIn = await login(body.email);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.mfaRequired).toBeUndefined();
    expect((await request(app).get("/kyc/me").set({ Authorization: `Bearer ${signedIn.body.accessToken}` })).status).toBe(200);
    // No investor creation alerts the security addresses.
    expect(alerts()).toHaveLength(0);
  });

  it("a referral code links the investor to that agent exactly as at sign-up", async () => {
    const sa = await superAdmin();
    const agent = await createAgent();
    const res = await create(sa.headers, investorBody({ referralCode: ` ${agent.agent.agentCode} ` }));
    expect(res.status).toBe(201);
    expect(res.body.investor.referredByAgentId).toBe(agent.agent.id);
    const link = await prisma.agentReferralLink.findFirstOrThrow({ where: { investorId: res.body.investor.id } });
    expect(link).toMatchObject({ agentId: agent.agent.id, source: "referral_code", status: "approved" });
    expect(link.appliedAt).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: agent.user.id, type: "agent.investor_linked" } })).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "investor_created", actor: sa.user.id } });
    expect(JSON.parse(String(audit.details))).toMatchObject({ referred: true, agentId: agent.agent.id });
  });

  it("a code no agent has, or one of a lapsed or deactivated agent, is refused with a clear message, and nothing is created or sent", async () => {
    const sa = await superAdmin();
    const lapsed = await createAgent({ lapsed: "admin_set" });
    const inactive = await createAgent({ status: "inactive" });
    const cases: [string, string, RegExp][] = [
      ["BXA-NOPE99", "REFERRAL_CODE_UNKNOWN", /No agent has this referral code/],
      [lapsed.agent.agentCode, "REFERRAL_CODE_AGENT_LAPSED", /has lapsed/],
      [inactive.agent.agentCode, "REFERRAL_CODE_AGENT_INACTIVE", /deactivated/],
    ];
    for (const [code, errorCode, message] of cases) {
      const body = investorBody({ referralCode: code });
      const res = await create(sa.headers, body);
      expect(res.status, code).toBe(422);
      expect(res.body.error.code).toBe(errorCode);
      expect(res.body.error.message).toMatch(message);
      expect(await prisma.user.count({ where: { email: body.email } })).toBe(0);
      expect(credentialsMailTo(body.email)).toBeUndefined();
    }
    expect(await prisma.auditLog.count({ where: { action: "investor_created" } })).toBe(0);
  });

  it("requires a phone number by the registration rule, and the password by the registration rule", async () => {
    const sa = await superAdmin();
    expect((await create(sa.headers, investorBody({ phone: undefined }))).status).toBe(422);
    expect((await create(sa.headers, investorBody({ phone: "12" }))).status).toBe(422);
    for (const password of ["Short1A", "alllowercase1", "ALLUPPERCASE1", "NoDigitsHere"]) {
      expect((await create(sa.headers, investorBody({ password }))).status, password).toBe(422);
    }
    expect((await create(sa.headers, investorBody({ country: "UK" }))).status).toBe(422);
  });
});

describe("creating an admin", () => {
  it("creates the admin with the chosen roles, who must still set up two-factor sign-in at the first sign-in", async () => {
    const sa = await superAdmin();
    const body = adminBody({ roles: ["finance_admin", "compliance_admin"] });
    const res = await create(sa.headers, body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: "admin", credentialsEmailSent: true });
    expect(res.body.admin).toMatchObject({ email: body.email, name: "Ada Admin", roles: ["compliance_admin", "finance_admin"], status: "active", mfaEnrolled: false, isSuperAdmin: false, invitationExpiresAt: null });
    expect(await prisma.adminInvitation.count({ where: { userId: res.body.admin.id } })).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "admin_created", entityId: res.body.admin.id } });
    expect(audit.actor).toBe(sa.user.id);
    expect(JSON.parse(String(audit.details))).toEqual({ roles: ["compliance_admin", "finance_admin"] });
    expect(await prisma.auditLog.count({ where: { action: "email_verified", entityId: res.body.admin.id } })).toBe(1);

    const mail = credentialsMailTo(body.email)!;
    expect(mail.body).toContain(env.ADMIN_PORTAL_URL);
    expect(mail.body).toContain(`Password: ${PASSWORD}`);
    expect(mail.body).toMatch(/two-factor sign-in/);

    const signedIn = await login(body.email);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.mfaEnrollmentRequired).toBe(true);
    expect(signedIn.headers["set-cookie"]).toBeUndefined();
  });

  it("needs a fresh authenticator code in X-Step-Up-Code; an investor or agent account does not", async () => {
    const sa = await superAdmin();
    const bare = bareAuthHeaderFor(sa.user.id, { roles: ["super_admin"] });
    const missing = await create(bare, adminBody());
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe("STEP_UP_REQUIRED");
    const wrong = await create({ ...bare, "X-Step-Up-Code": "000000" }, adminBody());
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("STEP_UP_INVALID");
    expect(await prisma.auditLog.count({ where: { action: "admin_created" } })).toBe(0);
    expect(alerts()).toHaveLength(0);

    expect((await create({ ...bare, "X-Step-Up-Code": await freshTotp(sa.user.id) }, adminBody())).status).toBe(201);
    expect((await create(bare, investorBody())).status).toBe(201);
    expect((await create(bare, agentBody())).status).toBe(201);
  });

  it("alerts SECURITY_ALERT_EMAILS after commit: roles, account id, time, address, the super admin - never the password", async () => {
    const sa = await superAdmin();
    const res = await create(sa.headers, adminBody({ roles: ["admin"] }));
    expect(res.status).toBe(201);
    const sent = alerts();
    expect(sent).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
    expect(sent.map((m) => m.to).sort()).toEqual([...env.SECURITY_ALERT_EMAILS].sort());
    expect(sent[0].subject).toBe("Security alert: a new admin account was created");
    const body = sent[0].body;
    expect(body).toContain("Roles: Admin");
    expect(body).toContain(`New account: ${res.body.admin.id}`);
    expect(body).toMatch(/Time: \d{4}-\d\d-\d\dT/);
    expect(body).toMatch(/From address: \S+/);
    expect(body).toContain(`Done by: ${sa.user.email}`);
    expect(body).not.toContain(PASSWORD);
  });

  it("the same alert goes out when an admin is invited", async () => {
    const sa = await superAdmin();
    const res = await request(app).post("/admin/admins").set(sa.headers).send({ email: freshEmail("invited"), name: "Ian Invited", roles: ["compliance_admin"] });
    expect(res.status).toBe(201);
    const sent = alerts();
    expect(sent).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
    expect(sent[0].subject).toBe("Security alert: a new admin was invited");
    expect(sent[0].body).toContain("Roles: Compliance admin");
    expect(sent[0].body).toContain(`New account: ${res.body.admin.id}`);
    expect(sent[0].body).toContain(`Done by: ${sa.user.email}`);
    expect(sent[0].body).not.toMatch(/set-password\?token=/);
  });

  it("never gives super_admin, and refuses an unknown role", async () => {
    const sa = await superAdmin();
    expect((await create(sa.headers, adminBody({ roles: ["super_admin"] }))).status).toBe(422);
    expect((await create(sa.headers, adminBody({ roles: ["investor"] }))).status).toBe(422);
    expect((await create(sa.headers, adminBody({ roles: [] }))).status).toBe(422);
  });
});

describe("creating an agent", () => {
  it("creates the same agent profile as an invitation, signed in with the password alone", async () => {
    const sa = await superAdmin();
    const body = agentBody({ licenceNumber: "FCA-9", licenceAuthority: "FCA", licenceExpiresOn: new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10) });
    const res = await create(sa.headers, body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: "agent", credentialsEmailSent: true });
    expect(res.body.agent).toMatchObject({ email: body.email, name: "Alex Agent", status: "active", mfaEnrolled: false, invitationExpiresAt: null, lapse: null });
    expect(res.body.agent.code).toMatch(/^BXA-[A-Z0-9]{6}$/);
    expect(res.body.agent.licence).toMatchObject({ number: "FCA-9", authority: "FCA", expired: false });
    expect(await prisma.auditLog.count({ where: { action: "agent_created", entityId: res.body.agent.id } })).toBe(1);

    const mail = credentialsMailTo(body.email)!;
    expect(mail.body).toContain(env.AGENT_PORTAL_URL);
    expect(mail.body).not.toMatch(/two-factor|authenticator/i);

    const signedIn = await login(body.email);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.mfaRequired).toBeUndefined();
    expect(signedIn.body.mfaEnrollmentRequired).toBeUndefined();
    expect((await request(app).get("/agent/me").set({ Authorization: `Bearer ${signedIn.body.accessToken}` })).status).toBe(200);
    expect(alerts()).toHaveLength(0);
  });
});

describe("who may create, and an address already in use", () => {
  it("is the super admin's alone", async () => {
    for (const role of ["admin", "finance_admin", "compliance_admin"]) {
      expect((await create((await createAdminWith([role])).headers, investorBody())).status, role).toBe(403);
    }
    expect((await create(authHeaderFor((await createUser()).user.id), investorBody())).status).toBe(403);
    expect((await create({}, investorBody())).status).toBe(401);
  });

  it("an address any account has is 409, whatever its case and state (closed, deactivated, a pending invitation), and nothing is sent", async () => {
    const sa = await superAdmin();
    const closed = await createUser({ email: freshEmail("closed"), status: "closed" });
    const deactivated = await createAdmin({ email: freshEmail("deactivated") });
    await prisma.user.update({ where: { id: deactivated.user.id }, data: { status: "inactive" } });
    const pending = freshEmail("pending");
    expect((await request(app).post("/admin/admins").set(sa.headers).send({ email: pending, name: "Pat Pending", roles: ["admin"] })).status).toBe(201);
    const active = await createUser({ email: freshEmail("active") });

    const before = sentEmails.filter((m) => m.subject === "Your Investment Portal account").length;
    for (const email of [closed.user.email.toUpperCase(), deactivated.user.email, pending, `  ${active.user.email.replace(/^a/, "A")}  `]) {
      for (const body of [investorBody({ email }), adminBody({ email }), agentBody({ email })]) {
        const res = await create(sa.headers, body);
        expect(res.status, `${body.kind} ${email}`).toBe(409);
        expect(res.body.error.message).toBe("An account with this email address already exists.");
      }
    }
    expect(sentEmails.filter((m) => m.subject === "Your Investment Portal account").length).toBe(before);
    expect(await prisma.auditLog.count({ where: { action: { in: ["investor_created", "admin_created", "agent_created"] } } })).toBe(0);
  });

  it("refuses an unknown kind and extra fields", async () => {
    const sa = await superAdmin();
    expect((await create(sa.headers, { ...investorBody(), kind: "super_admin" })).status).toBe(422);
    expect((await create(sa.headers, { ...investorBody(), roles: ["admin"] })).status).toBe(422);
    expect((await create(sa.headers, { ...agentBody(), phone: "+447700900123" })).status).toBe(422);
  });
});

describe("the limit and a failed email", () => {
  it(`allows ${ACCOUNT_CREATIONS_PER_HOUR} creations an hour per super admin, then 429 with Retry-After`, async () => {
    const sa = await superAdmin();
    await getRedis().set(`account_creations:${sa.user.id}`, String(ACCOUNT_CREATIONS_PER_HOUR - 1), "EX", 3600);
    expect((await create(sa.headers, investorBody())).status).toBe(201);
    const refused = await create(sa.headers, investorBody());
    expect(refused.status).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("when the email cannot be sent the account stays and the response says so; the log names no address and no password", async () => {
    const sa = await superAdmin();
    const body = agentBody();
    failNextSends(1, `provider refused ${body.email} ${PASSWORD}`);
    const res = await create(sa.headers, body);
    expect(res.status).toBe(201);
    expect(res.body.credentialsEmailSent).toBe(false);
    expect(await prisma.user.count({ where: { email: body.email } })).toBe(1);
    expect(logLines.some((l) => l.includes("sign-in details email failed"))).toBe(true);
    const logged = logLines.join("\n");
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(body.email);
  });
});

describe("the password is nowhere but the email", () => {
  it("not in a log line, an audit row, a notification row or the response, for every kind", async () => {
    const sa = await superAdmin();
    const agent = await createAgent();
    const responses = [
      await create(sa.headers, investorBody({ referralCode: agent.agent.agentCode })),
      await create(sa.headers, adminBody()),
      await create(sa.headers, agentBody()),
    ];
    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    }
    const audit = await prisma.auditLog.findMany();
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    const notifications = await prisma.notification.findMany();
    expect(notifications.length).toBeGreaterThan(0); // the agent's "investor linked" bell
    expect(JSON.stringify(notifications)).not.toContain(PASSWORD);
    expect(logLines.join("\n")).not.toContain(PASSWORD);
    // Stored only as a hash.
    for (const user of await prisma.user.findMany({ where: { email: { contains: "@test.example.local" } } })) expect(user.password).not.toContain(PASSWORD);
    // The only place it went: the three emails to the new accounts.
    expect(sentEmails.filter((m) => m.body.includes(PASSWORD)).map((m) => m.subject)).toEqual(["Your Investment Portal account", "Your Investment Portal account", "Your Investment Portal account"]);
  });
});
