import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { announceBatch, generateMonthlyBatch, uniqueBatchReference, type BatchActor } from "../../src/statements/batches";
import { parseMonth } from "../../src/statements/monthly";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { createRealActivatedInvestment } from "./portfolio";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "./refunds";

/** Fixtures for the monthly statement batches (statements/batches.ts). */

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);
export const thisMonth = () => isoDay(new Date()).slice(0, 7);

/**
 * A monthly batch row for a month, made directly: the service refuses a month that has not ended, and the activations a test makes are dated today, so
 * the tests build the batch for the CURRENT month and call the same generation the job runs.
 */
export async function monthBatch(month: string = thisMonth()) {
  const period = parseMonth(month);
  const now = new Date();
  return prisma.statementBatch.create({
    data: { reference: await uniqueBatchReference(prisma, period.start, 1), kind: "monthly", periodStart: period.start, periodEnd: period.end, sequence: 1, status: "building", createdAt: now, updatedAt: now },
  });
}

/** An investor with one real, activated investment, so the month has cash entries and capital held. */
export async function activeInvestor(options: { fullName?: string; principal?: string } = {}) {
  const a = await createRealActivatedInvestment({ fullName: options.fullName ?? "Amara Okafor", principal: options.principal ?? "250000.00" });
  return { user: a.user, investorProfile: a.investorProfile, investment: a.investment };
}

/** A monthly batch built through the real generation, left `pending_approval` with the system's request pending. */
export async function builtBatch() {
  const batch = await monthBatch();
  await generateMonthlyBatch(batch.id);
  return prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

/** Forgets that the investors of a published batch were told (the triggers allow that stamp to be written once; a test must step round them to write it again). */
export async function forgetAnnouncements(batchId: string, onlyOne = false) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    if (onlyOne) await tx.$executeRaw`UPDATE statement_batch_items SET notified_at = NULL WHERE id = (SELECT id FROM statement_batch_items WHERE batch_id = ${batchId}::uuid ORDER BY id LIMIT 1)`;
    else await tx.$executeRaw`UPDATE statement_batch_items SET notified_at = NULL WHERE batch_id = ${batchId}::uuid`;
  });
}

export const pendingRequest = (batchId: string) => prisma.approvalRequest.findFirstOrThrow({ where: { entityType: "statement_batch", entityId: batchId, status: "pending" } });

/** Builds a batch, has an admin approve it, and tells the investors (the announce job's work). */
export async function publishedBatch() {
  const batch = await builtBatch();
  const approver = await createAdminWith(["admin"]);
  const res = await approveRequest(approver, (await pendingRequest(batch.id)).id);
  if (res.status !== 200) throw new Error(`approval failed: ${res.status} ${JSON.stringify(res.body)}`);
  await announceBatch(batch.id);
  return { batch: await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } }), approver };
}

export const documentsOf = (userId: string) => request(app).get("/documents").set(authHeaderFor(userId));
export const monthlyDocsOf = async (userId: string) => ((await documentsOf(userId)).body.documents as { kind: string; id: string; title: string }[]).filter((d) => d.kind === "monthly_statement");
export const downloadDoc = (userId: string, id: string) => request(app).get(`/documents/monthly_statement/${id}/download`).set(authHeaderFor(userId));

export const batchApi = {
  get: (admin: TestAdmin, id: string) => request(app).get(`/admin/statement-batches/${id}`).set(admin.headers),
  list: (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/statement-batches").query(query).set(admin.headers),
  items: (admin: TestAdmin, id: string, query: Record<string, string> = {}) => request(app).get(`/admin/statement-batches/${id}/items`).query(query).set(admin.headers),
  build: (admin: TestAdmin, month: string) => request(app).post("/admin/statement-batches").set(admin.headers).send({ month }),
  regenerate: (admin: TestAdmin, id: string, body: Record<string, unknown> = {}) => request(app).post(`/admin/statement-batches/${id}/regenerate`).set(admin.headers).send(body),
  exclude: (admin: TestAdmin, id: string, investorId: string, reason = "Waiting for their details to be corrected") => request(app).post(`/admin/statement-batches/${id}/exclude`).set(admin.headers).send({ investorId, reason }),
  reopen: (admin: TestAdmin, id: string) => request(app).post(`/admin/statement-batches/${id}/reopen`).set(admin.headers).send({}),
  raise: (admin: TestAdmin, id: string) => request(app).post(`/admin/statement-batches/${id}/raise`).set(admin.headers).send({}),
  discard: (admin: TestAdmin, id: string) => request(app).post(`/admin/statement-batches/${id}/discard`).set(admin.headers).send({}),
  followUp: (admin: TestAdmin, id: string) => request(app).post(`/admin/statement-batches/${id}/follow-up`).set(admin.headers).send({}),
  correct: (admin: TestAdmin, corrections: { statementId: string; reason: string }[]) => request(app).post("/admin/statement-batches/corrections").set(admin.headers).send({ corrections }),
  download: (admin: TestAdmin, id: string, itemId: string) => request(app).get(`/admin/statement-batches/${id}/items/${itemId}/download`).set(admin.headers),
};

/** The text of a stored statement PDF, as a reader would see it. */
export async function statementText(statementId: string): Promise<string> {
  const row = await prisma.statement.findUniqueOrThrow({ where: { id: statementId } });
  return (await extractPdfText(await getObjectBytes(row.fileKey))).join("\n");
}

export { approveRequest, createAdminWith, rejectRequest };
export type { BatchActor };
