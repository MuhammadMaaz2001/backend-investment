/**
 * Whether this server's FIELD_ENCRYPTION_KEYS and BLIND_INDEX_KEY are the ones its data was written with: the check run on staging after
 * the development database is restored there (deploy/COPY-DEV-TO-STAGING.md). The CLI is scripts/staging-verify-decrypt.ts.
 *
 * Read-only: one READ ONLY transaction, nothing written. Reports counts only, never a value, a key or an error's text:
 *  - every encrypted column (security/fieldEncryption.ts ENCRYPTED_FIELDS): up to `sample` random non-null ciphertexts, each decrypted;
 *  - the blind-index key, from two keyed fingerprints that must match again: a refund approval's `destinationFingerprint` against its
 *    refund's frozen destination, and a payout line's approved destination hash against its investing account while that account's
 *    details have not changed since (a keyed `bi1.` hash only).
 */
import { prisma } from "../../src/lib/prisma";
import { encryptedColumns, readField } from "../../src/security/fieldEncryption";
import { decryptJson } from "../../src/security/crypto";
import { refundDestinationFingerprint } from "../../src/refunds/destination";
import { destinationMatches, type DestinationFingerprint } from "../../src/payments/destinationCheck";

export interface CheckCount {
  label: string;
  ok: number;
  fail: number;
}

export interface DecryptReport {
  columns: CheckCount[];
  blindIndex: CheckCount[];
  ok: number;
  fail: number;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export async function verifyDecryption(options: { sample?: number } = {}): Promise<DecryptReport> {
  const sample = options.sample ?? 25;
  if (!Number.isInteger(sample) || sample < 1 || sample > 10_000) throw new Error("The sample size must be a whole number from 1 to 10000.");

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");

      const columns: CheckCount[] = [];
      for (const c of encryptedColumns()) {
        // Names come from the generated data model, never from input; checked anyway before they go into the statement.
        if (!IDENTIFIER.test(c.table) || !IDENTIFIER.test(c.column)) throw new Error(`${c.model}.${c.field} has an unexpected table or column name.`);
        const rows = await tx.$queryRawUnsafe<{ v: string }[]>(`SELECT "${c.column}" AS v FROM "${c.table}" WHERE "${c.column}" IS NOT NULL ORDER BY random() LIMIT $1`, sample);
        const count: CheckCount = { label: `${c.table}.${c.column}`, ok: 0, fail: 0 };
        for (const { v } of rows) {
          try {
            readField(c.model, c.field, c.spec, v);
            count.ok += 1;
          } catch {
            count.fail += 1;
          }
        }
        columns.push(count);
      }

      const refunds: CheckCount = { label: "refund approval destination fingerprints", ok: 0, fail: 0 };
      const refundRows = await tx.$queryRawUnsafe<{ v: string; fp: string }[]>(
        `SELECT r.destination_enc AS v, ar.payload->>'destinationFingerprint' AS fp
           FROM refunds r JOIN approval_requests ar ON ar.id = r.approval_request_id
          WHERE ar.payload ? 'destinationFingerprint' ORDER BY random() LIMIT $1`,
        sample,
      );
      for (const { v, fp } of refundRows) {
        let destination: unknown;
        try {
          destination = decryptJson(v, "Refund.destination");
        } catch {
          continue; // already counted as a failure of its column; says nothing about the blind-index key
        }
        if (refundDestinationFingerprint(destination) === fp) refunds.ok += 1;
        else refunds.fail += 1;
      }

      const payouts: CheckCount = { label: "payout line destination hashes (account unchanged since)", ok: 0, fail: 0 };
      const lines = await tx.$queryRawUnsafe<{ d: DestinationFingerprint }[]>(
        `SELECT approved_destination AS d FROM payouts WHERE approved_destination->>'hash' LIKE 'bi1.%' ORDER BY random() LIMIT $1`,
        sample,
      );
      for (const { d } of lines) {
        let account;
        try {
          account = await tx.investingAccount.findUnique({ where: { id: d.accountId } });
        } catch {
          continue; // its bank details did not decrypt: counted under its column
        }
        if (!account || (account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null) !== d.detailsChangedAt) continue;
        if (destinationMatches(d.hash, account)) payouts.ok += 1;
        else payouts.fail += 1;
      }

      const all = [...columns, refunds, payouts];
      return {
        columns,
        blindIndex: [refunds, payouts],
        ok: all.reduce((n, c) => n + c.ok, 0),
        fail: all.reduce((n, c) => n + c.fail, 0),
      };
    },
    { timeout: 120_000 },
  );
}

/** The lines the CLI prints: labels and counts only. */
export function formatDecryptReport(report: DecryptReport): string[] {
  const line = (c: CheckCount) => `  ${c.label}: OK ${c.ok}, FAIL ${c.fail}${c.ok + c.fail === 0 ? " (nothing to check)" : ""}`;
  const blindChecked = report.blindIndex.reduce((n, c) => n + c.ok + c.fail, 0);
  return [
    "Encrypted columns (FIELD_ENCRYPTION_KEYS):",
    ...report.columns.map(line),
    "Keyed fingerprints (BLIND_INDEX_KEY):",
    ...report.blindIndex.map(line),
    ...(blindChecked === 0 ? ["  No fingerprint to compare: BLIND_INDEX_KEY is not confirmed by this run."] : []),
    `Total: OK ${report.ok}, FAIL ${report.fail}`,
  ];
}
