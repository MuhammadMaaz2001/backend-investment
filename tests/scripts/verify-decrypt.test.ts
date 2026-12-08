import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { env } from "../../src/config/env";
import { encryptString, setKeyMaterialForTesting } from "../../src/security/crypto";
import { encryptedColumns, ENCRYPTED_FIELDS } from "../../src/security/fieldEncryption";
import { formatDecryptReport, verifyDecryption } from "../../scripts/lib/verifyDecrypt";
import { createAdminWith, createFundedInvestment, investmentRefundBody, INVESTOR_BANK, raiseRefund } from "../factories/refunds";
import { AFTER_Q1, buildAsOf, dueQuarterScenario } from "../factories/payouts";
import { createAdmin } from "../factories/users";

// `npm run staging:verify-decrypt` (scripts/lib/verifyDecrypt.ts): after the development database is restored on staging, do this
// server's FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY open it? Read-only, counts only.

afterEach(() => setKeyMaterialForTesting());

const otherKey = () => randomBytes(32).toString("base64");

async function scenario() {
  const funded = await createFundedInvestment();
  const maker = await createAdminWith(["admin"]);
  const raised = await raiseRefund(maker, investmentRefundBody(funded.investment.id));
  expect(raised.status).toBe(201);
  const due = await dueQuarterScenario();
  const built = await buildAsOf(AFTER_Q1, due.maker.user.id);
  expect(built.batchId).toBeTruthy();
  return funded;
}

describe("the decryption check", () => {
  it("names every encrypted field by its real *_enc column", () => {
    const cols = encryptedColumns();
    expect(cols).toHaveLength(Object.values(ENCRYPTED_FIELDS).reduce((n, f) => n + Object.keys(f).length, 0));
    for (const c of cols) expect(c.column).toMatch(/_enc$/);
    expect(cols.map((c) => `${c.table}.${c.column}`)).toContain("investing_accounts.bank_details_enc");
    // A new authenticator waiting to be confirmed (auth/mfaMove.ts) is checked like the live one.
    expect(cols.map((c) => `${c.table}.${c.column}`)).toEqual(expect.arrayContaining(["users.two_factor_secret_enc", "users.two_factor_pending_secret_enc"]));
  });

  it("opens a waiting new authenticator's secret, and counts one written under another key as a failure", async () => {
    const { user } = await createAdmin();
    await prisma.user.update({ where: { id: user.id }, data: { twoFactorPendingSecret: "JBSWY3DPEHPK3PXP", twoFactorPendingExpiresAt: new Date(Date.now() + 60_000) } });
    const column = (r: Awaited<ReturnType<typeof verifyDecryption>>) => r.columns.find((c) => c.label === "users.two_factor_pending_secret_enc")!;
    expect(column(await verifyDecryption())).toEqual({ label: "users.two_factor_pending_secret_enc", ok: 1, fail: 0 });
    // The value of another column, moved here: its column name is the AAD, so it must not open.
    await prisma.$executeRaw`UPDATE users SET two_factor_pending_secret_enc = two_factor_secret_enc WHERE id = ${user.id}::uuid`;
    expect(column(await verifyDecryption())).toEqual({ label: "users.two_factor_pending_secret_enc", ok: 0, fail: 1 });
  });

  it("with the right keys: every value opens and both kinds of keyed fingerprint match", async () => {
    await scenario();
    const report = await verifyDecryption({ sample: 50 });
    expect(report.fail).toBe(0);
    expect(report.columns.find((c) => c.label === "investing_accounts.bank_details_enc")!.ok).toBeGreaterThan(0);
    expect(report.columns.find((c) => c.label === "refunds.destination_enc")!.ok).toBe(1);
    expect(report.blindIndex.map((c) => [c.ok, c.fail])).toEqual([
      [1, 0],
      [1, 0],
    ]);
  });

  it("with another encryption key every value fails; with another blind-index key only the fingerprints do", async () => {
    await scenario();

    setKeyMaterialForTesting({ encryptionKeys: `zz:${otherKey()}`, blindIndexKey: env.BLIND_INDEX_KEY });
    const wrongEnc = await verifyDecryption({ sample: 50 });
    expect(wrongEnc.ok).toBe(0);
    expect(wrongEnc.fail).toBeGreaterThan(0);

    setKeyMaterialForTesting({ encryptionKeys: env.FIELD_ENCRYPTION_KEYS, blindIndexKey: otherKey() });
    const wrongBlind = await verifyDecryption({ sample: 50 });
    expect(wrongBlind.columns.every((c) => c.fail === 0)).toBe(true);
    expect(wrongBlind.blindIndex.map((c) => c.fail)).toEqual([1, 1]);
  });

  it("counts one value under a foreign key as one failure among the rest", async () => {
    const funded = await scenario();
    setKeyMaterialForTesting({ encryptionKeys: `zz:${otherKey()}`, blindIndexKey: env.BLIND_INDEX_KEY });
    const foreign = encryptString("ZZ-123456", "InvestorProfile.taxId");
    setKeyMaterialForTesting();
    await prisma.$executeRaw`UPDATE investor_profiles SET tax_id_enc = ${foreign} WHERE id = ${funded.investorProfile.id}::uuid`;

    const report = await verifyDecryption({ sample: 50 });
    expect(report.columns.find((c) => c.label === "investor_profiles.tax_id_enc")).toMatchObject({ fail: 1 });
    expect(report.fail).toBe(1);
  });

  it("writes nothing, and its report holds labels and counts, never a value", async () => {
    await scenario();
    const before = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM audit_logs`;
    const text = formatDecryptReport(await verifyDecryption()).join("\n");
    const after = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM audit_logs`;
    expect(after[0].n).toBe(before[0].n);
    for (const secret of [INVESTOR_BANK.iban, "bx1.", "bi1."]) expect(text).not.toContain(secret);
    expect(text).toMatch(/Total: OK \d+, FAIL 0/);
    for (const line of text.split("\n")) expect(line).toMatch(/^(Encrypted columns|Keyed fingerprints|Total:|  [a-z_ .()]+: OK \d+, FAIL \d+( \(nothing to check\))?$|  No fingerprint)/);
  });

  it("refuses a nonsense sample size", async () => {
    await expect(verifyDecryption({ sample: 0 })).rejects.toThrow(/sample size/);
  });
});
