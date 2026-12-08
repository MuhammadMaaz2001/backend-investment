import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type {
  LedgerAccountType,
  LedgerDirection,
  LedgerOwnerType,
  LedgerPosting,
  LedgerSourceType,
  LedgerTransaction,
} from "../generated/prisma/client";
import { BadRequestError, ConflictError, LedgerImbalanceError } from "../errors/AppError";
import { DEFAULT_LEDGER_CURRENCY, getOrCreateAccount, signedDelta } from "./accounts";

/**
 * The ledger engine. postTransaction() is the ONLY code anywhere that writes a row into
 * ledger_transactions or ledger_postings (and, transitively, the only code that creates a
 * ledger_accounts row — see accounts.ts's getOrCreateAccount, which nothing else calls). This
 * is enforced two ways, not just by convention:
 *   1. tests/ledger/single-writer-guard.test.ts scans every other .ts file under src/, scripts/
 *      and prisma/ for a direct `.ledgerPosting.` / `.ledgerTransaction.` / `.ledgerAccount.`
 *      write call and fails the suite if it finds one outside this module.
 *   2. A DEFERRED constraint trigger on ledger_postings (migration 20260925120000_add_ledger_
 *      core) independently re-checks, at COMMIT time, that every transaction_id's postings sum
 *      to zero (debit - credit) — a backstop that holds even if #1 were ever bypassed, deleted,
 *      or a future script/migration inserted directly.
 *
 * ## Atomicity
 * Takes a `Prisma.TransactionClient` (`tx`), never the bare `prisma` export — same convention
 * as notifications/service.ts's notify()/lib/auditLog.ts's auditLog(). The CALLER opens
 * `prisma.$transaction(async (tx) => { ...; return postTransaction(tx, input); })` and does
 * every business-row write (e.g. investments.status, payment_transactions) through that SAME
 * `tx` — that's what makes "the transaction row, its postings, and the business row that
 * references it either all commit or none do" hold: they all share one Postgres transaction,
 * so a later throw in the caller's own code rolls back everything postTransaction already did,
 * with nothing partial left behind.
 *
 * ## Balance check
 * Computed from the input alone, in memory, with Prisma.Decimal (decimal.js) arithmetic —
 * BEFORE any database call. An unbalanced set of postings throws LedgerImbalanceError having
 * issued zero queries, so there is nothing to roll back: the database is simply never touched.
 *
 * ## Idempotency
 * `idempotencyKey` is required on every call (this codebase's standing "idempotency keys on
 * every money-mutating request" rule — see CLAUDE.md). A retry with the same key never posts
 * twice: ledger_transactions.idempotency_key is unique, and the insert uses
 * `createManyAndReturn({ skipDuplicates: true })`, which Postgres executes as
 * `INSERT ... ON CONFLICT DO NOTHING` — unlike a plain insert, this never raises a unique-
 * violation error on conflict, so it's safe to call from inside an arbitrary caller-provided
 * `tx` without risking "transaction already aborted" on the common retry path. A retry whose
 * key exists returns the ORIGINAL transaction/postings with `idempotent: true`, having written
 * nothing new. As a light sanity check against key reuse for a genuinely different transaction
 * (a caller bug, not a real retry), the replay is compared against the stored transaction's
 * type/sourceType/sourceId/posting-count/total-amount and rejected if they differ — this is a
 * cheap fingerprint, not an exhaustive one; see CLAUDE.md's ledger-core entry.
 *
 * ## Accounts
 * Resolved via accounts.ts's getOrCreateAccount — "created on demand", concurrency-safe at the
 * database level (see that file's doc comment), never by an application check-then-create.
 *
 * ## Amounts
 * Every amount is a Prisma.Decimal (decimal.js) from end to end — accepted as a Decimal or a
 * string, deliberately NOT `number`, so a caller that already has a `number` in hand is forced
 * to convert it explicitly (surfacing the precision loss at the call site, in code review,
 * rather than letting it happen silently inside this function). Every amount is validated to be
 * positive and already rounded to at most 2 decimal places (the precision ledger_postings.
 * amount/ledger_accounts.balance are stored at) — this function refuses to silently round an
 * ambiguous input rather than guess what the caller meant.
 */

export interface PostingInput {
  ownerType: LedgerOwnerType;
  ownerId: string;
  accountType: LedgerAccountType;
  direction: LedgerDirection;
  amount: Prisma.Decimal | string;
}

export interface PostTransactionInput {
  /** Unique per logical money event, e.g. `deposit:${paymentTransactionId}` — required. */
  idempotencyKey: string;
  /** Free-form event name (ledger_transactions.type is a plain string column, not a DB enum —
   * see MoneyFlow's own `type = 'deposit_received'` style) — e.g. "deposit_received",
   * "investment_activation". */
  type: string;
  sourceType: LedgerSourceType;
  sourceId: string;
  postings: PostingInput[];
  /** Applies to every posting in this transaction — a single balanced transaction is always
   * one currency; comparing debits to credits across currencies without FX conversion isn't
   * meaningful, and nothing in this project needs multi-currency yet. Defaults to "USD". */
  currency?: string;
  reference?: string;
  remarks?: string;
  /** Pass-through only — maker != checker enforcement belongs to approvals.service (not built
   * yet), never this engine. */
  maker?: string;
  checker?: string;
  /** Business/effective date of the event. Defaults to now — distinct from the row's own
   * createdAt (when it was actually written), which this function always sets to now. */
  transactionDate?: Date;
}

export interface PostTransactionResult {
  transaction: LedgerTransaction;
  postings: LedgerPosting[];
  /** true if idempotencyKey already existed and nothing new was written this call. */
  idempotent: boolean;
}

function toDecimal(amount: Prisma.Decimal | string): Prisma.Decimal {
  return amount instanceof Prisma.Decimal ? amount : new Prisma.Decimal(amount);
}

// Shape validation (BadRequestError) is deliberately kept separate from the balance check
// (LedgerImbalanceError, below) — these are different failure classes: a malformed call
// (no idempotency key, an imprecise amount, no debit/credit leg at all) vs. a call that's
// well-formed but whose legs genuinely don't balance. Keeping them distinct means a test can
// assert "an unbalanced transaction throws LedgerImbalanceError" precisely, without that
// assertion also matching an unrelated shape mistake.
function assertValidPostings(postings: PostingInput[]): { totalDebits: Prisma.Decimal; totalCredits: Prisma.Decimal } {
  const hasDebit = postings.some((p) => p.direction === "debit");
  const hasCredit = postings.some((p) => p.direction === "credit");
  if (!hasDebit || !hasCredit) {
    throw new BadRequestError("A ledger transaction needs at least one debit posting and at least one credit posting", {
      postingCount: postings.length,
    });
  }

  let totalDebits = new Prisma.Decimal(0);
  let totalCredits = new Prisma.Decimal(0);
  for (const posting of postings) {
    const amount = toDecimal(posting.amount);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new BadRequestError("Every posting amount must be a positive, finite value", { posting });
    }
    if (amount.decimalPlaces() > 2) {
      throw new BadRequestError("Every posting amount must already be rounded to at most 2 decimal places", { posting });
    }
    if (posting.direction === "debit") totalDebits = totalDebits.plus(amount);
    else totalCredits = totalCredits.plus(amount);
  }

  return { totalDebits, totalCredits };
}

export async function postTransaction(
  tx: Prisma.TransactionClient,
  input: PostTransactionInput,
): Promise<PostTransactionResult> {
  if (!input.idempotencyKey) {
    throw new BadRequestError("idempotencyKey is required on every postTransaction call");
  }

  // Pure in-memory check, no database call yet — an unbalanced transaction throws here and
  // nothing has been written, because nothing has been queried at all.
  const { totalDebits, totalCredits } = assertValidPostings(input.postings);
  if (!totalDebits.equals(totalCredits)) {
    throw new LedgerImbalanceError({ totalDebits: totalDebits.toString(), totalCredits: totalCredits.toString() });
  }

  const currency = input.currency ?? DEFAULT_LEDGER_CURRENCY;
  const now = new Date();

  // INSERT ... ON CONFLICT DO NOTHING on idempotency_key — never throws on conflict, so this
  // is safe to call inside an arbitrary caller-provided `tx` without risking "transaction
  // already aborted" on the common retry path (see the module doc comment above).
  const created = await tx.ledgerTransaction.createManyAndReturn({
    data: [
      {
        id: randomUUID(),
        type: input.type,
        reference: input.reference,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        maker: input.maker,
        checker: input.checker,
        transactionDate: input.transactionDate ?? now,
        remarks: input.remarks,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
      },
    ],
    skipDuplicates: true,
  });

  if (created.length === 0) {
    const existingTransaction = await tx.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: input.idempotencyKey },
    });
    const existingPostings = await tx.ledgerPosting.findMany({ where: { transactionId: existingTransaction.id } });

    const existingTotalDebits = existingPostings
      .filter((p) => p.direction === "debit")
      .reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));

    const sameShape =
      existingTransaction.type === input.type &&
      existingTransaction.sourceType === input.sourceType &&
      existingTransaction.sourceId === input.sourceId &&
      existingPostings.length === input.postings.length &&
      existingTotalDebits.equals(totalDebits);

    if (!sameShape) {
      throw new ConflictError(
        `idempotencyKey "${input.idempotencyKey}" was already used for a different transaction — refusing to treat this as a retry`,
      );
    }

    return { transaction: existingTransaction, postings: existingPostings, idempotent: true };
  }

  const transaction = created[0];

  const postings: LedgerPosting[] = [];
  for (const posting of input.postings) {
    const account = await getOrCreateAccount(tx, {
      ownerType: posting.ownerType,
      ownerId: posting.ownerId,
      accountType: posting.accountType,
      currency,
    });

    const amount = toDecimal(posting.amount);
    const row = await tx.ledgerPosting.create({
      data: {
        id: randomUUID(),
        transactionId: transaction.id,
        accountId: account.id,
        direction: posting.direction,
        amount,
        createdAt: now,
      },
    });
    postings.push(row);

    // Balance is stored in each account's "natural" sign (accounts.ts's signedDelta — see its
    // doc comment), updated atomically (a single UPDATE ... SET balance = balance + $1,
    // row-locked by Postgres) in the SAME `tx` as the posting insert above — the two can never
    // drift, since a rollback undoes both together.
    const delta = signedDelta(posting.accountType, posting.direction, amount);
    await tx.ledgerAccount.update({ where: { id: account.id }, data: { balance: { increment: delta } } });
  }

  return { transaction, postings, idempotent: false };
}
