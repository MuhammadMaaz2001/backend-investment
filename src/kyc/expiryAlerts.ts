import { KycDocumentExpiryThreshold, Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { isoDay, todayUtc } from "../commissions/dates";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import type { NotificationEventType } from "../notifications/events";
import { COMPLIANCE_ROLES } from "./adminService";
import { COUNTS_FOR_EXPIRY_WHERE, expiryWindowEnd } from "./documentExpiry";

/**
 * KYC/KYB document expiry alerts, run once a day (jobs/paymentChecks.ts) and safe to run again at any time.
 *
 * A document counts when it is an identity or company document with an expiry date, not rejected, not superseded, on a case that is APPROVED, of an
 * account that is not closed. Two thresholds, each told ONCE per document (and expiry date: a corrected date is told again):
 *   - expiring_soon: the expiry date is after today and at most KYC_DOCUMENT_EXPIRY_ALERT_DAYS away;
 *   - expired: the expiry date is today or has passed. A document first seen already expired gets only this one.
 * The once-only record (kyc_document_expiry_alerts, unique index) is written in the same transaction as the notices, so a notice is never
 * sent twice and never lost. The investor gets a bell item per document (fixed copy, the case id alone); the compliance roles get ONE
 * summary per CASE per threshold per run, naming the count and the investor and linking to the case. Nothing here changes a KYC or
 * document status.
 *
 * The compliance queue's `documentsExpiring` filter uses the same categories and window (kyc/documentExpiry.ts).
 */

const EVENTS: Record<KycDocumentExpiryThreshold, { investor: NotificationEventType; admin: NotificationEventType }> = {
  expiring_soon: { investor: "kyc.document_expiring", admin: "kyc.documents_expiring" },
  expired: { investor: "kyc.document_expired", admin: "kyc.documents_expired" },
};

export interface DocumentExpiryPassResult {
  expiringSoon: number;
  expired: number;
}

interface Candidate {
  id: string;
  expiryDate: Date;
  kycId: string;
  userId: string;
  investorId: string;
  investorName: string;
  rfid: string | null;
}

export async function runDocumentExpiryPass(today: Date = todayUtc()): Promise<DocumentExpiryPassResult> {
  const rows = await prisma.kycDocument.findMany({
    where: {
      ...COUNTS_FOR_EXPIRY_WHERE,
      expiryDate: { not: null, lte: expiryWindowEnd(today) },
      kycProfile: { status: "approved", investor: { user: { status: { not: "closed" } } } },
    },
    select: { id: true, expiryDate: true, kycProfileId: true, kycProfile: { select: { investor: { select: { id: true, userId: true, fullName: true, investorRfid: true } } } } },
    orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
  });
  const candidates: Candidate[] = rows.map((r) => ({
    id: r.id,
    expiryDate: r.expiryDate!,
    kycId: r.kycProfileId,
    userId: r.kycProfile.investor.userId,
    investorId: r.kycProfile.investor.id,
    investorName: r.kycProfile.investor.fullName,
    rfid: r.kycProfile.investor.investorRfid,
  }));

  const todayKey = isoDay(today);
  const expired = candidates.filter((c) => isoDay(c.expiryDate) <= todayKey);
  const expiringSoon = candidates.filter((c) => isoDay(c.expiryDate) > todayKey);

  const notificationIds: string[] = [];
  const result: DocumentExpiryPassResult = { expiringSoon: 0, expired: 0 };
  for (const [threshold, group] of [["expiring_soon", expiringSoon], ["expired", expired]] as const) {
    if (group.length === 0) continue;
    const told = await alertThreshold(threshold, group);
    notificationIds.push(...told.notificationIds);
    if (threshold === "expired") result.expired = told.documents;
    else result.expiringSoon = told.documents;
  }
  await enqueueDispatch(notificationIds);
  return result;
}

async function alertThreshold(threshold: KycDocumentExpiryThreshold, group: Candidate[]): Promise<{ documents: number; notificationIds: string[] }> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const alertedAt = new Date();
    // The unique index decides which documents are new for this threshold: a document already told (by an earlier run, or one racing this
    // one) is skipped, and only the rows inserted here are told.
    const inserted = await tx.kycDocumentExpiryAlert.createManyAndReturn({
      data: group.map((c) => ({ kycDocumentId: c.id, threshold, expiryDate: c.expiryDate, alertedAt })),
      skipDuplicates: true,
      select: { kycDocumentId: true },
    });
    if (inserted.length === 0) return { documents: 0, notificationIds: [] };
    const fresh = new Set(inserted.map((r) => r.kycDocumentId));
    const told = group.filter((c) => fresh.has(c.id));

    const events = EVENTS[threshold];
    const notificationIds: string[] = [];
    // The investor: one bell item per document, the fixed copy and the case id, nothing else.
    for (const c of told) notificationIds.push(...(await notify(tx, { type: events.investor, userId: c.userId, payload: { kycId: c.kycId } })).notificationIds);

    // The compliance roles: one summary per case, linking to it (the case id, the count and the investor's name and RFID).
    const byCase = new Map<string, Candidate[]>();
    for (const c of told) byCase.set(c.kycId, [...(byCase.get(c.kycId) ?? []), c]);
    const complianceUserIds = await getUserIdsWithRoles(COMPLIANCE_ROLES, tx);
    for (const [kycId, docs] of byCase) {
      const admins = await notifyMany(tx, {
        type: events.admin,
        userIds: complianceUserIds,
        payload: { kycId, documentCount: docs.length, investorCount: 1, investors: [{ name: docs[0].investorName, rfid: docs[0].rfid }] },
      });
      notificationIds.push(...admins.notificationIds);
    }
    return { documents: told.length, notificationIds };
  });
}
