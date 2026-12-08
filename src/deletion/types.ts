import type { Prisma } from "../generated/prisma/client";

export type Tx = Prisma.TransactionClient;

/** The eight kinds of record an admin may delete permanently (CLAUDE.md, permanent delete). */
export type DeletionKind = "package" | "spv" | "category" | "investment" | "investor" | "agent" | "admin" | "esign_template";

/** One reason a record cannot be deleted: a stable code and a sentence for the person deciding. */
export interface DeletionBlocker {
  code: string;
  message: string;
}

/** Stored files that go once the delete has committed: exact keys, and folders swept whole (uploads never registered included). */
export interface DeletionFiles {
  keys: string[];
  prefixes: string[];
}

/**
 * What deleting one record means, worked out from the database: what it is (a name or reference, never an email), why it cannot go (empty =
 * it can), how many related rows go with it, and its stored files. The preview and the delete both read it, the delete inside its transaction.
 */
export interface DeletionInspection {
  subject: Record<string, string | null>;
  blockers: DeletionBlocker[];
  willDelete: Record<string, number>;
  files: DeletionFiles;
}

export interface DeletionKindDefinition {
  /** Takes the row locks the delete needs, in the order the rest of the app takes them; 404s when the record does not exist. */
  lock(tx: Tx, id: string): Promise<void>;
  /** 404s when the record does not exist. Reads only. */
  inspect(db: Tx, id: string): Promise<DeletionInspection>;
  /** Deletes the record and the rows that go with it; called only with an inspection that had no blockers. */
  remove(tx: Tx, id: string, inspection: DeletionInspection): Promise<void>;
  /** After commit, never on rollback: ends sessions, clears per-account keys. Never throws. */
  afterCommit?(id: string, inspection: DeletionInspection): Promise<void>;
}

/** Adds a blocker when `count` is above zero. */
export function blockIf(blockers: DeletionBlocker[], count: number, code: string, message: string): void {
  if (count > 0) blockers.push({ code, message });
}

/** Keeps only the counts above zero, so an inspection lists what really goes. */
export function nonZero(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}
