import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { verifyPassword } from "../../src/lib/password";
import { PRIMARY_AGREEMENT_TEMPLATE_NAME } from "../../src/config/constants";
import {
  STAGING_ADMINS,
  STAGING_INVESTORS,
  STAGING_PACKAGES,
  assertStagingSeedAllowed,
  readStagingSeedSecrets,
  seedAddress,
  seedStaging,
  type StagingSeedSecrets,
} from "../../scripts/lib/stagingSeed";
import { createSpv } from "../factories/catalog";

// The staging demo set (scripts/seed-staging.ts): staging servers only, passwords from the environment, never the super admin, the
// agreement published by one seeded admin and approved by another, and a re-run that changes nothing.

const secrets: StagingSeedSecrets = {
  password: "investor-password-for-tests",
  adminPassword: "admin-password-for-the-tests",
  totpSecret: null,
  mailbox: { local: "qa", domain: "staging.example.test" },
};
const validated = async () => ({ outcome: "validated" as const });

describe("the staging seed's guard", () => {
  it("runs only on a staging server: NODE_ENV production with APP_ENV staging", () => {
    expect(() => assertStagingSeedAllowed({ NODE_ENV: "production", APP_ENV: "staging" })).not.toThrow();
    for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "production", APP_ENV: "production" }, { NODE_ENV: "development", APP_ENV: "staging" }, { NODE_ENV: "test" }, {}]) {
      expect(() => assertStagingSeedAllowed(env), JSON.stringify(env)).toThrow(/only on a staging server/);
    }
  });

  it("takes its passwords from the environment, refuses weak or shared ones, and never echoes them", () => {
    const base = { STAGING_SEED_EMAIL: "QA@Example.test", STAGING_SEED_PASSWORD: "p".repeat(16), STAGING_SEED_ADMIN_PASSWORD: "a".repeat(16) };
    expect(readStagingSeedSecrets(base)).toEqual({ password: "p".repeat(16), adminPassword: "a".repeat(16), totpSecret: null, mailbox: { local: "qa", domain: "example.test" } });
    expect(readStagingSeedSecrets({ ...base, STAGING_SEED_TOTP_SECRET: "jbsw y3dp ehpk 3pxp" }).totpSecret).toBe("JBSWY3DPEHPK3PXP");

    const refusals: [Record<string, string>, RegExp][] = [
      [{ ...base, STAGING_SEED_PASSWORD: "short-secret-xx" }, /STAGING_SEED_PASSWORD/],
      [{ ...base, STAGING_SEED_ADMIN_PASSWORD: "" }, /STAGING_SEED_ADMIN_PASSWORD/],
      [{ ...base, STAGING_SEED_ADMIN_PASSWORD: "p".repeat(16) }, /must differ/],
      [{ ...base, STAGING_SEED_TOTP_SECRET: "not-base32!" }, /STAGING_SEED_TOTP_SECRET/],
      [{ ...base, STAGING_SEED_EMAIL: "qa+x@example.test" }, /STAGING_SEED_EMAIL/],
      [{ ...base, STAGING_SEED_EMAIL: "" }, /STAGING_SEED_EMAIL/],
    ];
    for (const [env, message] of refusals) {
      let error: unknown;
      try {
        readStagingSeedSecrets(env);
      } catch (err) {
        error = err;
      }
      expect(error, JSON.stringify(Object.keys(env))).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(message);
      for (const value of [env.STAGING_SEED_PASSWORD, env.STAGING_SEED_ADMIN_PASSWORD]) if (value) expect((error as Error).message).not.toContain(value);
    }
  });
});

describe("the staging demo set", () => {
  it("creates admins (never a super admin), KYC-approved investors, an agent, published packages and the agreement through maker-checker", async () => {
    await createSpv();
    const lines = await seedStaging({ secrets, validate: validated });
    expect(lines.every((l) => l.outcome === "created" || l.outcome === "published")).toBe(true);

    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(0);
    for (const entry of STAGING_ADMINS) {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, entry.tag) }, include: { userRoles: true } });
      expect(user.userRoles.map((r) => r.roleKey)).toEqual([entry.role]);
      expect(await verifyPassword(user.password as string, secrets.adminPassword)).toBe(true);
      expect(user.twoFactorEnabled).toBe(false);
    }

    const agent = await prisma.agentProfile.findFirstOrThrow({ include: { user: true } });
    expect(agent.user.email).toBe("qa+agent@staging.example.test");
    expect(await verifyPassword(agent.user.password as string, secrets.password)).toBe(true);
    expect(agent.user.passwordPending).toBe(false);

    for (const spec of STAGING_INVESTORS) {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, spec.tag) }, include: { investorProfile: { include: { kycProfile: true, investingAccounts: true } } } });
      const investor = user.investorProfile!;
      expect(investor.kycStatus).toBe("approved");
      expect(investor.kycProfile?.status).toBe("approved");
      expect(investor.investingAccounts).toHaveLength(1);
      expect(investor.investingAccounts[0].validationStatus).toBe("validated");
      expect(investor.referredByAgentId).toBe(spec.referred ? agent.id : null);
      expect(await verifyPassword(user.password as string, secrets.password)).toBe(true);
    }
    expect(await prisma.investment.count()).toBe(0);

    const packages = await prisma.package.findMany({ where: { name: { in: STAGING_PACKAGES.map((p) => p.name) } } });
    expect(packages.map((p) => p.status)).toEqual(STAGING_PACKAGES.map(() => "published"));

    const template = await prisma.esignTemplate.findFirstOrThrow({ where: { name: PRIMARY_AGREEMENT_TEMPLATE_NAME } });
    expect(template.status).toBe("active");
    const request = await prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "esign_template", entityId: template.id }, include: { decisions: true } });
    expect(request).toMatchObject({ status: "approved", directBySuperAdmin: false });
    const maker = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, "admin-maker") } });
    const checker = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, "admin-checker") } });
    expect(request.maker).toBe(maker.id);
    expect(request.decisions.map((d) => d.decidedBy)).toEqual([checker.id]);
  });

  it("is idempotent: a second run finds everything and changes nothing", async () => {
    await createSpv();
    await seedStaging({ secrets, validate: validated });
    const count = async () => ({
      users: await prisma.user.count(),
      packages: await prisma.package.count(),
      templates: await prisma.esignTemplate.count(),
      approvals: await prisma.approvalRequest.count(),
      categories: await prisma.category.count(),
    });
    const before = await count();

    const again = await seedStaging({ secrets: { ...secrets, password: "a-different-password-now", adminPassword: "another-different-one-now" }, validate: validated });
    expect(again.map((l) => l.outcome)).toEqual(again.map(() => "already_exists"));
    expect(await count()).toEqual(before);
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, "admin-maker") } });
    expect(await verifyPassword(admin.password as string, secrets.adminPassword)).toBe(true);
  });

  it("enrols the admins' authenticator only when a shared secret is given", async () => {
    await createSpv();
    await seedStaging({ secrets: { ...secrets, totpSecret: "JBSWY3DPEHPK3PXP" }, validate: validated });
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: seedAddress(secrets.mailbox, "finance-admin") } });
    expect(admin.twoFactorEnabled).toBe(true);
    expect(admin.twoFactorSecret).toBe("JBSWY3DPEHPK3PXP");
  });
});
