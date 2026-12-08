import { randomUUID } from "node:crypto";
import { Prisma, type AgentBankAccount } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { getRedis } from "../lib/redis";
import { sendEmail } from "../lib/mailer";
import { generateOtp } from "../lib/otp";
import { auditLog } from "../lib/auditLog";
import { env } from "../config/env";
import { BANK_CHANGE_MAX_REQUESTS_PER_HOUR, BANK_CHANGE_MAX_RESENDS, BANK_VALIDATION_RETRY_BATCH } from "../config/constants";
import { AppError, ConflictError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { checkWithAirwallex } from "../investors/bank/airwallexCheck";
import { bankAccountView, bankDetailsJson, evaluateAccountReadiness, hasBankDetails, maskedForHistory, pendingChangeView, readinessView, shapeFromAccount } from "../investors/bank/account";
import { evaluateBankAccount } from "../investors/bank/evaluate";
import { bankRequirementsFor } from "../investors/bank/requirements";
import { changedFieldNames, codeHash, codeMatches, emptyShape, normalise, trimmed } from "../investors/bank/changes";
import type { BankChangeInput } from "../investors/bank/changeTypes";
import type { BankAccountShape } from "../investors/bank/types";
import { BRAND } from "../config/brand";

/**
 * The account an agent's commission is paid to, written only by the agent (an admin reads it, masked). The same rules as an investor's payout
 * account (investors/bank/): one fixed list of required details for every country, a save refused only for an EMPTY required field,
 * details that do not exist yet apply at once, a CHANGE to existing details waits for a 6-digit code emailed to the agent, every applied
 * change leaves a masked history row, an audit entry and a security notice (in the app and by email), and Airwallex is asked about the
 * details afterwards, in the background, its answer recorded for admins only. An agent is a person: the holder is always an individual.
 */

type Tx = Prisma.TransactionClient;

async function sendCode(email: string, code: string): Promise<void> {
  try {
    await sendEmail(
      email,
      `Your ${BRAND.name} bank details confirmation code`,
      `Your confirmation code is ${code}. Enter it to confirm the change to the bank details your commission is paid to. It expires in ${env.OTP_TTL_MINUTES} minutes. If you did not ask for this change, do not share this code - contact our support team.`,
    );
  } catch (err) {
    console.error("[agent-bank] confirmation email failed to send:", err instanceof Error ? err.message : err);
  }
}

async function takeRequestSlot(agentId: string): Promise<void> {
  const key = `agent_bank_change_requests:${agentId}`;
  const count = await getRedis().incr(key);
  if (count === 1) await getRedis().expire(key, 3600);
  if (count > BANK_CHANGE_MAX_REQUESTS_PER_HOUR) throw new TooManyRequestsError("You have asked to change your bank details too many times in the last hour. Please try again later.", await getRedis().ttl(key));
}

const lockAgent = (tx: Tx, agentId: string) => tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${agentId}::uuid FOR UPDATE`;

function candidateFrom(current: AgentBankAccount | null, input: BankChangeInput): BankAccountShape {
  const base = current ? shapeFromAccount(current) : emptyShape("individual");
  const firstName = input.accountHolder ? (input.accountHolder.firstName ?? null) : base.firstName;
  const lastName = input.accountHolder ? (input.accountHolder.lastName ?? null) : base.lastName;
  const address = input.accountAddress
    ? { street: input.accountAddress.street ?? null, city: input.accountAddress.city ?? null, state: input.accountAddress.state ?? null, postcode: input.accountAddress.postcode ?? null, country: input.accountAddress.country ?? null }
    : base.address;
  const d = input.bankDetails;
  const bankDetails = d
    ? { bankName: d.bankName ?? null, country: d.country ?? null, accountNumber: d.accountNumber ?? null, iban: d.iban ?? null, swiftBic: d.swiftBic ?? null, localClearingCode: d.localClearingCode ?? null, additionalDetails: d.additionalDetails ?? null }
    : base.bankDetails;
  const first = trimmed(firstName);
  const last = trimmed(lastName);
  return normalise({ kind: "individual", legalName: first && last ? `${first} ${last}` : base.legalName, firstName, lastName, address, bankDetails });
}

export interface AgentSubmitContext {
  agentId: string;
  userId: string;
  ip?: string | null;
}

export type AgentSubmitOutcome =
  | { status: "unchanged"; change: null; bankAccount: null; readiness: null }
  | { status: "applied"; change: null; bankAccount: ReturnType<typeof bankAccountView>; readiness: ReturnType<typeof readinessView> }
  | { status: "pending_confirmation"; change: ReturnType<typeof pendingChangeView>; bankAccount: null; readiness: null };

async function applyProposedInTx(tx: Tx, a: { agentId: string; userId: string; proposed: BankAccountShape; ip?: string | null; viaCode: boolean }) {
  const existing = await tx.agentBankAccount.findUnique({ where: { agentId: a.agentId } });
  const before = existing ? shapeFromAccount(existing) : null;
  const hadDetails = before ? hasBankDetails(before) : false;
  if (!a.viaCode && hadDetails) throw new ConflictError("Your bank details were just saved from another session. Please review them and submit your change again.");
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
    updatedAt: at,
  };
  const account = existing ? await tx.agentBankAccount.update({ where: { id: existing.id }, data }) : await tx.agentBankAccount.create({ data: { ...data, agentId: a.agentId, createdAt: at } });
  await tx.agentBankAccountChange.create({
    data: { agentId: a.agentId, kind: hadDetails ? "change" : "first_entry", changedFields, afterMasked: maskedForHistory(a.proposed) as Prisma.InputJsonValue, viaCode: a.viaCode, createdAt: at },
  });
  await auditLog(tx, { actor: a.userId, action: "agent_bank_details_changed", entity: "agent_bank_account", entityId: account.id, ip: a.ip ?? undefined, details: { kind: hadDetails ? "change" : "first_entry", viaCode: a.viaCode, changedFields, after: maskedForHistory(a.proposed) } });
  const notificationIds = (await notify(tx, { type: "agent.bank_details_changed", userId: a.userId })).notificationIds;
  return { account, notificationIds };
}

export async function submitAgentBankChange(ctx: AgentSubmitContext, input: BankChangeInput): Promise<AgentSubmitOutcome> {
  const current = await prisma.agentBankAccount.findUnique({ where: { agentId: ctx.agentId } });
  const candidate = candidateFrom(current, input);
  if (current && changedFieldNames(shapeFromAccount(current), candidate).length === 0) return { status: "unchanged", change: null, bankAccount: null, readiness: null };

  const issues = evaluateBankAccount(candidate);
  if (issues.length > 0) {
    const fieldErrors: Record<string, string[]> = {};
    for (const i of issues) (fieldErrors[i.name] ??= []).push(i.message);
    throw new AppError(422, "BANK_DETAILS_INVALID", `Some bank details need attention: ${issues.map((i) => i.message).join(" ")}`, {
      formErrors: [],
      fieldErrors,
      issues: issues.map((i) => ({ field: i.name, label: i.label, kind: i.kind, message: i.message })),
    });
  }
  await takeRequestSlot(ctx.agentId);

  const now = new Date();
  if (!current || !hasBankDetails(shapeFromAccount(current))) {
    const { account, notificationIds } = await prisma.$transaction(async (tx) => {
      await lockAgent(tx, ctx.agentId);
      await tx.agentBankPendingChange.updateMany({ where: { agentId: ctx.agentId, status: "pending" }, data: { status: "superseded", proposed: {}, resolvedAt: now } });
      return applyProposedInTx(tx, { agentId: ctx.agentId, userId: ctx.userId, proposed: candidate, ip: ctx.ip, viaCode: false });
    });
    await enqueueDispatch(notificationIds);
    validateAgentAccountInBackground(account.id);
    return { status: "applied", change: null, bankAccount: bankAccountView(account), readiness: readinessView(evaluateAccountReadiness(account)) };
  }

  const id = randomUUID();
  const code = generateOtp();
  const row = await prisma.$transaction(async (tx) => {
    await tx.agentBankPendingChange.updateMany({ where: { agentId: ctx.agentId, status: "pending" }, data: { status: "superseded", proposed: {}, resolvedAt: now } });
    return tx.agentBankPendingChange.create({
      data: { id, agentId: ctx.agentId, proposed: candidate as unknown as Prisma.InputJsonValue, codeHash: codeHash(id, code), lastSentAt: now, expiresAt: new Date(now.getTime() + env.OTP_TTL_MINUTES * 60 * 1000), requestedIp: ctx.ip ?? null, createdAt: now },
    });
  });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { email: true } });
  await sendCode(user.email, code);
  return { status: "pending_confirmation", change: pendingChangeView(row), bankAccount: null, readiness: null };
}

async function loadOwnPending(agentId: string, changeId: string) {
  const row = await prisma.agentBankPendingChange.findFirst({ where: { id: changeId, agentId } });
  if (!row) throw new NotFoundError("Bank details change");
  return row;
}
const closeExpired = (changeId: string) => prisma.agentBankPendingChange.updateMany({ where: { id: changeId, status: "pending" }, data: { status: "expired", proposed: {}, resolvedAt: new Date() } });
const expiredError = () => new AppError(400, "BANK_CHANGE_EXPIRED", "This change has expired and nothing was changed. Please enter your bank details again.");

function stillPending(row: { status: string; expiresAt: Date }, now: Date): "expired" | "ok" {
  if (row.status === "confirmed") throw new ConflictError("This change has already been confirmed.");
  if (row.status === "superseded") throw new ConflictError("This change was replaced by a newer one. Please use the code from your most recent email.");
  if (row.status === "cancelled") throw new ConflictError("This change was cancelled. Please enter your bank details again.");
  if (row.status === "expired" || row.expiresAt <= now) return "expired";
  return "ok";
}

export async function confirmAgentBankChange(ctx: AgentSubmitContext, changeId: string, code: string) {
  const row = await loadOwnPending(ctx.agentId, changeId);
  const now = new Date();
  if (stillPending(row, now) === "expired") {
    await closeExpired(row.id);
    throw expiredError();
  }
  const claimed = await prisma.$queryRaw<{ code_hash: string; attempts: number }[]>`
    UPDATE agent_bank_pending_changes
    SET attempts = attempts + 1
    WHERE id = ${row.id}::uuid AND status = 'pending' AND attempts < ${env.OTP_MAX_ATTEMPTS} AND expires_at > ${now}
    RETURNING code_hash, attempts`;
  if (claimed.length === 0) {
    const fresh = await prisma.agentBankPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.status === "pending" && fresh.attempts >= env.OTP_MAX_ATTEMPTS) {
      const untilResend = (fresh.lastSentAt.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000;
      throw new TooManyRequestsError("Too many wrong codes. Ask for a new code, or enter your bank details again.", untilResend);
    }
    if (stillPending(fresh, new Date()) === "expired") {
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
    await lockAgent(tx, ctx.agentId);
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM agent_bank_pending_changes WHERE id = ${row.id}::uuid AND status = 'pending' FOR UPDATE`;
    if (locked.length === 0) throw new ConflictError("This change has already been confirmed.");
    const pending = await tx.agentBankPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    const applied = await applyProposedInTx(tx, { agentId: ctx.agentId, userId: ctx.userId, proposed: pending.proposed as unknown as BankAccountShape, ip: ctx.ip, viaCode: true });
    await tx.agentBankPendingChange.update({ where: { id: row.id }, data: { status: "confirmed", proposed: {}, resolvedAt: new Date() } });
    return applied;
  });
  await enqueueDispatch(notificationIds);
  validateAgentAccountInBackground(account.id);
  return { bankAccount: bankAccountView(account), readiness: readinessView(evaluateAccountReadiness(account)) };
}

export async function cancelAgentBankChange(ctx: AgentSubmitContext, changeId: string) {
  const row = await loadOwnPending(ctx.agentId, changeId);
  const now = new Date();
  const cancelled = await prisma.$transaction(async (tx) => {
    const done = await tx.agentBankPendingChange.updateMany({ where: { id: row.id, agentId: ctx.agentId, status: "pending", expiresAt: { gt: now } }, data: { status: "cancelled", proposed: {}, resolvedAt: now } });
    if (done.count === 0) return false;
    await auditLog(tx, { actor: ctx.userId, action: "agent_bank_change_cancelled", entity: "agent_bank_pending_change", entityId: row.id, ip: ctx.ip ?? undefined });
    return true;
  });
  if (!cancelled) {
    const fresh = await prisma.agentBankPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.status === "pending") await closeExpired(row.id);
    if (fresh.status === "confirmed") throw new ConflictError("This change has already been confirmed, so it can't be cancelled.");
    if (fresh.status === "cancelled") throw new ConflictError("This change was already cancelled.");
    if (fresh.status === "superseded") throw new ConflictError("This change was already replaced by a newer one.");
    throw new ConflictError("This change has already expired and nothing was changed.");
  }
  return { change: { id: row.id, status: "cancelled" as const } };
}

export async function resendAgentBankChangeCode(ctx: AgentSubmitContext, changeId: string) {
  const row = await loadOwnPending(ctx.agentId, changeId);
  const now = new Date();
  if (stillPending(row, now) === "expired") {
    await closeExpired(row.id);
    throw expiredError();
  }
  const code = generateOtp();
  const cooldownEnds = new Date(now.getTime() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000);
  const expiresAt = new Date(now.getTime() + env.OTP_TTL_MINUTES * 60 * 1000);
  const updated = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE agent_bank_pending_changes
    SET code_hash = ${codeHash(row.id, code)}, attempts = 0, sends = sends + 1, last_sent_at = ${now}, expires_at = ${expiresAt}
    WHERE id = ${row.id}::uuid AND status = 'pending' AND sends <= ${BANK_CHANGE_MAX_RESENDS} AND last_sent_at <= ${cooldownEnds}
    RETURNING id`;
  if (updated.length === 0) {
    const fresh = await prisma.agentBankPendingChange.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.sends > BANK_CHANGE_MAX_RESENDS) throw new TooManyRequestsError("A code has already been sent as many times as allowed. Please enter your bank details again to get a new one.", (fresh.expiresAt.getTime() - now.getTime()) / 1000);
    const wait = Math.max(1, Math.ceil((fresh.lastSentAt.getTime() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000));
    throw new TooManyRequestsError(`Please wait ${wait} seconds before asking for another code.`, wait);
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { email: true } });
  await sendCode(user.email, code);
  return { change: pendingChangeView(await prisma.agentBankPendingChange.findUniqueOrThrow({ where: { id: row.id } })) };
}

// ---------------------------------------------------------------- reads

async function livePending(agentId: string) {
  const row = await prisma.agentBankPendingChange.findFirst({ where: { agentId, status: "pending" } });
  if (!row) return null;
  if (row.expiresAt <= new Date()) {
    await closeExpired(row.id);
    return null;
  }
  return row;
}

/** The agent's own account, masked; Airwallex's answer is never in it. */
export async function getOwnAgentBank(agentId: string) {
  const account = await prisma.agentBankAccount.findUnique({ where: { agentId } });
  const pending = await livePending(agentId);
  return {
    bankAccount: account ? bankAccountView(account) : null,
    readiness: readinessView(evaluateAccountReadiness(account)),
    pendingChange: pending ? pendingChangeView(pending) : null,
  };
}

export const agentBankRequirements = (country: string) => ({ requirements: bankRequirementsFor(country, "individual") });

/** An admin's read-only view of an agent's account: masked, with the validation state and the masked history. */
export async function getAgentBankForAdmin(agentId: string) {
  const agent = await prisma.agentProfile.findUnique({ where: { id: agentId }, include: { user: { select: { email: true, displayName: true } } } });
  if (!agent) throw new NotFoundError("Agent");
  const account = await prisma.agentBankAccount.findUnique({ where: { agentId } });
  const pending = await livePending(agentId);
  const history = await prisma.agentBankAccountChange.findMany({ where: { agentId }, orderBy: { createdAt: "desc" }, take: 50 });
  return {
    agent: { id: agent.id, code: agent.agentCode, name: agent.user.displayName, email: agent.user.email },
    bankAccount: account ? bankAccountView(account, "admin") : null,
    readiness: readinessView(evaluateAccountReadiness(account), "admin"),
    pendingChange: pending ? { expiresAt: pending.expiresAt.toISOString() } : null,
    history: history.map((h) => ({ id: h.id, kind: h.kind, changedFields: h.changedFields, after: h.afterMasked as Record<string, unknown>, createdAt: h.createdAt.toISOString() })),
  };
}

// ---------------------------------------------------------------- Airwallex's check, in the background

export type AgentValidationRun = "validated" | "refused" | "skipped" | "unavailable";

export async function validateStoredAgentAccount(accountId: string): Promise<AgentValidationRun> {
  const account = await prisma.agentBankAccount.findUnique({ where: { id: accountId } });
  if (!account || account.validationStatus !== "not_validated") return "skipped";
  if (!evaluateAccountReadiness(account).complete) return "skipped";
  const check = await checkWithAirwallex(shapeFromAccount(account));
  if (check.outcome === "unavailable") return "unavailable";
  if (check.outcome === "not_connected") return "skipped";
  const now = new Date();
  const guard = { id: account.id, validationStatus: "not_validated" as const, detailsChangedAt: account.detailsChangedAt };
  if (check.outcome === "validated") {
    const done = await prisma.agentBankAccount.updateMany({ where: guard, data: { validationStatus: "validated", validatedAt: now, validationMessage: null } });
    return done.count > 0 ? "validated" : "skipped";
  }
  const notificationIds: string[] = [];
  const recorded = await prisma.$transaction(async (tx) => {
    const done = await tx.agentBankAccount.updateMany({ where: guard, data: { validationStatus: "refused", validatedAt: null, validationMessage: check.message } });
    if (done.count > 0) notificationIds.push(...(await notifyMany(tx, { type: "payments.bank_details_refused", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { agentBankAccountId: account.id } })).notificationIds);
    return done.count > 0;
  });
  await enqueueDispatch(notificationIds);
  return recorded ? "refused" : "skipped";
}

/**
 * Money the bank sent back goes out again only to bank details that pass a fresh check with the bank network now (the stored "validated" is
 * from before the money bounced). Run outside any transaction (it calls out). Records the answer on the account only if its details have not
 * changed meanwhile. Returns when it was checked.
 */
export async function revalidateAgentDestination(agentId: string): Promise<{ accountId: string; checkedAt: string }> {
  const account = await prisma.agentBankAccount.findUnique({ where: { agentId } });
  if (!account) throw new ConflictError("The agent has no bank account, so this payment can't be released yet.");
  if (!evaluateAccountReadiness(account).complete) throw new ConflictError("The agent's bank details are missing something a transfer needs, so this payment can't be released yet.");
  const check = await checkWithAirwallex(shapeFromAccount(account));
  if (check.outcome === "unavailable") throw new AppError(503, "BANK_CHECK_UNAVAILABLE", "The bank network could not be reached to check the agent's bank details. Try again in a few minutes.");
  // No Airwallex in this deployment (fully manual): nothing to check beyond the completeness above.
  if (check.outcome === "not_connected") return { accountId: account.id, checkedAt: new Date().toISOString() };
  const now = new Date();
  const guard = { id: account.id, detailsChangedAt: account.detailsChangedAt };
  if (check.outcome === "refused") {
    await prisma.agentBankAccount.updateMany({ where: guard, data: { validationStatus: "refused", validatedAt: null, validationMessage: check.message } });
    throw new ConflictError("The bank network no longer accepts the agent's bank details, so this payment can't be released. The agent has to correct them first.");
  }
  await prisma.agentBankAccount.updateMany({ where: guard, data: { validationStatus: "validated", validatedAt: now, validationMessage: null } });
  return { accountId: account.id, checkedAt: now.toISOString() };
}

const background = new Set<Promise<unknown>>();
export function validateAgentAccountInBackground(accountId: string): void {
  const run = validateStoredAgentAccount(accountId).catch((err) => {
    console.error("[agent-bank] background validation failed:", err instanceof Error ? err.name : "unknown");
  });
  background.add(run);
  void run.finally(() => background.delete(run));
}
export async function settleAgentBankValidations(): Promise<void> {
  await Promise.allSettled([...background]);
}

/** The retry job's share: agents' details saved while Airwallex could not be asked. Stops at the first "could not be asked". */
export async function runAgentBankValidationRetry(): Promise<{ validated: number; refused: number; skipped: number; unavailable: boolean }> {
  await prisma.agentBankPendingChange.updateMany({ where: { status: "pending", expiresAt: { lte: new Date() } }, data: { status: "expired", proposed: {}, resolvedAt: new Date() } });
  const accounts = await prisma.agentBankAccount.findMany({ where: { validationStatus: "not_validated" }, orderBy: { createdAt: "asc" }, take: BANK_VALIDATION_RETRY_BATCH, select: { id: true } });
  const result = { validated: 0, refused: 0, skipped: 0, unavailable: false };
  for (const { id } of accounts) {
    const run = await validateStoredAgentAccount(id);
    if (run === "unavailable") {
      result.unavailable = true;
      break;
    }
    result[run] += 1;
  }
  return result;
}
