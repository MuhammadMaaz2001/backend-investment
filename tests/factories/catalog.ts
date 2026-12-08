import { randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { Jurisdiction, PayoutFrequency } from "../../src/generated/prisma/client";
import * as packagesService from "../../src/packages/service";
import { packageBankDetailsSchema, type PackageBankDetailsInput } from "../../src/packages/schema";
import { fieldsFromInput, type ChangeActor } from "../../src/packages/bankDetails";

export async function createSpv(
  overrides: Partial<{ name: string; jurisdiction: Jurisdiction; active: boolean }> = {},
) {
  return prisma.spv.create({
    data: {
      name: overrides.name ?? "Test SPV",
      jurisdiction: overrides.jurisdiction ?? Jurisdiction.UK,
      active: overrides.active ?? true,
    },
  });
}

export async function createCategory(
  overrides: Partial<{ spvId: string; name: string; payoutCadence: PayoutFrequency; active: boolean }> = {},
) {
  const spvId = overrides.spvId ?? (await createSpv()).id;
  return prisma.category.create({
    data: {
      spvId,
      name: overrides.name ?? "Test Category",
      payoutCadence: overrides.payoutCadence ?? PayoutFrequency.yearly,
      active: overrides.active ?? true,
    },
  });
}

// A usable receiving account for a package, in the shape the package builder sends. Tests that need
// a recognisable one (to tell two packages apart) spread this and override the account number.
export const TEST_BANK_DETAILS: PackageBankDetailsInput = {
  bankName: "Test Bank",
  accountName: "Alpha Holdings Ltd",
  accountNumber: "TEST-ACCOUNT-0001",
  iban: "GB29NWBK60161331926819",
  swiftBic: "NWBKGB2L",
  bankAddress: "1 Test Street, London",
  city: "London",
  country: "GB",
  currency: "USD",
};

// Gives a package its bank account as plain test setup: the same normalisation a request gets, but
// written directly, so it leaves no audit entry and emails no admin. A test about SAVING bank details
// goes through the package calls with createBankDetailsActor() instead; every other test uses this,
// so setting up a package never adds a "bank details changed" email to a test that counts them.
export async function saveTestBankDetails(packageId: string, details: PackageBankDetailsInput = TEST_BANK_DETAILS) {
  const fields = fieldsFromInput(packageBankDetailsSchema.parse(details));
  await prisma.packageBankDetails.upsert({ where: { packageId }, create: { packageId, ...fields }, update: fields });
}

// Saving a package's bank details has to say who is doing it (the audit entry and the email name
// them). A plain user with no roles is enough for a fixture: it can't receive the admin email, so a
// fixture never adds notifications to a test that is counting them.
export async function createBankDetailsActor(): Promise<ChangeActor> {
  const now = new Date();
  const user = await prisma.user.create({
    data: {
      email: `fixture-actor-${randomUUID()}@test.example.local`,
      password: "not-a-real-hash",
      status: "active",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
  });
  return { id: user.id };
}

// The return terms a test package has unless it says otherwise: 14-17% a year for a fixed-tenure package, and
// the brochure's range per tenure for one whose tenure the investor chooses. Without terms a package cannot be
// published, committed to or signed.
export const TEST_ROI = { roiMin: "14", roiMax: "17" };
export const TEST_ROI_TIERS = [
  { tenureYears: 1, roiMin: "18", roiMax: "21" },
  { tenureYears: 2, roiMin: "19", roiMax: "22" },
  { tenureYears: 3, roiMin: "20", roiMax: "22" },
  { tenureYears: 4, roiMin: "21", roiMax: "24" },
  { tenureYears: 5, roiMin: "22", roiMax: "26" },
];

interface CreateDraftPackageOptions {
  name?: string;
  tenureYears?: number;
  isDynamic?: boolean;
  minInvestment?: string;
  // Pass null to leave the package with no return terms (the default is TEST_ROI / TEST_ROI_TIERS).
  roi?: { roiMin: string; roiMax: string } | null;
  roiTiers?: { tenureYears: number; roiMin: string; roiMax: string }[] | null;
  defaultInvestorSharePct?: string;
}

// Goes through the real createPackage service call rather than a raw prisma.package.create —
// keeps the factory honest about what "a package" actually requires (isDynamic/tenureYears
// invariant included) instead of duplicating that logic.
export async function createDraftPackage(options: CreateDraftPackageOptions = {}) {
  const isDynamic = options.isDynamic ?? false;
  const { package: pkg } = await packagesService.createPackage({
    name: options.name ?? "Test Package",
    isDynamic,
    tenureYears: isDynamic ? undefined : options.tenureYears ?? 3,
    minInvestment: options.minInvestment ?? "50000.00",
    ...(isDynamic
      ? options.roiTiers === null ? {} : { roiTiers: options.roiTiers ?? TEST_ROI_TIERS }
      : options.roi === null ? {} : (options.roi ?? TEST_ROI)),
    ...(options.defaultInvestorSharePct ? { defaultInvestorSharePct: options.defaultInvestorSharePct } : {}),
  });
  return pkg;
}

// A package that is genuinely publishable and published: allocations summing to exactly 1.0
// (assertPublishReady requires >=1 allocation), one richtext section (the "gallery or
// section" half of that same check), disclaimer text (the third completeness requirement
// — see CLAUDE.md's "disclaimer required to publish" entry) and a receiving bank account (the
// fourth). Built via the real B3 -> B5 -> B4 -> B6 -> B8 service calls (not direct Prisma writes) so this fixture itself
// proves the state is reachable through the real admin flow, not just assembled by hand.
//
// `allocations` (optional) overrides the default single 100%-weighted category — used by
// activation's rounding tests (Slice 3, 6.9), which need a package split across several
// categories with awkward weights (three equal thirds, five uneven weights) rather than one.
// `isDynamic`/`tenureYears` (optional) pass through to createDraftPackage — activation's date
// tests need both a fixed-tenure package and a dynamic (MAF-style) one published this way.
export async function createPublishedPackageWithAllocations(
  options: {
    categoryId?: string;
    allocations?: { categoryId: string; weight: string }[];
    isDynamic?: boolean;
    tenureYears?: number;
    name?: string;
    // The package's receiving account; a generic test one by default.
    bankDetails?: PackageBankDetailsInput;
    roi?: { roiMin: string; roiMax: string };
    roiTiers?: { tenureYears: number; roiMin: string; roiMax: string }[];
    defaultInvestorSharePct?: string;
  } = {},
) {
  const pkg = await createDraftPackage({ name: options.name, isDynamic: options.isDynamic, tenureYears: options.tenureYears, roi: options.roi, roiTiers: options.roiTiers, defaultInvestorSharePct: options.defaultInvestorSharePct });

  const allocations = options.allocations ?? [{ categoryId: options.categoryId ?? (await createCategory()).id, weight: "1.0000" }];
  await packagesService.setAllocations(pkg.id, { allocations });
  await packagesService.upsertContent(pkg.id, {
    sections: [{ blockType: "richtext", content: "<p>About this package</p>" }],
  });
  await packagesService.updatePackage(pkg.id, { disclaimerText: "Accept the risks described here." });
  await saveTestBankDetails(pkg.id, options.bankDetails);
  await packagesService.publishPackage(pkg.id, {});

  return packagesService.getPackage(pkg.id);
}
