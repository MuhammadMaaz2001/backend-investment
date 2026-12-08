import type { Tx } from "./types";

/**
 * The KYC history tables (reviews, screening changes, risk overrides, re-screen flags) and the bank-details history are append-only: their
 * triggers refuse every UPDATE and DELETE. Deleting a test investor is the one exception, and the triggers themselves decide it (migration
 * 20261022101700_permanent_delete): a DELETE goes through only for the KYC case / investor this transaction named here, and only while that
 * case has no decision and the investor has no ledger account. `set_config(..., true)` lasts until this transaction ends, commit or rollback;
 * nothing is switched off, no table lock is taken, and every other row stays refused.
 */
export async function allowKycHistoryDelete(tx: Tx, kycProfileId: string): Promise<void> {
  await tx.$queryRaw`SELECT set_config('bricketx.deleting_kyc_case', ${kycProfileId}, true)::text AS value`;
}

export async function allowBankHistoryDelete(tx: Tx, investorId: string): Promise<void> {
  await tx.$queryRaw`SELECT set_config('bricketx.deleting_investor', ${investorId}, true)::text AS value`;
}
