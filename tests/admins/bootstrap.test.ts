import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { BootstrapRefusedError, bootstrapSuperAdmin } from "../../src/admins/bootstrap";
import { createAdmin, DEFAULT_TEST_PASSWORD } from "../factories/users";
import { failNextSends, sentEmails } from "../helpers/mailer";
import { startEnrollment } from "../helpers/mfa";

// Batch B, item 4: the production bootstrap of the one super admin (scripts/bootstrap-super-admin.ts runs this).

const EMAIL = "founder@test.example.local";
const linkToken = () => sentEmails.find((m) => m.to === EMAIL)!.body.match(/set-password\?token=([0-9a-f]{64})/)![1];

describe("bootstrapSuperAdmin", () => {
  it("creates the super admin with no password, emails a set-password link, and returns no secret", async () => {
    const result = await bootstrapSuperAdmin({ email: ` ${EMAIL.toUpperCase()} `, name: "Founder" });
    expect(result).toEqual({ outcome: "created" });
    expect(JSON.stringify(result)).not.toMatch(/token|password|code/i);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL }, include: { userRoles: true } });
    expect(user).toMatchObject({ passwordPending: true, status: "active", displayName: "Founder", twoFactorEnabled: false });
    expect(user.userRoles.map((r) => r.roleKey)).toEqual(["super_admin"]);
    expect(await prisma.auditLog.count({ where: { action: "super_admin_bootstrapped", entityId: user.id } })).toBe(1);

    const mails = sentEmails.filter((m) => m.to === EMAIL);
    expect(mails).toHaveLength(1);
    expect(mails[0].body).toMatch(/72 hours/);
    expect(mails[0].body).toMatch(/Super admin/);
  });

  it("first sign-in: the password is the link's, and a real session comes only after MFA enrolment", async () => {
    await bootstrapSuperAdmin({ email: EMAIL });
    const token = linkToken();
    // No password works before the link is used.
    expect((await request(app).post("/auth/login").send({ email: EMAIL, password: DEFAULT_TEST_PASSWORD })).status).toBe(401);
    expect((await request(app).post("/auth/set-password").send({ token, password: "Founder@Pass1" })).status).toBe(200);

    const login = await request(app).post("/auth/login").send({ email: EMAIL, password: "Founder@Pass1" });
    expect(login.body.mfaEnrollmentRequired).toBe(true);
    expect(login.headers["set-cookie"]).toBeUndefined();
    const restricted = { Authorization: `Bearer ${login.body.accessToken}` };
    expect((await request(app).get("/admin/admins").set(restricted)).status).toBe(401);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
    expect((await startEnrollment(restricted, user.id, EMAIL)).status).toBe(200);
  });

  it("refuses when a super admin already exists, changing nothing", async () => {
    await createAdmin({ roles: ["super_admin"] });
    const before = await prisma.user.count();
    await expect(bootstrapSuperAdmin({ email: EMAIL })).rejects.toBeInstanceOf(BootstrapRefusedError);
    await expect(bootstrapSuperAdmin({ email: EMAIL, resend: true })).rejects.toBeInstanceOf(BootstrapRefusedError);
    expect(await prisma.user.count()).toBe(before);
    expect(sentEmails.filter((m) => m.to === EMAIL)).toHaveLength(0);
  });

  it("refuses when the address already has an account", async () => {
    await createAdmin({ roles: ["admin"], email: EMAIL });
    await expect(bootstrapSuperAdmin({ email: EMAIL })).rejects.toThrow(/already exists/);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(0);
  });

  it("if the email cannot be sent, the account is taken back out and the command can be run again", async () => {
    failNextSends(1);
    await expect(bootstrapSuperAdmin({ email: EMAIL })).rejects.toThrow();
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);
    expect(await prisma.adminInvitation.count()).toBe(0);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(0);
    expect(await bootstrapSuperAdmin({ email: EMAIL })).toEqual({ outcome: "created" });
  });

  it("--resend: a fresh link for a super admin who never set a password (the old link dies); refused once they have", async () => {
    await bootstrapSuperAdmin({ email: EMAIL });
    const first = linkToken();
    sentEmails.length = 0;
    expect(await bootstrapSuperAdmin({ email: EMAIL, resend: true })).toEqual({ outcome: "resent" });
    const second = linkToken();
    expect(second).not.toBe(first);
    expect((await request(app).post("/auth/set-password").send({ token: first, password: "Founder@Pass1" })).status).toBe(400);
    // Only for the same address.
    await expect(bootstrapSuperAdmin({ email: "other@test.example.local", resend: true })).rejects.toBeInstanceOf(BootstrapRefusedError);
    expect((await request(app).post("/auth/set-password").send({ token: second, password: "Founder@Pass1" })).status).toBe(200);
    await expect(bootstrapSuperAdmin({ email: EMAIL, resend: true })).rejects.toBeInstanceOf(BootstrapRefusedError);
  });
});

describe("the script never prints a password, token or code", () => {
  const source = readFileSync(path.join(__dirname, "../../scripts/bootstrap-super-admin.ts"), "utf8");
  const service = readFileSync(path.join(__dirname, "../../src/admins/bootstrap.ts"), "utf8");

  it("prints only fixed sentences: no call of console.* mentions a variable carrying a secret", () => {
    const calls = source.match(/console\.(log|error|warn|info)\([^;]*;/gs) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    // Fixed sentences only: no interpolation, and no property that carries a secret.
    for (const call of calls) expect(call).not.toMatch(/\$\{|\.token|\.password|invitation/i);
    // The service logs nothing at all.
    expect(service).not.toMatch(/console\./);

  });
});
