/**
 * What is left of the field-encryption backfill. The sensitive columns hold only ciphertext now (the plaintext columns are dropped,
 * see security/fieldEncryption.ts); this rewrites the old refund approval payloads. The CLI (scripts/encrypt-fields.ts) adds the
 * local-database guard; this library takes a connected pg client so a test can run it on the test database.
 */
import type { Client } from "pg";
import { currentRefundPayload } from "../../src/refunds/destination";

export interface BackfillOptions {
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface PayloadScrubReport {
  found: number;
  rewritten: number;
  failed: number;
}

/**
 * Refund approvals raised before the account number was kept out of the request still hold the whole destination in
 * approval_requests.payload. Rewrites each (pending and decided alike) to the current shape - refund id, money, the account's last
 * four characters and a keyed fingerprint - and records one `approval_payload_redacted` audit entry per request, carrying the
 * request id and nothing else. Safe to do: a refund approval's staleness check and its execution read the refund row, never this
 * payload, and approval_requests has no trigger guarding it. Idempotent: a rewritten payload has no destination left to find.
 */
export async function scrubRefundApprovalPayloads(db: Client, options: BackfillOptions = {}): Promise<PayloadScrubReport> {
  const log = options.log ?? (() => {});
  const rows = await db.query(`SELECT id::text AS id, payload FROM approval_requests WHERE entity_type = 'refund' AND action = 'send' AND payload ? 'destination' ORDER BY id`);
  const report: PayloadScrubReport = { found: rows.rowCount ?? 0, rewritten: 0, failed: 0 };
  if (options.dryRun) return report;
  for (const row of rows.rows) {
    try {
      const next = currentRefundPayload(row.payload);
      await db.query("BEGIN");
      const updated = await db.query(`UPDATE approval_requests SET payload = $2::jsonb WHERE id = $1::uuid AND payload ? 'destination'`, [row.id, JSON.stringify(next)]);
      if (updated.rowCount === 1) {
        // The app's clock, as ISO text: a plain pg client would send a bound Date as the process's local wall-clock time.
        await db.query(
          `INSERT INTO audit_logs (id, actor, action, entity, entity_id, details, ip, created_at) VALUES (gen_random_uuid(), NULL, 'approval_payload_redacted', 'approval_request', $1::uuid, NULL, NULL, $2::timestamp)`,
          [row.id, new Date().toISOString()],
        );
        report.rewritten += 1;
      }
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK");
      report.failed += 1;
      log(`  approval request ${row.id}: ${err instanceof Error ? err.message : "failed"} - left as it was`);
    }
  }
  return report;
}
