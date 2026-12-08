import { randomUUID } from "node:crypto";
import { authenticator } from "otplib";
import { prisma } from "../../src/lib/prisma";
import { hashPassword as hashPasswordWithArgon2 } from "../../src/lib/password";
import type { UserStatus } from "../../src/config/constants";
import { rememberTotpSecret } from "../helpers/totp";

export const DEFAULT_TEST_PASSWORD = "TestPass@1234";

// The real argon2id hash (same function and settings the app uses, so login and password-change
// tests verify against it for real) — but computed once per password per test file instead of once per
// user: ~60 ms each, and a suite creates ~2,500 users. Every user sharing a password therefore shares one
// salted hash, which no test depends on being different.
const hashes = new Map<string, Promise<string>>();
function hashPassword(plain: string): Promise<string> {
  let hash = hashes.get(plain);
  if (!hash) {
    hash = hashPasswordWithArgon2(plain);
    hashes.set(plain, hash);
  }
  return hash;
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID()}@test.example.local`;
}

/**
 * Gives a user a role. There is exactly one super admin, and the database enforces it with a partial unique index on
 * user_roles(role_key) WHERE role_key = 'super_admin'; this mirrors that rule so a test that builds a second one fails
 * here, with a message that says what to do, rather than only once that index exists in the test database.
 */
async function grantRole(userId: string, roleKey: string) {
  if (roleKey === "super_admin") {
    const other = await prisma.userRole.findFirst({ where: { roleKey, userId: { not: userId } }, select: { userId: true } });
    if (other) {
      throw new Error("A second super_admin was created in one test. The database allows only one super_admin role row, so build the other actor as an `admin` (or `finance_admin`).");
    }
  }
  await prisma.userRole.create({ data: { userId, roleKey } });
}

interface CreateUserOptions {
  email?: string;
  password?: string;
  status?: UserStatus;
  emailVerified?: boolean;
  fullName?: string;
  phone?: string;
  roles?: string[];
}

// A plain investor: user + investor_profile + a role (default "investor"), mirroring what
// auth/service.ts's register() writes. emailVerified/status default to already-active so most
// tests don't need to drive the OTP flow just to get a usable account.
export async function createUser(options: CreateUserOptions = {}) {
  const now = new Date();
  const email = options.email ?? uniqueEmail("investor");
  const passwordHash = await hashPassword(options.password ?? DEFAULT_TEST_PASSWORD);

  const user = await prisma.user.create({
    data: {
      email,
      password: passwordHash,
      status: options.status ?? "active",
      emailVerified: options.emailVerified ?? true,
      createdAt: now,
      updatedAt: now,
    },
  });

  const investorProfile = await prisma.investorProfile.create({
    data: {
      userId: user.id,
      fullName: options.fullName ?? "Test Investor",
      phone: options.phone ?? "+10000000000",
      country: "US",
      nationality: "US",
      createdAt: now,
      updatedAt: now,
    },
  });

  for (const roleKey of options.roles ?? ["investor"]) {
    await grantRole(user.id, roleKey);
  }

  return { user, investorProfile };
}

interface CreateAdminOptions {
  roles?: string[];
  email?: string;
}

// An admin with MFA "already satisfied" — twoFactorEnabled + a real TOTP secret are set (so
// the account is exactly what login() would treat as MFA-gated), but tests authenticate via
// tests/helpers/auth.ts's authHeaderFor rather than re-driving the MFA HTTP challenge every
// time, since authGuard/roleGuard only ever consume the token's claims.
export async function createAdmin(options: CreateAdminOptions = {}) {
  const now = new Date();
  const secret = authenticator.generateSecret();

  const user = await prisma.user.create({
    data: {
      email: options.email ?? uniqueEmail("admin"),
      password: await hashPassword(DEFAULT_TEST_PASSWORD),
      status: "active",
      emailVerified: true,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      createdAt: now,
      updatedAt: now,
    },
  });

  for (const roleKey of options.roles ?? ["admin"]) {
    await grantRole(user.id, roleKey);
  }
  rememberTotpSecret(user.id, secret);

  return { user, totpSecret: secret };
}

// An admin who has never enrolled in MFA — no twoFactorSecret at all, twoFactorEnabled false —
// exactly the state a freshly-created admin account is in before ever calling
// POST /auth/mfa/enroll/start. login() won't gate this account on MFA (requiresMfa checks
// twoFactorEnabled), matching the real flow: a not-yet-enrolled admin logs in with just a
// password and uses that access token to enroll.
export async function createUnenrolledAdmin(options: CreateAdminOptions = {}) {
  const now = new Date();

  const user = await prisma.user.create({
    data: {
      email: options.email ?? uniqueEmail("admin"),
      password: await hashPassword(DEFAULT_TEST_PASSWORD),
      status: "active",
      emailVerified: true,
      twoFactorEnabled: false,
      twoFactorSecret: null,
      createdAt: now,
      updatedAt: now,
    },
  });

  for (const roleKey of options.roles ?? ["admin"]) {
    await grantRole(user.id, roleKey);
  }

  return { user };
}

// An investor whose KYC case is already approved end-to-end (kyc_profiles.status=approved,
// investor_profiles.kyc_status=approved) — written directly rather than driven through the
// real B1-C4 wizard/admin flow, since this is a fixture for tests that need an *already*
// approved investor, not a test of the approval flow itself (that flow has its own coverage
// in tests/kyc/*).
export async function createApprovedInvestor(options: CreateUserOptions = {}) {
  const { user, investorProfile } = await createUser(options);
  const now = new Date();

  const kycProfile = await prisma.kycProfile.create({
    data: {
      investorId: investorProfile.id,
      kycType: "individual",
      status: "approved",
      currentStep: "review",
      fullLegalName: investorProfile.fullName,
      dateOfBirth: new Date("1990-01-01"),
      nationality: "US",
      countryOfResidence: "US",
      countryOfCitizenship: "US",
      expectedInvestmentAmount: "50000",
      declarationAccepted: true,
      declarationAcceptedAt: now,
      submittedAt: now,
      approvedAt: now,
      updatedAt: now,
    },
  });

  await prisma.investorProfile.update({
    where: { id: investorProfile.id },
    data: { kycStatus: "approved", updatedAt: now },
  });

  return { user, investorProfile, kycProfile };
}

// Business-branch counterpart to createApprovedInvestor — a company_kyc row with the fields
// e-sign's data-binding registry actually reads (companyName/jurisdiction/regNumber/taxId),
// approved end to end. Written directly for the same reason as the individual variant (a
// fixture for tests that need an already-approved business investor, not a test of the
// approval flow itself).
export async function createApprovedBusinessInvestor(options: CreateUserOptions = {}) {
  const { user, investorProfile } = await createUser(options);
  const now = new Date();

  const kycProfile = await prisma.kycProfile.create({
    data: {
      investorId: investorProfile.id,
      kycType: "business",
      status: "approved",
      currentStep: "review",
      declarationAccepted: true,
      declarationAcceptedAt: now,
      submittedAt: now,
      approvedAt: now,
      updatedAt: now,
      taxId: "COMPANY-TAX-1",
    },
  });

  await prisma.companyKyc.create({
    data: {
      kycProfileId: kycProfile.id,
      companyName: "Acme Holdings Ltd",
      jurisdiction: "AE",
      regNumber: "REG-998877",
      registeredAddress: "1 Business Bay, Dubai",
      taxId: "COMPANY-TAX-1",
    },
  });

  await prisma.investorProfile.update({
    where: { id: investorProfile.id },
    data: { kycStatus: "approved", updatedAt: now },
  });

  return { user, investorProfile, kycProfile };
}
