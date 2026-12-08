import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Prisma, type InvestingAccount } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { getRedis } from "../../lib/redis";
import { sendEmail } from "../../lib/mailer";
import { generateOtp } from "../../lib/otp";
import { auditLog } from "../../lib/auditLog";
import { env } from "../../config/env";
import { BANK_CHANGE_MAX_REQUESTS_PER_HOUR, BANK_CHANGE_MAX_RESENDS, BANK_VALIDATION_RETRY_BATCH } from "../../config/constants";
import { AppError, ConflictError, NotFoundError, TooManyRequestsError } from "../../errors/AppError";
import { enqueueDispatch, notify, notifyMany } from "../../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../../notifications/recipients";
import { checkWithAirwallex } from "./airwallexCheck";
import { accountKindOf, bankAccountView, bankDetailsJson, evaluateAccountReadiness, hasBankDetails, maskedForHistory, pendingChangeView, readinessView, shapeFromAccount } from "./account";
import { evaluateBankAccount } from "./evaluate";
import { compactBankReference } from "./iban";
import type { BankChangeInput } from "./changeTypes";
import type { AccountKind, BankAccountShape } from "./types";
import { BRAND } from "../../config/brand";

// The only way an investor's payout bank details are ever written. A submitted change is checked against
// our own completeness rules. Details that do not exist yet (no account, or an account with no bank details)
// are applied at once, with no code; a CHANGE to details that exist is parked as a pending change and applied
// only when the 6-digit code emailed to the investor is confirmed. Either way it applies — account, history
// row, audit entry, "your details changed" email — in one transaction. Airwallex is asked about the details
// AFTERWARDS, in the background (validateInBackground), and its answer is only RECORDED on the account for admins
// (validated / not_validated / refused with its message); it never blocks a save and no investor response carries it.
// See CLAUDE.md's bank-details entry.

// ---------------------------------------------------------------- the code

/** HMAC over the pending change's id and the code: a stolen database row cannot be turned back into a code,
 * and a code cannot be replayed against another change. */
export function codeHash(changeId: string, code: string): string {
  return createHmac("sha256", env.OTP_HMAC_SECRET).update(`bank-change-code:${changeId}:${code}`).digest("hex");
}

export function codeMatches(changeId: string, code: string, storedHash: string): boolean {
  const a = Buffer.from(codeHash(changeId, code), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// Like the sign-up and password-reset codes, sent straight through the mailer: the notifications
// templates are fixed text and never carry a value. Never logs the code or the address.
async function sendCode(email: string, code: string): Promise<void> {
  try {
    await sendEmail(
      email,
      `Your ${BRAND.name} bank details confirmation code`,
      `Your confirmation code is ${code}. Enter it to confirm the change to the bank details your payouts and refunds are sent to. It expires in ${env.OTP_TTL_MINUTES} minutes. If you did not ask for this change, do not share this code — contact our support team.`,
    );
  } catch (err) {
    // The change is saved and a resend is a valid recovery path, so a failed send must not fail the request.
    console.error("[bank-details] confirmation email failed to send:", err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------- the candidate

export function trimmed(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

export function emptyShape(kind: AccountKind): BankAccountShape {
  return { kind, legalName: null, firstName: null, lastName: null, address: { street: null, city: null, state: null, postcode: null, country: null }, bankDetails: {} };
}

/** Stored values normalised, so that "the same details typed differently" is recognised as unchanged. */
export function normalise(shape: BankAccountShape): BankAccountShape {
  const b = shape.bankDetails;
  return {
    kind: shape.kind,
    legalName: trimmed(shape.legalName),
    firstName: trimmed(shape.firstName),
    lastName: trimmed(shape.lastName),
    address: {
      street: trimmed(shape.address.street),
      city: trimmed(shape.address.city),
      state: trimmed(shape.address.state),
      postcode: trimmed(shape.address.postcode),
      country: trimmed(shape.address.country)?.toUpperCase() ?? null,
    },
    bankDetails: {
      bankName: trimmed(b.bankName),
      country: trimmed(b.country)?.toUpperCase() ?? null,
      accountNumber: b.accountNumber ? compactBankReference(b.accountNumber) || null : null,
      iban: b.iban ? compactBankReference(b.iban) || null : null,
      swiftBic: b.swiftBic ? b.swiftBic.replace(/\s+/g, "").toUpperCase() : null,
      localClearingCode: trimmed(b.localClearingCode),
      additionalDetails: b.additionalDetails && Object.keys(b.additionalDetails).length > 0 ? b.additionalDetails : null,
    },
  };
}

const FIELD_PATHS: [string, (s: BankAccountShape) => unknown][] = [
  ["accountHolder.firstName", (s) => s.firstName],
  ["accountHolder.lastName", (s) => s.lastName],
  ["legalName", (s) => s.legalName],
  ["accountAddress.street", (s) => s.address.street],
  ["accountAddress.city", (s) => s.address.city],
  ["accountAddress.state", (s) => s.address.state],
  ["accountAddress.postcode", (s) => s.address.postcode],
  ["accountAddress.country", (s) => s.address.country],
  ["bankDetails.bankName", (s) => s.bankDetails.bankName],
  ["bankDetails.country", (s) => s.bankDetails.country],
  ["bankDetails.accountNumber", (s) => s.bankDetails.accountNumber],
  ["bankDetails.iban", (s) => s.bankDetails.iban],
  ["bankDetails.swiftBic", (s) => s.bankDetails.swiftBic],
  ["bankDetails.localClearingCode", (s) => s.bankDetails.localClearingCode],
  ["bankDetails.additionalDetails", (s) => s.bankDetails.additionalDetails],
];

/** The names of the fields that differ — names only, never values. */
export function changedFieldNames(before: BankAccountShape | null, after: BankAccountShape): string[] {
  const a = normalise(after);
  const b = before ? normalise(before) : emptyShape(a.kind);
  return FIELD_PATHS.filter(([, get]) => JSON.stringify(get(a) ?? null) !== JSON.stringify(get(b) ?? null)).map(([name]) => name);
}

async function latestAccount(db: Prisma.TransactionClient | typeof prisma, investorId: string): Promise<InvestingAccount | null> {
  return db.investingAccount.findFirst({ where: { investorId }, orderBy: { createdAt: "desc" } });
}

async function loadInvestor(investorId: string) {
  const investor = await prisma.investorProfile.findUniqueOrThrow({
    where: { id: investorId },
    include: { user: { select: { id: true, email: true } }, kycProfile: { include: { companyKyc: true } } },
  });
  const kind = accountKindOf(investor.kycProfile?.kycType);
  const companyName = trimmed(investor.kycProfile?.companyKyc?.companyName) ?? investor.fullName;
  return { investor, kind, companyName };
}

function holderLegalName(kind: AccountKind, companyName: string, first: string | null, last: string | null, fallback: string | null): string | null {
  if (kind === "company") return companyName;
  return first && last ? `${first} ${last}` : fallback;
}

function candidateFrom(current: InvestingAccount | null, kind: AccountKind, companyName: string, input: BankChangeInput): BankAccountShape {
  const base = current ? shapeFromAccount(current) : emptyShape(kind);
  const firstName = input.accountHolder ? (input.accountHolder.firstName ?? null) : base.firstName;
  const lastName = input.accountHolder ? (input.accountHolder.lastName ?? null) : base.lastName;
  const address = input.accountAddress
    ? {
        street: input.accountAddress.street ?? null,
        city: input.accountAddress.city ?? null,
        state: input.accountAddress.state ?? null,
        postcode: input.accountAddress.postcode ?? null,
        country: input.accountAddress.country ?? null,
      }
    : base.address;
  const d = input.bankDetails;
  const bankDetails = d
    ? {
        bankName: d.bankName ?? null,
        country: d.country ?? null,
        accountNumber: d.accountNumber ?? null,
        iban: d.iban ?? null,
        swiftBic: d.swiftBic ?? null,
        localClearingCode: d.localClearingCode ?? null,
        additionalDetails: d.additionalDetails ?? null,
      }
    : base.bankDetails;
  return normalise({
    kind,
    legalName: holderLegalName(kind, companyName, trimmed(firstName), trimmed(lastName), base.legalName),
    firstName: kind === "company" ? null : firstName,
    lastName: kind === "company" ? null : lastName,
    address,
    bankDetails,
  });
}

// ---------------------------------------------------------------- submitting

export interface SubmitContext {
  investorId: string;
  ip?: string | null;
}

export type SubmitOutcome =
  /** Nothing differed from what is saved: no pending change, no code, no history row, no email. */
  | { status: "unchanged"; change: null; bankAccount: null; readiness: null }
  /** The details did not exist before, so they were saved at once (no code). */
  | { status: "applied"; change: null; bankAccount: ReturnType<typeof bankAccountView>; readiness: ReturnType<typeof readinessView> }
  /** A change to existing details: a code was emailed and nothing applies until it is confirmed. */
  | { status: "pending_confirmation"; change: ReturnType<typeof pendingChangeView>; bankAccount: null; readiness: null };

async function takeRequestSlot(investorId: string): Promise<void> {
  const key = `bank_change_requests:${investorId}`;
  const count = await getRedis().incr(key);
  if (count === 1) await getRedis().expire(key, 3600);
  if (count > BANK_CHANGE_MAX_REQUESTS_PER_HOUR) {
    throw new TooManyRequestsError("You have asked to change your bank details too many times in the last hour. Please try again later.", await getRedis().ttl(key));
  }
}

/** Serialises everything that writes one investor's account, so two writers cannot each create a first account. */
async function lockInvestor(tx: Prisma.TransactionClient, investorId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM investor_profiles WHERE id = ${investorId}::uuid FOR UPDATE`;
}

interface ApplyArgs {
  investorId: string;
  userId: string;
  proposed: BankAccountShape;
  ip?: string | null;
  /** True when the investor confirmed a code; false for details that did not exist yet. */
  viaCode: boolean;
}

/**
 * Writes the proposed details as the investor's account, inside the caller's transaction (which holds the
 * investor lock): account, history row, audit entry and the notifications. The account starts `not_validated`;
 * Airwallex is asked after the transaction commits (validateInBackground).
 */
async function applyProposedInTx(tx: Prisma.TransactionClient, a: ApplyArgs) {
  const existing = await latestAccount(tx, a.investorId);
  const before = existing ? shapeFromAccount(existing) : null;
  const hadDetails = before ? hasBankDetails(before) : false;
  if (!a.viaCode && hadDetails) {
    // Another request saved details between our read and this lock: a change to them needs the code.
    throw new ConflictError("Your bank details were just saved from another session. Please review them and submit your change again.");
  }
  const changedFields = changedFieldNames(hadDetails ? before : null, a.proposed);
  const at = new Date();

  const data = {
    legalName: a.proposed.legalName ?? "",
    firstName: a.proposed.firstName,
    lastName: a.proposed.lastName,
    addressStreet: a.proposed.address.street,
    addressCity: a.proposed.address.city,
    addressState: a.proposed.address.state,
    addressPostcode: a.proposed.address.postcode,
    addressCountry: a.proposed.address.country,
    bankDetails: bankDetailsJson(a.proposed.bankDetails),
    detailsChangedAt: at,
    validationStatus: "not_validated" as const,
    validatedAt: null,
    validationMessage: null,
  };
  const account = existing
    ? await tx.investingAccount.update({ where: { id: existing.id }, data })
    : await tx.investingAccount.create({ data: { ...data, investorId: a.investorId, type: a.proposed.kind } });

  await tx.investingAccountChange.create({
    data: {
      investingAccountId: account.id,
      investorId: a.investorId,
      kind: hadDetails ? "change" : "first_entry",
      changedFields,
      oldMasked: hadDetails && before ? (maskedForHistory(before) as Prisma.InputJsonValue) : Prisma.JsonNull,
      newMasked: maskedForHistory(a.proposed) as Prisma.InputJsonValue,
      confirmedBy: a.userId,
      ip: a.ip ?? null,
      createdAt: at,
    },
  });
  await auditLog(tx, {
    actor: a.userId,
    action: "investor_bank_details_changed",
    entity: "investing_account",
    entityId: account.id,
    ip: a.ip ?? undefined,
    details: { kind: hadDetails ? "change" : "first_entry", viaCode: a.viaCode, changedFields, after: maskedForHistory(a.proposed) },
  });
  const notificationIds = (await notify(tx, { type: "investor.bank_details_changed", userId: a.userId })).notificationIds;
  // Payments admins check where payouts and refunds will now go: which investor, never a detail of the account.
  notificationIds.push(...(await notifyMany(tx, { type: "investors.bank_details_changed", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { investorProfileId: a.investorId } })).notificationIds);
  return { account, notificationIds };
}

export async function submitBankAccountChange(ctx: SubmitContext, input: BankChangeInput): Promise<SubmitOutcome> {
  const { investor, kind, companyName } = await loadInvestor(ctx.investorId);
  if (kind === "company" && input.accountHolder) {
    throw new AppError(422, "BANK_HOLDER_NOT_EDITABLE", "A company's payout account is held in the company's registered name, so no first and last name can be entered. Remove the account holder and try again.");
  }

  const current = await latestAccount(prisma, ctx.investorId);
  const candidate = candidateFrom(current, kind, companyName, input);
  if (current && changedFieldNames(shapeFromAccount(current), candidate).length === 0) {
    return { status: "unchanged", change: null, bankAccount: null, readiness: null };
  }

  // The only reason to refuse a save: a required detail is empty (requirements.ts has the list). No format is checked.
  const issues = evaluateBankAccount(candidate);
  if (issues.length > 0) {
    // One entry per empty required field, keyed by the request-body path (`bankDetails.swiftBic`), so a form can mark each
    // one; `issues` carries the same findings with their label and kind.
    const fieldErrors: Record<string, string[]> = {};
    for (const i of issues) (fieldErrors[i.name] ??= []).push(i.message);
    throw new AppError(422, "BANK_DETAILS_INVALID", `Some bank details need attention: ${issues.map((i) => i.message).join(" ")}`, {
      formErrors: [],
      fieldErrors,
      issues: issues.map((i) => ({ field: i.name, label: i.label, kind: i.kind, message: i.message })),
    });
  }

  await takeRequestSlot(ctx.investorId);

  const now = new Date();
  // Details that do not exist yet need no code: there is nothing yet to protect.
  if (!current || !hasBankDetails(shapeFromAccount(current))) {
    const { account, notificationIds } = await prisma.$transaction(async (tx) => {
      await lockInvestor(tx, ctx.investorId);
      // A change that was waiting was written against details that no longer stand.
      await tx.investingAccountPendingChange.updateMany({
        where: { investorId: ctx.investorId, status: "pending" },
        data: { status: "superseded", proposed: {}, resolvedAt: now },
      });
      return applyProposedInTx(tx, { investorId: ctx.investorId, userId: investor.user.id, proposed: candidate, ip: ctx.ip, viaCode: false });
    });
    await enqueueDispatch(notificationIds);
    validateInBackground(account.id);
    return { status: "applied", change: null, bankAccount: bankAccountView(account), readiness: readinessView(evaluateAccountReadiness(account)) };
  }

  // A change to details that exist: parked, and applied only when the emailed code is confirmed.
  const id = randomUUID();
  const code = generateOtp();
  const row = await prisma.$transaction(async (tx) => {
    // One live change per investor: a new request replaces any earlier one.
    await tx.investingAccountPendingChange.updateMany({
      where: { investorId: ctx.investorId, status: "pending" },
      data: { status: "superseded", proposed: {}, resolvedAt: now },
    });
    return tx.investingAccountPendingChange.create({
      data: {
        id,
        investorId: ctx.investorId,
        investingAccountId: current.id,
        proposed: candidate as unknown as Prisma.InputJsonValue,
        codeHash: codeHash(id, code),
        lastSentAt: now,
        expiresAt: new Date(now.getTime() + env.OTP_TTL_MINUTES * 60 * 1000),
        requestedIp: ctx.ip ?? null,
        createdAt: now,
      },
    });
  });
  await sendCode(investor.user.email, code);
  return { status: "pending_confirmation", change: pendingChangeView(row), bankAccount: null, readiness: null };
}

// ---------------------------------------------------------------- confirming

async function loadOwnPending(investorId: string, changeId: string) {
  // Another investor's change is a 404, never a 403.
  const row = await prisma.investingAccountPendingChange.findFirst({ where: { id: changeId, investorId } });
  if (!row) throw new NotFoundError("Bank details change");
  return row;
}

async function closeExpired(changeId: string): Promise<void> {
  await prisma.investingAccountPendingChange.updateMany({ where: { id: changeId, status: "pending" }, data: { status: "expired", proposed: {}, resolvedAt: new Date() } });
}

function assertStillPending(row: { status: string; expiresAt: Date }, now: Date): "expired" | "ok" {
  if (row.status === "confirmed") throw new ConflictError("This change has already been confirmed.");
  if (row.status === "superseded") throw new ConflictError("This change was replaced by a newer one. Please use the code from your most recent email.");
  if (row.status === "cancelled") throw new ConflictError("This change was cancelled. Please enter your bank details again.");
  if (row.status === "expired" || row.expiresAt <= now) return "expired";
  return "ok";
}

const expiredError = () => new AppError(400, "BANK_CHANGE_EXPIRED", "This change has expired and nothing was changed. Please enter your bank details again.");

export async function confirmBankAccountChange(ctx: SubmitContext & { userId: string }, changeId: string, code: string) {
  const row = await loadOwnPending(ctx.investorId, changeId);
  const now = new Date();
  if (assertStillPending(row, now) === "expired") {
    await closeExpired(row.id);
    throw expiredError();
  }

  // Counted before the code is looked at, in one statement, so a burst of simultaneous guesses cannot
  // get more than the allowed number of tries.
  const claimed = await prisma.$queryRaw<{ code_hash: string; attempts: number }[]>`
    UPDATE investing_account_pending_changes
    SET attempts = attempts + 1
    WHERE id = ${row.id}::uuid AND status = 'pending' AND attempts < ${env.OTP_MAX_ATTEMPTS} AND expires_at > ${now}
    RETURNING code_hash, attempts`;
  if (claimed.length === 0) {
    const fresh = await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.status === "pending" && fresh.attempts >= env.OTP_MAX_ATTEMPTS) {
      // A new code can be asked for once the gap since the last send has passed.
      const untilResend = (fresh.lastSentAt.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000;
      throw new TooManyRequestsError("Too many wrong codes. Ask for a new code, or enter your bank details again.", untilResend);
    }
    if (assertStillPending(fresh, new Date()) === "expired") {
      await closeExpired(row.id);
      throw expiredError();
    }
    throw new ConflictError("This change can no longer be confirmed.");
  }

  const { code_hash: stored, attempts } = claimed[0];
  if (!codeMatches(row.id, code, stored)) {
    const left = Math.max(0, env.OTP_MAX_ATTEMPTS - attempts);
    throw new AppError(400, "BANK_CHANGE_CODE_INVALID", left > 0 ? `That code isn't right. You have ${left} ${left === 1 ? "try" : "tries"} left.` : "That code isn't right. Ask for a new code.", { attemptsLeft: left });
  }

  const { account, notificationIds } = await prisma.$transaction(async (tx) => {
    await lockInvestor(tx, ctx.investorId);
    // Two correct confirmations at once: the second finds it no longer pending.
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM investing_account_pending_changes WHERE id = ${row.id}::uuid AND status = 'pending' FOR UPDATE`;
    if (locked.length === 0) throw new ConflictError("This change has already been confirmed.");
    const pending = await tx.investingAccountPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    const applied = await applyProposedInTx(tx, {
      investorId: ctx.investorId,
      userId: ctx.userId,
      proposed: pending.proposed as unknown as BankAccountShape,
      ip: ctx.ip,
      viaCode: true,
    });
    await tx.investingAccountPendingChange.update({ where: { id: row.id }, data: { status: "confirmed", proposed: {}, resolvedAt: new Date() } });
    return applied;
  });

  await enqueueDispatch(notificationIds);
  validateInBackground(account.id);
  return { bankAccount: bankAccountView(account), readiness: readinessView(evaluateAccountReadiness(account)) };
}

// ---------------------------------------------------------------- cancelling

/**
 * The investor withdraws their own waiting change: it is closed as cancelled, what it held is dropped, and
 * nothing is applied. Only a change that is still waiting can be cancelled, and only by the investor it
 * belongs to (anyone else's id is a 404). Signing is no longer held up by it.
 */
export async function cancelBankAccountChange(ctx: SubmitContext & { userId: string }, changeId: string) {
  const row = await loadOwnPending(ctx.investorId, changeId);
  const now = new Date();
  const cancelled = await prisma.$transaction(async (tx) => {
    // Only a change that is still waiting and has not run out of time; the status is checked in the update itself.
    const done = await tx.investingAccountPendingChange.updateMany({
      where: { id: row.id, investorId: ctx.investorId, status: "pending", expiresAt: { gt: now } },
      data: { status: "cancelled", proposed: {}, resolvedAt: now },
    });
    if (done.count === 0) return false;
    await auditLog(tx, { actor: ctx.userId, action: "investor_bank_change_cancelled", entity: "investing_account_pending_change", entityId: row.id, ip: ctx.ip ?? undefined });
    return true;
  });
  if (!cancelled) {
    const fresh = await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.status === "pending") await closeExpired(row.id);
    if (fresh.status === "confirmed") throw new ConflictError("This change has already been confirmed, so it can't be cancelled.");
    if (fresh.status === "cancelled") throw new ConflictError("This change was already cancelled.");
    if (fresh.status === "superseded") throw new ConflictError("This change was already replaced by a newer one.");
    throw new ConflictError("This change has already expired and nothing was changed.");
  }
  return { change: { id: row.id, status: "cancelled" as const } };
}

// ---------------------------------------------------------------- resending

export async function resendBankChangeCode(ctx: SubmitContext, changeId: string) {
  const row = await loadOwnPending(ctx.investorId, changeId);
  const now = new Date();
  if (assertStillPending(row, now) === "expired") {
    await closeExpired(row.id);
    throw expiredError();
  }
  const code = generateOtp();
  const cooldownEnds = new Date(now.getTime() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000);
  const expiresAt = new Date(now.getTime() + env.OTP_TTL_MINUTES * 60 * 1000);
  // One statement checks the gap since the last send and the cap, so two requests at once cannot both pass.
  const updated = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE investing_account_pending_changes
    SET code_hash = ${codeHash(row.id, code)}, attempts = 0, sends = sends + 1, last_sent_at = ${now}, expires_at = ${expiresAt}
    WHERE id = ${row.id}::uuid AND status = 'pending' AND sends <= ${BANK_CHANGE_MAX_RESENDS} AND last_sent_at <= ${cooldownEnds}
    RETURNING id`;
  if (updated.length === 0) {
    const fresh = await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.sends > BANK_CHANGE_MAX_RESENDS) {
      // No more codes for this change; it lapses when its current code does, and the details can be entered again before that.
      throw new TooManyRequestsError("A code has already been sent as many times as allowed. Please enter your bank details again to get a new one.", (fresh.expiresAt.getTime() - now.getTime()) / 1000);
    }
    const wait = Math.max(1, Math.ceil((fresh.lastSentAt.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000));
    throw new TooManyRequestsError(`Please wait ${wait} seconds before asking for another code.`, wait);
  }
  const { user } = await prisma.investorProfile.findUniqueOrThrow({ where: { id: ctx.investorId }, select: { user: { select: { email: true } } } });
  await sendCode(user.email, code);
  return { change: pendingChangeView(await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: row.id } })) };
}

// ---------------------------------------------------------------- reads and upkeep

/** The investor's live pending change, if any. An expired one is closed on the way. */
export async function findLivePendingChange(investorId: string) {
  const row = await prisma.investingAccountPendingChange.findFirst({ where: { investorId, status: "pending" } });
  if (!row) return null;
  if (row.expiresAt <= new Date()) {
    await closeExpired(row.id);
    return null;
  }
  return row;
}

/** Refuses plainly while the investor has a change waiting for its code (signing would print the old details). */
export async function assertNoPendingBankChange(investorId: string): Promise<void> {
  if (await findLivePendingChange(investorId)) {
    throw new ConflictError("You have a change to your bank details waiting for its confirmation code. Please confirm it first (or let it expire), so your agreement shows the right details.");
  }
}

/** Closes every pending change whose time has run out, and drops what it held. */
export async function expireStalePendingChanges(): Promise<number> {
  const res = await prisma.investingAccountPendingChange.updateMany({
    where: { status: "pending", expiresAt: { lte: new Date() } },
    data: { status: "expired", proposed: {}, resolvedAt: new Date() },
  });
  return res.count;
}

export type ValidationRun = "validated" | "refused" | "skipped" | "unavailable";

/**
 * Asks Airwallex about one account that has not been validated yet and records the answer (validated, or refused with its
 * message, which only admins see). An incomplete account is left alone — there is nothing yet to validate; "could not be
 * asked" leaves it for the retry job. Only records if the details are still the ones that were checked. A refusal tells
 * payments admins (in the app and by email; none of Airwallex's words) so someone follows up; the investor is not emailed. Does not throw when Airwallex is down.
 */
export async function validateStoredAccount(accountId: string): Promise<ValidationRun> {
  const account = await prisma.investingAccount.findUnique({ where: { id: accountId }, include: { investor: { select: { userId: true } } } });
  if (!account || account.validationStatus !== "not_validated") return "skipped";
  if (!evaluateAccountReadiness(account).complete) return "skipped";
  const check = await checkWithAirwallex(shapeFromAccount(account));
  if (check.outcome === "unavailable") return "unavailable";
  if (check.outcome === "not_connected") return "skipped";
  const now = new Date();
  const guard = { id: account.id, validationStatus: "not_validated" as const, detailsChangedAt: account.detailsChangedAt };
  if (check.outcome === "validated") {
    const done = await prisma.investingAccount.updateMany({ where: guard, data: { validationStatus: "validated", validatedAt: now, validationMessage: null } });
    return done.count > 0 ? "validated" : "skipped";
  }
  const notificationIds: string[] = [];
  const recorded = await prisma.$transaction(async (tx) => {
    const done = await tx.investingAccount.updateMany({ where: guard, data: { validationStatus: "refused", validatedAt: null, validationMessage: check.message } });
    // The investor is not messaged (investors hear of updates in the app, and this is for a person to follow up on): payments
    // admins are told, in the app and by email, which is the only place anyone learns of it besides the held payouts.
    if (done.count > 0) {
      notificationIds.push(...(await notifyMany(tx, { type: "payments.bank_details_refused", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { investingAccountId: account.id } })).notificationIds);
    }
    return done.count > 0;
  });
  await enqueueDispatch(notificationIds);
  return recorded ? "refused" : "skipped";
}

// The check after a save runs without anyone waiting for it. The promises are kept so a test (and a clean shutdown) can wait for them.
const backgroundValidations = new Set<Promise<unknown>>();

export function validateInBackground(accountId: string): void {
  const run = validateStoredAccount(accountId).catch((err) => {
    // The account stays not_validated and the retry job asks again. Logged by kind only: the error may carry details.
    console.error("[bank-details] background validation failed:", err instanceof Error ? err.name : "unknown");
  });
  backgroundValidations.add(run);
  void run.finally(() => backgroundValidations.delete(run));
}

/** Resolves when every background validation started so far has finished. */
export async function settleBankValidations(): Promise<void> {
  await Promise.allSettled([...backgroundValidations]);
}

/**
 * Asks Airwallex again about every account that has not been validated: details saved while it could not be asked, or a
 * background check that never finished. Stops at the first "could not be asked" rather than hammering an Airwallex that is down.
 */
export async function runBankValidationRetry(): Promise<{ validated: number; refused: number; skipped: number; unavailable: boolean }> {
  await expireStalePendingChanges();
  const accounts = await prisma.investingAccount.findMany({
    where: { validationStatus: "not_validated" },
    orderBy: { createdAt: "asc" },
    take: BANK_VALIDATION_RETRY_BATCH,
    select: { id: true },
  });
  const result = { validated: 0, refused: 0, skipped: 0, unavailable: false };
  for (const { id } of accounts) {
    const run = await validateStoredAccount(id);
    if (run === "unavailable") {
      result.unavailable = true;
      break;
    }
    result[run] += 1;
  }
  return result;
}
