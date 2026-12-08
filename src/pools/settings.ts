import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog, type AuditContext } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { sanitizeRichHtml } from "../lib/sanitizeRichHtml";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { BadRequestError, ForbiddenError } from "../errors/AppError";
import {
  POOL_MIN_MEMBER_AMOUNT_DEFAULT,
  POOL_SETTINGS_ROLES,
  POOL_WAITING_ALERT_AFTER_DAYS_DEFAULT,
  POOL_WAITING_ALERT_REPEAT_DAYS_DEFAULT,
} from "../config/constants";
import type { SavePoolingSettingsInput, SaveDisclaimerInput } from "./schema";

/**
 * The platform-wide pooling settings (pooling_settings: one row, absent until first saved, a NULL column meaning its default):
 *  - the pooling disclaimer an investor accepts when investing under a package's minimum. ONE text for every package. Until an admin has
 *    written it, pooling is unavailable. Every change bumps `version`; an investor's acceptance names the version they were shown.
 *  - the smallest amount a pooled member may invest (default 1,000.00),
 *  - the days a funded, unassigned pooled investment waits before payments admins are alerted (14), and between repeats (7).
 * admin and super_admin write them; the payments roles read them. Every change is audited with the figures, never the disclaimer's text.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export interface PoolingSettingsView {
  disclaimerHtml: string | null;
  version: number;
  minMemberAmount: Prisma.Decimal;
  waitingAlertAfterDays: number;
  waitingAlertRepeatDays: number;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export async function getPoolingSettings(db: Db = prisma): Promise<PoolingSettingsView> {
  const row = await db.poolingSettings.findFirst({ where: { id: true } });
  return {
    disclaimerHtml: row?.disclaimerHtml ?? null,
    version: row?.version ?? 0,
    minMemberAmount: row?.minMemberAmount ?? new Prisma.Decimal(POOL_MIN_MEMBER_AMOUNT_DEFAULT),
    waitingAlertAfterDays: row?.waitingAlertAfterDays ?? POOL_WAITING_ALERT_AFTER_DAYS_DEFAULT,
    waitingAlertRepeatDays: row?.waitingAlertRepeatDays ?? POOL_WAITING_ALERT_REPEAT_DAYS_DEFAULT,
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

/** What an investor needs to decide whether to pool: whether it is on offer, the text, and the version their acceptance will name. */
export async function getDisclaimerForInvestor() {
  const s = await getPoolingSettings();
  const available = s.disclaimerHtml !== null && !isRichTextEffectivelyEmpty(s.disclaimerHtml);
  return { available, html: available ? s.disclaimerHtml : null, version: s.version, minMemberAmount: s.minMemberAmount.toFixed(2) };
}

export async function settingsForAdmin() {
  const s = await getPoolingSettings();
  const actors = await resolveActors(prisma, [s.updatedBy]);
  return {
    settings: {
      disclaimerHtml: s.disclaimerHtml,
      disclaimerAuthored: s.disclaimerHtml !== null && !isRichTextEffectivelyEmpty(s.disclaimerHtml),
      version: s.version,
      minMemberAmount: s.minMemberAmount.toFixed(2),
      waitingAlertAfterDays: s.waitingAlertAfterDays,
      waitingAlertRepeatDays: s.waitingAlertRepeatDays,
      updatedAt: s.updatedAt ? s.updatedAt.toISOString() : null,
      updatedBy: actorOf(s.updatedBy, actors),
    },
  };
}

function assertMayWrite(roles: string[]) {
  if (!roles.some((r) => (POOL_SETTINGS_ROLES as string[]).includes(r))) throw new ForbiddenError("You are not permitted to change the pooling settings");
}

const SETTINGS_LOCK = "pooling_settings";

export async function savePoolingSettings(ctx: AuditContext, roles: string[], input: SavePoolingSettingsInput) {
  assertMayWrite(roles);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SETTINGS_LOCK}))`;
    const before = await getPoolingSettings(tx);
    const next = {
      minMemberAmount: input.minMemberAmount !== undefined ? new Prisma.Decimal(input.minMemberAmount) : before.minMemberAmount,
      waitingAlertAfterDays: input.waitingAlertAfterDays ?? before.waitingAlertAfterDays,
      waitingAlertRepeatDays: input.waitingAlertRepeatDays ?? before.waitingAlertRepeatDays,
    };
    const now = new Date();
    await tx.poolingSettings.upsert({
      where: { id: true },
      create: { id: true, ...next, updatedBy: ctx.actorId, updatedAt: now },
      update: { ...next, updatedBy: ctx.actorId, updatedAt: now },
    });
    await auditLog(tx, {
      actor: ctx.actorId,
      action: "pooling_settings_changed",
      entity: "pooling_settings",
      details: {
        from: { minMemberAmount: before.minMemberAmount.toFixed(2), waitingAlertAfterDays: before.waitingAlertAfterDays, waitingAlertRepeatDays: before.waitingAlertRepeatDays },
        to: { minMemberAmount: next.minMemberAmount.toFixed(2), waitingAlertAfterDays: next.waitingAlertAfterDays, waitingAlertRepeatDays: next.waitingAlertRepeatDays },
      },
      ip: ctx.ip,
    });
  });
  return settingsForAdmin();
}

export async function saveDisclaimer(ctx: AuditContext, roles: string[], input: SaveDisclaimerInput) {
  assertMayWrite(roles);
  const html = sanitizeRichHtml(input.html);
  if (isRichTextEffectivelyEmpty(html)) throw new BadRequestError("Write the pooling disclaimer before saving");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${SETTINGS_LOCK}))`;
    const before = await getPoolingSettings(tx);
    if (before.disclaimerHtml === html) return; // nothing changed: the version stays, so nobody is asked to read it again
    const version = before.version + 1;
    const now = new Date();
    await tx.poolingSettings.upsert({
      where: { id: true },
      create: { id: true, disclaimerHtml: html, version, updatedBy: ctx.actorId, updatedAt: now },
      update: { disclaimerHtml: html, version, updatedBy: ctx.actorId, updatedAt: now },
    });
    // The text is a legal document that can be long: the entry carries its version and whether it was the first, never the words.
    await auditLog(tx, {
      actor: ctx.actorId,
      action: "pooling_disclaimer_changed",
      entity: "pooling_settings",
      details: { version, first: before.disclaimerHtml === null },
      ip: ctx.ip,
    });
  });
  return settingsForAdmin();
}
