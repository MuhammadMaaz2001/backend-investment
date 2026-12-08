import { normalizeRfidFilter } from "../investors/rfidFormat";
import { prisma } from "../lib/prisma";
import { maturityKindOf } from "../maturity/kind";
import { Prisma } from "../generated/prisma/client";
import { NotFoundError } from "../errors/AppError";
import type { ListInvestmentsAdminQueryInput } from "./adminSchema";
import { snapshotForRead } from "./service";
import { POOLABLE_STATUSES, poolStatusLabel } from "../pools/rules";
import { fundingShortfallView } from "./fundingGap";
import { activeRefundSummaries, overpaymentSummary, type ActiveRefundSummary, type OverpaymentSummary } from "../refunds/summary";
import { getPresignedGetUrl } from "../lib/s3";
import { auditLog } from "../lib/auditLog";
import { CATALOG_ROLES, S3_PRESIGN_EXPIRY_SECONDS } from "../config/constants";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";

// ==========================================================
// Admin-facing investment reads — see CLAUDE.md's admin-investments entry for the full design
// writeup. Read-only: nothing here ever calls .create/.update/.delete on anything — an admin
// looking at these screens changes no behaviour. Ledger detail for one of these investments is
// a SEPARATE route (GET /admin/ledger/transactions?sourceType=investment&sourceId=<id>, see
// src/ledger/adminService.ts) rather than nested under this module — see that file's header
// comment for why.
// ==========================================================

function shapeInvestorSummary(investor: { id: string; fullName: string; investorRfid: string | null; user: { email: string } }) {
  return { id: investor.id, fullName: investor.fullName, rfid: investor.investorRfid, email: investor.user.email };
}

function shapePackageSummary(pkg: { id: string; name: string; isDynamic: boolean; tenureYears: number | null }) {
  return { id: pkg.id, name: pkg.name, isDynamic: pkg.isDynamic, tenureYears: pkg.tenureYears };
}

/** Investments whose overpaid excess is set aside and has no refund in force — the ledger says it was
 * set aside, the refunds say nothing has been raised (a refund waiting on an approval that was
 * rejected counts as not raised, the same as everywhere else). Rare by nature, so a plain id list. */
async function investmentIdsWithExcessToRefund(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM investments i
    WHERE EXISTS (
      SELECT 1 FROM ledger_transactions t
      WHERE t.type = 'overpayment_routed_to_suspense' AND t.source_type = 'investment' AND t.source_id = i.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.investment_id = i.id AND r.source = 'overpayment' AND r.status NOT IN ('rejected', 'cancelled', 'returned')
        AND NOT (r.status = 'pending_approval' AND r.approval_request_id IN (SELECT id FROM approval_requests WHERE status = 'rejected'))
    )
  `;
  return rows.map((r) => r.id);
}

const LIST_INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } },
  package: { select: { id: true, name: true, isDynamic: true, tenureYears: true } },
  pool: { select: { id: true, internalRef: true } },
} satisfies Prisma.InvestmentInclude;

/** Every investment's signed-agreement completion date, batched — at most one COMPLETED
 * envelope per investment (a DB-level partial unique index, see EsignEnvelope's schema
 * comment), so this is a plain one-row-per-investment lookup, never a fan-out. */
async function batchSignedAt(investmentIds: string[]): Promise<Map<string, Date>> {
  if (investmentIds.length === 0) return new Map();
  const envelopes = await prisma.esignEnvelope.findMany({
    where: { investmentId: { in: investmentIds }, status: "completed" },
    select: { investmentId: true, completedDate: true },
  });
  const map = new Map<string, Date>();
  for (const e of envelopes) {
    if (e.investmentId && e.completedDate) map.set(e.investmentId, e.completedDate);
  }
  return map;
}

function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000));
}

function shapeListItem(row: Prisma.InvestmentGetPayload<{ include: typeof LIST_INCLUDE }>, signedAt: Date | undefined, now: Date) {
  return {
    id: row.id,
    investor: shapeInvestorSummary(row.investor),
    package: shapePackageSummary(row.package),
    principal: row.principal.toFixed(2),
    amountReceived: row.amountReceived ? row.amountReceived.toFixed(2) : null,
    currency: row.currency,
    status: row.status,
    maturityKind: maturityKindOf(row),
    internalRef: row.internalRef,
    paymentSentAt: row.paymentSentAt ? row.paymentSentAt.toISOString() : null,
    topUpSentAt: row.topUpSentAt ? row.topUpSentAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    signedAt: signedAt ? signedAt.toISOString() : null,
    daysWaiting: signedAt ? daysBetween(signedAt, now) : null,
    poolingAccepted: row.poolingAcceptedAt !== null,
    pool: row.pool ? { id: row.pool.id, internalRef: row.pool.internalRef } : null,
    statusLabel: poolStatusLabel(row),
  };
}

type InvestmentFilter = Pick<ListInvestmentsAdminQueryInput, "status" | "rfid" | "paymentDeclared" | "overpaymentToRefund" | "waitingOverDays" | "bankNotValidated"> &
  Partial<Pick<ListInvestmentsAdminQueryInput, "pool" | "poolId" | "packageId">>;

/** The one definition of what each filter of the investments list means. The list and the admin
 * dashboard's counts both build their `where` here, so a work-queue count can never disagree with the
 * list it links to. */
export async function buildInvestmentsAdminWhere(query: InvestmentFilter, now: Date = new Date()): Promise<Prisma.InvestmentWhereInput> {
  // paymentDeclared narrows to "the investor said they sent it and nothing has arrived yet" —
  // pending_funding with a payment declaration, or funding_shortfall with a top-up declaration —
  // the exact set an admin has to chase. Combined with an explicit status it is a plain AND.
  const overpaidIds = query.overpaymentToRefund ? await investmentIdsWithExcessToRefund() : null;
  const also: Prisma.InvestmentWhereInput[] = [];
  if (query.waitingOverDays !== undefined) {
    const cutoff = new Date(now.getTime() - query.waitingOverDays * 24 * 60 * 60 * 1000);
    also.push({ status: "pending_funding", esignEnvelopes: { some: { status: "completed", completedDate: { lt: cutoff } } } });
  }
  if (query.bankNotValidated) {
    also.push({ OR: [{ investingAccountId: null }, { investingAccount: { is: { validationStatus: { not: "validated" } } } }] });
  }
  if (query.pool === "unassigned") also.push({ poolingAcceptedAt: { not: null }, poolId: null, status: { in: POOLABLE_STATUSES } });
  if (query.pool === "assigned") also.push({ poolId: { not: null } });
  return {
    ...(overpaidIds ? { id: { in: overpaidIds } } : {}),
    ...(query.poolId ? { poolId: query.poolId } : {}),
    ...(query.packageId ? { packageId: query.packageId } : {}),
    ...(query.status ? { status: query.status } : {}),
    // An RFID that can't exist or belongs to nobody simply matches nothing.
    ...(query.rfid !== undefined ? { investor: { is: { investorRfid: normalizeRfidFilter(query.rfid) ?? "no-such-rfid" } } } : {}),
    ...(query.paymentDeclared ? {
          OR: [
            { status: "pending_funding", paymentSentAt: { not: null } },
            { status: "funding_shortfall", topUpSentAt: { not: null } },
          ],
        } : {}),
    ...(also.length ? { AND: also } : {}),
  };
}

export async function countInvestmentsAdmin(query: InvestmentFilter, now: Date = new Date()): Promise<number> {
  return prisma.investment.count({ where: await buildInvestmentsAdminWhere(query, now) });
}

/** Item 1 — every investment regardless of owner, filterable by status, paginated the way every
 * other admin list in this codebase is (payments/service.ts's listReconciliations, kyc/
 * adminService.ts's getQueue — page/pageSize, skip/take, a parallel count). */
export async function listInvestmentsAdmin(query: ListInvestmentsAdminQueryInput) {
  const now = new Date();
  const where = await buildInvestmentsAdminWhere(query, now);

  if (query.sort === "daysWaiting") {
    // Prisma can't order a parent by a one-to-many relation's field, so this sorts in two
    // steps: every matching id + its signedAt (one extra query, both bounded by the same
    // admin-only, paginated screen this already is), sorted and sliced in application code,
    // then the full rows for just that page fetched and re-ordered to match.
    const allIds = await prisma.investment.findMany({ where, select: { id: true } });
    const signedAtById = await batchSignedAt(allIds.map((r) => r.id));
    const sorted = allIds
      .map((r) => ({ id: r.id, signedAt: signedAtById.get(r.id) ?? null }))
      .sort((a, b) => {
        if (a.signedAt === null && b.signedAt === null) return 0;
        if (a.signedAt === null) return 1; // nulls last
        if (b.signedAt === null) return -1;
        return a.signedAt.getTime() - b.signedAt.getTime(); // oldest (longest waiting) first
      });
    const pageIds = sorted.slice((query.page - 1) * query.pageSize, query.page * query.pageSize).map((r) => r.id);
    const rows = pageIds.length > 0 ? await prisma.investment.findMany({ where: { id: { in: pageIds } }, include: LIST_INCLUDE }) : [];
    const rowById = new Map(rows.map((r) => [r.id, r]));

    return {
      investments: pageIds.map((id) => shapeListItem(rowById.get(id)!, signedAtById.get(id), now)),
      total: allIds.length,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  const [rows, total] = await Promise.all([
    prisma.investment.findMany({
      where,
      include: LIST_INCLUDE,
      // Longest-waiting declaration first when chasing; otherwise newest commitments first.
      orderBy: query.paymentDeclared
        ? [{ topUpSentAt: { sort: "asc", nulls: "last" } }, { paymentSentAt: "asc" }]
        : { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.investment.count({ where }),
  ]);

  const signedAtById = await batchSignedAt(rows.map((r) => r.id));

  return {
    investments: rows.map((row) => shapeListItem(row, signedAtById.get(row.id), now)),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

const DETAIL_INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } },
  package: { select: { id: true, name: true, isDynamic: true, tenureYears: true } },
  pool: { select: { id: true, internalRef: true, status: true, _count: { select: { members: true } } } },
  allocations: { include: { category: { select: { name: true } } } },
  // At most one PENDING and at most one COMPLETED envelope per investment (a DB-level partial
  // unique index — see EsignEnvelope's schema comment), so ordering by createdAt desc and
  // taking the first is always "the most relevant one": the completed envelope if signing
  // finished (it's the only completed row that can exist), otherwise whatever pending one
  // exists, otherwise none at all.
  esignEnvelopes: {
    orderBy: { createdAt: "desc" as const },
    take: 1,
    include: { recipients: true, template: { select: { id: true, name: true, displayName: true, version: true } } },
  },
} satisfies Prisma.InvestmentInclude;

type CountersignatureSummary = { uploadedAt: string; uploadedBy: ActorRef | null };

/** Whether a countersigned copy is recorded, and when and by whom - never the file or a link, so reading it is not an open and is not
 * audited. Only the roles that may open the copy (the e-sign admin routes' CATALOG_ROLES) are told; everyone else gets null. */
async function countersignatureSummary(investmentId: string, viewerRoles: readonly string[]): Promise<CountersignatureSummary | null> {
  if (!viewerRoles.some((r) => (CATALOG_ROLES as readonly string[]).includes(r))) return null;
  const doc = await prisma.document.findFirst({ where: { investmentId, type: "agreement" }, select: { createdAt: true, uploadedBy: true } });
  if (!doc) return null;
  const actors = await resolveActors(prisma, [doc.uploadedBy]);
  return { uploadedAt: doc.createdAt.toISOString(), uploadedBy: actorOf(doc.uploadedBy, actors) };
}

function shapeDetail(
  row: Prisma.InvestmentGetPayload<{ include: typeof DETAIL_INCLUDE }>,
  refund: ActiveRefundSummary | null,
  overpayment: OverpaymentSummary | null,
  countersignature: CountersignatureSummary | null,
  pendingManualPayment: PendingManualPayment | null,
) {
  const envelope = row.esignEnvelopes[0] ?? null;

  return {
    id: row.id,
    investor: shapeInvestorSummary(row.investor),
    package: shapePackageSummary(row.package),
    agentId: row.agentId,
    principal: row.principal.toFixed(2),
    amountReceived: row.amountReceived ? row.amountReceived.toFixed(2) : null,
    shortfall: row.amountReceived === null ? null : row.principal.minus(row.amountReceived).toFixed(2),
    fundingShortfall:
      row.status === "funding_shortfall" && row.amountReceived !== null ? fundingShortfallView(row.principal, row.amountReceived) : null,
    currency: row.currency,
    payoutFrequency: row.payoutFrequency,
    chosenTenureYears: row.chosenTenureYears,
    internalRef: row.internalRef,
    status: row.status,
    statusLabel: poolStatusLabel(row),
    // Pooled investments: whether the investor accepted pooling, the text they accepted, and the pool the investment is in.
    poolingAccepted: row.poolingAcceptedAt !== null,
    poolingAcceptedAt: row.poolingAcceptedAt ? row.poolingAcceptedAt.toISOString() : null,
    poolingAcceptedText: row.poolingAcceptedText,
    pool: row.pool ? { id: row.pool.id, internalRef: row.pool.internalRef, status: row.pool.status, memberCount: row.pool._count.members } : null,
    maturityKind: maturityKindOf(row),
    paymentSentAt: row.paymentSentAt ? row.paymentSentAt.toISOString() : null,
    topUpSentAt: row.topUpSentAt ? row.topUpSentAt.toISOString() : null,
    professionalDeclarationAccepted: row.professionalDeclarationAccepted,
    professionalDeclarationAcceptedAt: row.professionalDeclarationAcceptedAt
      ? row.professionalDeclarationAcceptedAt.toISOString()
      : null,
    disclaimerAcceptedText: row.disclaimerAcceptedText,
    disclaimerAcceptedAt: row.disclaimerAcceptedAt ? row.disclaimerAcceptedAt.toISOString() : null,
    // The same read the investor gets, so both audiences see one shape (a stray stored currency is
    // stripped here too — see snapshotForRead).
    agreementPartySnapshot: snapshotForRead(row.agreementPartySnapshot),
    startDate: row.startDate ? row.startDate.toISOString() : null,
    maturityDate: row.maturityDate ? row.maturityDate.toISOString() : null,
    // The date the signed agreement named, kept when an early exit moved `maturityDate` to the exit date; null for an investment whose date never moved. Read only.
    originalMaturityDate: row.originalMaturityDate ? row.originalMaturityDate.toISOString() : null,
    lockInEnd: row.lockInEnd ? row.lockInEnd.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    // The refund in force for this investment's funded payment, if any (rejected and cancelled
    // ones are not shown). Full detail: GET /admin/refunds/{id}.
    refund,
    // A payment recorded by hand that waits for its second administrator (payments/manualPayIn.ts), so the panel does not offer the action again.
    pendingManualPayment,
    // What became of the excess of an overpayment, computed from the ledger and the refund — nothing
    // about the investment itself changes when the excess is returned.
    overpayment,
    allocations: row.allocations.map((a) => ({
      categoryId: a.categoryId,
      categoryName: a.category.name,
      weight: a.weight.toFixed(4),
    })),
    esignEnvelope: envelope
      ? {
          id: envelope.id,
          status: envelope.status,
          completedDate: envelope.completedDate ? envelope.completedDate.toISOString() : null,
          documentHash: envelope.documentHash,
          // The agreement version the envelope is pinned to (the signing certificate no longer prints it).
          template: envelope.template,
          countersignature,
          createdAt: envelope.createdAt.toISOString(),
          recipients: envelope.recipients.map((r) => ({
            id: r.id,
            role: r.role,
            userId: r.userId,
            email: r.email,
            displayName: r.displayName,
            status: r.status,
            signedDate: r.signedDate ? r.signedDate.toISOString() : null,
          })),
        }
      : null,
  };
}

/** Item 2 — everything the list has, plus terms, the agreement/signing record, the funding
 * reference (internalRef, already on every row), the dates once active, and the allocation
 * snapshot. Not ownership-scoped to any one caller (unlike investments/service.ts's
 * findOwnInvestmentOrThrow) — an admin may look up any investment by id, a genuine 404 (not the
 * anti-enumeration 404 the investor-facing read uses) when it simply doesn't exist. */
export interface PendingManualPayment {
  requestId: string;
  amount: string;
  receivedOn: string;
  raisedBy: ActorRef | null;
}

/** The pending `investment:record_manual_payment` request for this investment, if any: its figures and who raised it (never the account or the note). */
async function pendingManualPaymentOf(investmentId: string): Promise<PendingManualPayment | null> {
  const request = await prisma.approvalRequest.findFirst({
    where: { entityType: "investment", entityId: investmentId, action: "record_manual_payment", status: "pending" },
    orderBy: { createdAt: "desc" },
    select: { id: true, maker: true, payload: true },
  });
  if (!request) return null;
  const payload = (request.payload ?? {}) as { amount?: unknown; receivedOn?: unknown };
  const actors = await resolveActors(prisma, [request.maker]);
  return {
    requestId: request.id,
    amount: typeof payload.amount === "string" ? payload.amount : "0.00",
    receivedOn: typeof payload.receivedOn === "string" ? payload.receivedOn : "",
    raisedBy: actorOf(request.maker, actors),
  };
}

export async function getInvestmentAdmin(investmentId: string, viewerRoles: readonly string[]) {
  const row = await prisma.investment.findUnique({ where: { id: investmentId }, include: DETAIL_INCLUDE });
  if (!row) throw new NotFoundError("Investment");
  const refunds = await activeRefundSummaries("investment", [row.id]);
  const countersignature = row.esignEnvelopes.length > 0 ? await countersignatureSummary(row.id, viewerRoles) : null;
  return { investment: shapeDetail(row, refunds.get(row.id) ?? null, await overpaymentSummary(row.id), countersignature, await pendingManualPaymentOf(row.id)) };
}

/**
 * A short-lived link to the SIGNED agreement PDF for an investment - what an admin handling a
 * dispute needs (the investor's own download route is scoped to the investor). The signed
 * document holds the parties' identity numbers and bank details, so opening it is limited to the
 * roles that can already read the same data on the investment detail (PAYMENTS_ADMIN_ROLES, at the
 * router) and every open is written to the audit log with who and from where. 404 when no signed
 * agreement exists (signing never finished): there is nothing to open.
 */
export async function getSignedAgreementDownloadUrl(adminId: string, investmentId: string, meta: { ip?: string | null } = {}) {
  const investment = await prisma.investment.findUnique({ where: { id: investmentId }, select: { id: true } });
  if (!investment) throw new NotFoundError("Investment");

  const envelope = await prisma.esignEnvelope.findFirst({ where: { investmentId, status: "completed" }, orderBy: { completedDate: "desc" } });
  if (!envelope || !envelope.finalPdfUrl) throw new NotFoundError("Signed agreement");

  const url = await getPresignedGetUrl(envelope.finalPdfUrl, S3_PRESIGN_EXPIRY_SECONDS);
  await auditLog(prisma, {
    actor: adminId,
    action: "signed_agreement_opened",
    entity: "investment",
    entityId: investmentId,
    details: { envelopeId: envelope.id, documentHash: envelope.documentHash },
    ip: meta.ip ?? undefined,
  });
  return { url, envelopeId: envelope.id, documentHash: envelope.documentHash, signedAt: envelope.completedDate ? envelope.completedDate.toISOString() : null };
}
