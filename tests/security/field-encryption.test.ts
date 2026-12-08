import { randomUUID, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import { prisma } from "../../src/lib/prisma";
import { destinationFingerprint, destinationMatches } from "../../src/payments/destinationCheck";
import { shapeFromAccount } from "../../src/investors/bank/account";
import { decryptJson, isCiphertext } from "../../src/security/crypto";
import { ENCRYPTED_FIELDS } from "../../src/security/fieldEncryption";
import { createValidatedAccount, GB_BANK_DETAILS } from "../factories/bank";
import { ensureKycProfile } from "../factories/kyc";
import { createUser } from "../factories/users";

// H6 - sensitive columns hold only ciphertext at rest, the app still sees plaintext, and no plaintext column exists any more.

const SECRET = "JBSWY3DPEHPK3PXP";
const ID_NUMBER = "P1234567-ZZ";

async function raw<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
  return (await prisma.$queryRawUnsafe(sql, ...params)) as T[];
}

describe("written through the app", () => {
  it("a string field is ciphertext in the *_enc column and reads give plaintext back", async () => {
    const { user, investorProfile } = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: SECRET } });
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { identityDocumentNumber: ID_NUMBER, taxId: "TX-99" } });

    const [u] = await raw<{ enc: string }>(`SELECT two_factor_secret_enc AS enc FROM users WHERE id = $1::uuid`, user.id);
    expect(isCiphertext(u.enc)).toBe(true);
    expect(u.enc).not.toContain(SECRET);
    const [p] = await raw<{ id: string | null; tax: string | null }>(
      `SELECT identity_document_number_enc AS id, tax_id_enc AS tax FROM investor_profiles WHERE id = $1::uuid`,
      investorProfile.id,
    );
    expect(isCiphertext(p.id)).toBe(true);
    expect(isCiphertext(p.tax)).toBe(true);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret).toBe(SECRET);
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
    expect(profile.identityDocumentNumber).toBe(ID_NUMBER);
    expect(profile.taxId).toBe("TX-99");
    // Selected on its own, and through a nested include, it still decrypts, and no stored column name leaks into the result.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { twoFactorSecret: true } })).twoFactorSecret).toBe(SECRET);
    const viaUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: { investorProfile: true } });
    expect(viaUser.investorProfile!.identityDocumentNumber).toBe(ID_NUMBER);
    expect(JSON.stringify(viaUser)).not.toContain("_enc");
  });

  it("null stays null, and an update to null clears the ciphertext", async () => {
    const { user } = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: SECRET } });
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorSecret: null } });
    const [u] = await raw<{ enc: string | null }>(`SELECT two_factor_secret_enc AS enc FROM users WHERE id = $1::uuid`, user.id);
    expect(u.enc).toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret).toBeNull();
  });

  it("a JSON field is stored as an encrypted JSON string and read back as the object", async () => {
    const { investorProfile } = await createUser();
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    const [row] = await raw<{ type: string; text: string }>(
      `SELECT jsonb_typeof(bank_details_enc) AS type, bank_details_enc #>> '{}' AS text FROM investing_accounts WHERE id = $1::uuid`,
      account.id,
    );
    expect(row.type).toBe("string");
    expect(row.text.startsWith("bx1.")).toBe(true);
    expect(row.text).not.toContain("GB29NWBK");
    const read = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(read.bankDetails).toEqual(GB_BANK_DETAILS);
    expect(decryptJson(row.text, "InvestingAccount.bankDetails")).toEqual(GB_BANK_DETAILS);
  });

  it("covers upsert, updateMany, createManyAndReturn and nested relation writes", async () => {
    const { investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id);
    const company = await prisma.companyKyc.upsert({
      where: { kycProfileId: kyc.id },
      create: { kycProfileId: kyc.id, taxId: "CO-1", bankDetails: { iban: "AE070331234567890123456" } },
      update: {},
    });
    await prisma.companyKyc.upsert({ where: { kycProfileId: kyc.id }, create: { kycProfileId: kyc.id }, update: { taxId: "CO-2" } });
    await prisma.companyKyc.updateMany({ where: { id: company.id }, data: { bankDetails: { iban: "AE07-NEW" } } });
    const [c] = await raw<{ tax: string; bank: string }>(
      `SELECT tax_id_enc AS tax, bank_details_enc #>> '{}' AS bank FROM company_kyc WHERE id = $1::uuid`,
      company.id,
    );
    expect(isCiphertext(c.tax) && isCiphertext(c.bank)).toBe(true);
    const read = await prisma.companyKyc.findUniqueOrThrow({ where: { id: company.id } });
    expect(read.taxId).toBe("CO-2");
    expect(read.bankDetails).toEqual({ iban: "AE07-NEW" });

    const created = await prisma.investingAccount.createManyAndReturn({
      data: [1, 2].map((n) => ({ investorId: investorProfile.id, type: "individual" as const, legalName: `N${n}`, bankDetails: { n } })),
    });
    expect(created.map((a) => a.bankDetails as { n: number }).sort((a, b) => a.n - b.n)).toEqual([{ n: 1 }, { n: 2 }]);

    // Nested: a user created together with its investor profile.
    const email = `nested-${randomUUID()}@test.example.local`;
    const now = new Date();
    const nested = await prisma.user.create({
      data: {
        email,
        password: "x",
        status: "active",
        createdAt: now,
        updatedAt: now,
        twoFactorSecret: SECRET,
        investorProfile: { create: { fullName: "N", phone: "1", country: "US", nationality: "US", taxId: "NEST-1", createdAt: now, updatedAt: now } },
      },
      include: { investorProfile: true },
    });
    const [n] = await raw<{ tax: string }>(`SELECT tax_id_enc AS tax FROM investor_profiles WHERE user_id = $1::uuid`, nested.id);
    expect(isCiphertext(n.tax)).toBe(true);
    expect(nested.investorProfile!.taxId).toBe("NEST-1");
  });
});

describe("guards", () => {
  it("refuses to filter on an encrypted field but allows a plain null test", async () => {
    await expect(prisma.investorProfile.findFirst({ where: { taxId: "x" } })).rejects.toThrow(/encrypted at rest/);
    await expect(prisma.user.findMany({ where: { OR: [{ twoFactorSecret: { contains: "a" } }] } })).rejects.toThrow(/encrypted at rest/);
    await expect(prisma.investorProfile.findFirst({ where: { user: { is: { twoFactorSecret: "a" } } } })).rejects.toThrow(/encrypted at rest/);
    await expect(prisma.paymentTransaction.findFirst({ where: { destination: { equals: Prisma.DbNull } } })).resolves.toBeNull();
    await expect(prisma.investorProfile.findFirst({ where: { taxId: null } })).resolves.toBeDefined();
  });

  it("a required encrypted column cannot be set to null", async () => {
    const { investorProfile } = await createUser();
    const account = await createValidatedAccount(investorProfile.id, "A B");
    await expect(prisma.investingAccount.update({ where: { id: account.id }, data: { bankDetails: Prisma.DbNull as never } })).rejects.toThrow(/cannot be null/);
  });

  it("the database refuses plaintext in an *_enc column", async () => {
    const { user, investorProfile } = await createUser();
    await expect(raw(`UPDATE users SET two_factor_secret_enc = 'plain' WHERE id = $1::uuid`, user.id)).rejects.toThrow();
    await expect(raw(`UPDATE investor_profiles SET tax_id_enc = 'plain' WHERE id = $1::uuid`, investorProfile.id)).rejects.toThrow();
    const account = await createValidatedAccount(investorProfile.id, "A B");
    await expect(raw(`UPDATE investing_accounts SET bank_details_enc = '{"iban":"x"}'::jsonb WHERE id = $1::uuid`, account.id)).rejects.toThrow();
    // Not even the old empty placeholder: a required column holds ciphertext or the row does not exist.
    await expect(raw(`UPDATE investing_accounts SET bank_details_enc = '{}'::jsonb WHERE id = $1::uuid`, account.id)).rejects.toThrow();
  });

  it("a ciphertext copied into another column cannot be read there", async () => {
    const { investorProfile } = await createUser();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { taxId: "TX-1" } });
    await raw(`UPDATE investor_profiles SET identity_document_number_enc = tax_id_enc WHERE id = $1::uuid`, investorProfile.id);
    let failure: unknown = null;
    try {
      const row = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } });
      void row.identityDocumentNumber;
    } catch (err) {
      failure = err;
    }
    expect(String((failure as Error)?.message)).toMatch(/could not be opened/);
  });

  it("every encrypted field maps to a *_enc column, and no plaintext column is left in the database", async () => {
    const dm = (prisma as unknown as { _runtimeDataModel: { models: Record<string, { fields: { name: string; dbName?: string }[]; dbName?: string }> } })._runtimeDataModel;
    for (const [model, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      for (const field of Object.keys(fields)) {
        const mapped = dm.models[model].fields.find((f) => f.name === field)?.dbName;
        expect(mapped).toMatch(/_enc$/);
        expect(dm.models[model].fields.some((f) => f.name === `${field}Plain`)).toBe(false);
        const table = dm.models[model].dbName!;
        const plain = mapped!.replace(/_enc$/, "");
        const left = await raw(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, table, plain);
        expect(left).toHaveLength(0);
      }
    }
  });
});

describe("payout destination fingerprint", () => {
  it("is a keyed hash that does not reveal the account, and an older bare SHA-256 still matches", async () => {
    const { investorProfile } = await createUser();
    const account = await createValidatedAccount(investorProfile.id, "Amara Okafor");
    const read = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    const fp = destinationFingerprint(read);
    expect(fp.hash.startsWith("bi1.")).toBe(true);
    expect(destinationMatches(fp.hash, read)).toBe(true);
    expect(destinationMatches(fp.hash.replace(/.$/, (last) => (last === "0" ? "1" : "0")), read)).toBe(false);
    expect(destinationMatches(null, read)).toBe(false);

    // Reproduce the pre-keyed hash exactly as the old code made it.
    const shape = shapeFromAccount(read);
    const b = shape.bankDetails;
    const material = JSON.stringify([read.id, shape.kind, shape.legalName, shape.firstName, shape.lastName, shape.address, b.bankName, b.country, b.iban, b.accountNumber, b.swiftBic, b.localClearingCode, b.additionalDetails]);
    expect(destinationMatches(createHash("sha256").update(material).digest("hex"), read)).toBe(true);

    await prisma.investingAccount.update({ where: { id: account.id }, data: { bankDetails: { ...GB_BANK_DETAILS, iban: "GB82WEST12345698765432" } } });
    const changed = await prisma.investingAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(destinationMatches(fp.hash, changed)).toBe(false);
  });
});
