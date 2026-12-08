import { describe, expect, it, vi } from "vitest";
import * as monthly from "../../src/statements/monthly";
import { UnsupportedCharactersError } from "../../src/errors/AppError";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject } from "../../src/lib/s3";
import { SYSTEM_ACTOR_ID } from "../../src/config/constants";
import { announceBatch, createMonthlyBatch, findBatchesToAnnounce, findBatchesToBuild, generateMonthlyBatch, settleRejectedBatches } from "../../src/statements/batches";
import { previousMonth } from "../../src/statements/monthly";
import { runMonthlyBuild, runStatementBatchesSweep } from "../../src/jobs/statementBatches";
import { authHeaderFor, bareAuthHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createAgent } from "../factories/agents";
import {
  activeInvestor,
  approveRequest,
  batchApi,
  builtBatch,
  createAdminWith,
  documentsOf,
  forgetAnnouncements,
  downloadDoc,
  monthBatch,
  monthlyDocsOf,
  pendingRequest,
  publishedBatch,
  rejectRequest,
  statementText,
  thisMonth,
} from "../factories/statements";

// Monthly statements (Slice 7.5): built from ledger postings by the same engine as the account statement, put before ONE approver (admin or super admin,
// raised by the system), visible and emailed only after that approval, changeable only before it, and corrected afterwards by a new version.

/** Makes one investor's statement fail to render the way a detail it cannot print would (a name in an unsupported script is printed as a placeholder, so it does not). */
function failRenderFor(investorId: string) {
  const original = monthly.renderMonthlyStatement;
  return vi.spyOn(monthly, "renderMonthlyStatement").mockImplementation(async (id, ...rest) => {
    if (id === investorId) throw new UnsupportedCharactersError("A detail cannot be printed.", { fields: ["Name"] });
    return original(id, ...rest);
  });
}

const notices = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { channel: "asc" } });

describe("what a monthly statement says", () => {
  it("is the account statement's engine over the month, with the capital held at month end, the RFID and no word about returns", async () => {
    const a = await activeInvestor({ fullName: "Amara Okafor", principal: "250000.00" });
    await createUser(); // an investor with nothing to report gets no statement
    const batch = await builtBatch();

    const items = await prisma.statementBatchItem.findMany({ where: { batchId: batch.id }, include: { statement: true } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ investorId: a.investorProfile.id, status: "generated" });
    expect(items[0].statement).toMatchObject({ kind: "monthly", batchId: batch.id, version: 1, supersedesId: null });
    expect(items[0].statement!.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const text = await statementText(items[0].statementId!);
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id } });
    expect(text).toContain("Monthly Statement");
    expect(text).not.toContain("(Corrected)");
    expect(text).toContain("Amara Okafor");
    expect(text).toContain(profile.investorRfid!);
    expect(text).toContain("Deposit received");
    expect(text).toContain("Capital held with the company at");
    expect(text).toContain("USD 250,000.00");
    expect(text).not.toMatch(/accrued|buffer|advance|company share/i);
  });

  it("covers only its own month: an entry dated in the month before is not in it, and the capital held counts everything up to the month's end", async () => {
    const a = await activeInvestor({ principal: "100000.00" });
    const batch = await monthBatch();
    // Move the deposit and the activation to the last day of the month before this one (the ledger refuses edits, as the reset does).
    const lastDayBefore = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 0, 12));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE ledger_transactions SET transaction_date = ${lastDayBefore} WHERE source_type = 'investment' AND source_id = ${a.investment.id}::uuid`;
    });
    await generateMonthlyBatch(batch.id);
    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id, investorId: a.investorProfile.id } });
    const text = await statementText(item.statementId!);
    expect(text).not.toContain("Deposit received"); // dated last month
    expect(text).toContain("Capital held with the company at");
    expect(text).toContain("USD 100,000.00"); // but the capital is still held
  });
});

describe("approval, and publishing only after it", () => {
  it("the system raises ONE request for a finished batch; until an admin approves it the investor sees nothing and hears nothing", async () => {
    const a = await activeInvestor();
    const batch = await builtBatch();
    expect(batch.status).toBe("pending_approval");
    const req = await pendingRequest(batch.id);
    expect(req).toMatchObject({ entityType: "statement_batch", action: "publish", maker: SYSTEM_ACTOR_ID });
    expect(await prisma.approvalRequest.count({ where: { entityType: "statement_batch" } })).toBe(1);

    // Not in the investor's documents, not downloadable by id, no bell, no email.
    const statementId = (await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id } })).statementId!;
    expect(await monthlyDocsOf(a.user.id)).toEqual([]);
    expect((await downloadDoc(a.user.id, statementId)).status).toBe(404);
    expect(await prisma.notification.count({ where: { userId: a.user.id, type: { startsWith: "investor.monthly_statement" } } })).toBe(0);
    await announceBatch(batch.id); // not published: tells nobody
    expect(await prisma.notification.count({ where: { userId: a.user.id, type: { startsWith: "investor.monthly_statement" } } })).toBe(0);
  });

  it("one admin's approval publishes it: the statement appears in Documents, is downloadable, and the bell and the email go out once", async () => {
    const a = await activeInvestor();
    const b = await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    expect((await approveRequest(admin, (await pendingRequest(batch.id)).id)).status).toBe(200);
    const published = await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(published.status).toBe("approved");
    expect(published.publishedAt).not.toBeNull();

    const docs = await monthlyDocsOf(a.user.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe("Monthly statement");
    const link = await downloadDoc(a.user.id, docs[0].id);
    expect(link.status).toBe(200);
    expect(link.body.filename).toBe(`Investment-Portal-monthly-statement-${thisMonth()}.pdf`);
    const bytes = Buffer.from(await (await fetch(link.body.url)).arrayBuffer());
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    // Another investor's statement id is a 404, never a 403.
    expect((await downloadDoc(b.user.id, docs[0].id)).status).toBe(404);

    expect(await announceBatch(batch.id)).toBe(2);
    expect(await announceBatch(batch.id)).toBe(0); // exactly once
    for (const who of [a, b]) {
      const rows = await notices(who.user.id, "investor.monthly_statement_ready");
      expect(rows.map((r) => r.channel)).toEqual(["email", "in_app"]);
    }
    const bell = await request(app).get("/notifications").set(authHeaderFor(a.user.id));
    expect(bell.body.items?.[0] ?? bell.body.notifications?.[0]).toMatchObject({ type: "investor.monthly_statement_ready", link: { type: "statement", id: docs[0].id } });
  });

  it("two announcements at the same moment still tell each investor once", async () => {
    const a = await activeInvestor();
    const { batch } = await publishedBatch();
    await forgetAnnouncements(batch.id);
    await prisma.notification.deleteMany({ where: { userId: a.user.id } });
    await Promise.all([announceBatch(batch.id), announceBatch(batch.id)]);
    expect(await notices(a.user.id, "investor.monthly_statement_ready")).toHaveLength(2); // the bell and the email
  });

  it("one approver is enough, and it is never the maker: admin and super admin approve (the super admin with no step-up code, no money moves); finance, compliance, investor and agent cannot", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const id = (await pendingRequest(batch.id)).id;
    for (const role of ["finance_admin", "compliance_admin"]) expect((await approveRequest(await createAdminWith([role]), id)).status, role).toBe(403);
    const { user } = await createUser();
    expect((await request(app).post(`/admin/approvals/${id}/approve`).set(authHeaderFor(user.id)).send({})).status).toBe(403);
    expect((await request(app).post(`/admin/approvals/${id}/approve`).set((await createAgent()).headers).send({})).status).toBe(403);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("pending_approval");

    const { user: superUser } = await (await import("../factories/users")).createAdmin({ roles: ["super_admin"] });
    const bare = bareAuthHeaderFor(superUser.id, { roles: ["super_admin"] });
    const res = await request(app).post(`/admin/approvals/${id}/approve`).set(bare).send({});
    expect(res.status).toBe(200);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("approved");
  });

  it("the finance admin and admin can read the batch; the approvers see its counts in the approval; it is audited by ids only", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const approver = await createAdminWith(["admin"]);
    const detail = await request(app).get(`/admin/approvals/${(await pendingRequest(batch.id)).id}`).set(approver.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.description).toMatchObject({ reference: batch.reference, kind: "monthly", series: "monthly", month: thisMonth(), week: null, periodStart: `${thisMonth()}-01`, counts: { generated: 1, failed: 0, excluded: 0 } });
    const audits = await prisma.auditLog.findMany({ where: { entity: "statement_batch", entityId: batch.id } });
    expect(audits.map((x) => x.action)).toEqual(expect.arrayContaining(["statement_batch_raised"]));
    expect(JSON.stringify(audits)).not.toContain("Amara");
  });
});

describe("changing a batch only before it is approved", () => {
  it("while it waits for approval nothing can be regenerated, left out or discarded; reopening takes the request back, and the old request can no longer be approved", async () => {
    const a = await activeInvestor();
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.regenerate(admin, batch.id, { investorId: a.investorProfile.id })).status).toBe(409);
    expect((await batchApi.regenerate(admin, batch.id)).status).toBe(409);
    expect((await batchApi.exclude(admin, batch.id, a.investorProfile.id)).status).toBe(409);
    expect((await batchApi.discard(admin, batch.id)).status).toBe(409);

    const request1 = await pendingRequest(batch.id);
    expect((await batchApi.reopen(admin, batch.id)).status).toBe(200);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("building");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: request1.id } })).status).toBe("withdrawn");
    expect((await approveRequest(await createAdminWith(["admin"]), request1.id)).status).toBeGreaterThanOrEqual(400);
  });

  it("regenerating one investor replaces their statement (the old file and row are gone) and the batch is raised again with a new request", async () => {
    const a = await activeInvestor();
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    const before = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id }, include: { statement: true } });
    await batchApi.reopen(admin, batch.id);
    const res = await batchApi.regenerate(admin, batch.id, { investorId: a.investorProfile.id });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("generated");
    const after = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id }, include: { statement: true } });
    expect(after.statementId).not.toBe(before.statementId);
    expect(await prisma.statement.count({ where: { id: before.statementId! } })).toBe(0);
    expect(await headObject(before.statement!.fileKey)).toBeNull();
    expect(await headObject(after.statement!.fileKey)).not.toBeNull();

    expect((await batchApi.raise(admin, batch.id)).status).toBe(200);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("pending_approval");
    const fresh = await pendingRequest(batch.id);
    expect((await approveRequest(await createAdminWith(["admin"]), fresh.id)).status).toBe(200);
  });

  it("regenerating the whole batch starts again (a new generation) and raising it before it has been rebuilt is refused", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    await batchApi.reopen(admin, batch.id);
    const res = await batchApi.regenerate(admin, batch.id);
    expect(res.status).toBe(202);
    expect(res.body.batch).toMatchObject({ status: "building", generation: 2, stillBuilding: true });
    expect(await prisma.statementBatchItem.count({ where: { batchId: batch.id } })).toBe(0);
    expect((await batchApi.raise(admin, batch.id)).status).toBe(409);
    await generateMonthlyBatch(batch.id);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("pending_approval");
  });

  it("a rejection sends the batch back to be fixed: it can be regenerated and raised again; the rejected request stays rejected", async () => {
    const a = await activeInvestor();
    const batch = await builtBatch();
    const first = await pendingRequest(batch.id);
    expect((await rejectRequest(await createAdminWith(["admin"]), first.id)).status).toBe(200);
    await settleRejectedBatches();
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("rejected");
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.regenerate(admin, batch.id, { investorId: a.investorProfile.id })).status).toBe(200);
    expect((await batchApi.raise(admin, batch.id)).status).toBe(200);
    const second = await pendingRequest(batch.id);
    expect(second.id).not.toBe(first.id);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("rejected");
  });

  it("after approval nothing can be changed, by the API or by the database: no regenerating, reopening, leaving out or discarding; triggers refuse an edit or a delete", async () => {
    const a = await activeInvestor();
    const { batch } = await publishedBatch();
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.regenerate(admin, batch.id, { investorId: a.investorProfile.id })).status).toBe(409);
    expect((await batchApi.regenerate(admin, batch.id)).status).toBe(409);
    expect((await batchApi.reopen(admin, batch.id)).status).toBe(409);
    expect((await batchApi.exclude(admin, batch.id, a.investorProfile.id)).status).toBe(409);
    expect((await batchApi.discard(admin, batch.id)).status).toBe(409);
    expect((await batchApi.raise(admin, batch.id)).status).toBe(409);

    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id } });
    await expect(prisma.statementBatchItem.update({ where: { id: item.id }, data: { status: "failed", errorCode: "X", statementId: null } })).rejects.toThrow();
    await expect(prisma.statementBatchItem.delete({ where: { id: item.id } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.statement.delete({ where: { id: item.statementId! } })).rejects.toThrow(/cannot be deleted/);
    await expect(prisma.statement.update({ where: { id: item.statementId! }, data: { version: 2 } })).rejects.toThrow(/never changed/);
    await expect(prisma.statementBatch.update({ where: { id: batch.id }, data: { generation: 9 } })).rejects.toThrow(/never changed/);
    await expect(prisma.statementBatch.delete({ where: { id: batch.id } })).rejects.toThrow(/never deleted/);
  });

  it("a discarded batch is gone (its files too) and the month can be built again", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    await batchApi.reopen(admin, batch.id);
    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id }, include: { statement: true } });
    expect((await batchApi.discard(admin, batch.id)).status).toBe(200);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("discarded");
    expect(await prisma.statementBatchItem.count({ where: { batchId: batch.id } })).toBe(0);
    expect(await headObject(item.statement!.fileKey)).toBeNull();
    await expect(prisma.statementBatch.update({ where: { id: batch.id }, data: { generation: 3 } })).rejects.toThrow();
    // The live-batch index ignores a discarded batch.
    expect((await monthBatch()).status).toBe("building");
  });
});

describe("statements that failed, and investors left out: the follow-up batch", () => {
  it("the rest are approved and published; the failed one is listed with a plain message, then issued in a small follow-up batch once fixed", async () => {
    const ok = await activeInvestor({ fullName: "Amara Okafor" });
    const bad = await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const spy = failRenderFor(bad.investorProfile.id);
    const batch = await builtBatch();
    spy.mockRestore();
    expect(batch.status).toBe("pending_approval");

    const admin = await createAdminWith(["admin"]);
    const list = await batchApi.items(admin, batch.id);
    const failed = list.body.items.find((i: { status: string }) => i.status === "failed");
    expect(failed.error).toMatchObject({ code: "UNSUPPORTED_CHARACTERS" });
    expect(failed.error.message).toMatch(/characters a statement cannot print/);
    const detail = await request(app).get(`/admin/approvals/${(await pendingRequest(batch.id)).id}`).set(admin.headers);
    expect(detail.body.description.counts).toEqual({ generated: 1, failed: 1, excluded: 0 });
    expect(detail.body.description.failed).toHaveLength(1);

    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(batch.id)).id)).status).toBe(200);
    await announceBatch(batch.id);
    expect((await monthlyDocsOf(ok.user.id))).toHaveLength(1);
    expect(await monthlyDocsOf(bad.user.id)).toEqual([]);
    expect(await notices(bad.user.id, "investor.monthly_statement_ready")).toHaveLength(0);

    // Once the problem is fixed (the spy is gone), issue theirs in a follow-up batch of its own.
    const follow = await batchApi.followUp(admin, batch.id);
    expect(follow.status).toBe(201);
    expect(follow.body.batch).toMatchObject({ kind: "follow_up", sequence: 2, status: "pending_approval", counts: { generated: 1, failed: 0, excluded: 0 }, followsBatch: { id: batch.id } });
    expect((await batchApi.followUp(admin, batch.id)).status).toBe(409); // one is already being prepared
    expect(await monthlyDocsOf(bad.user.id)).toEqual([]); // still unpublished

    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(follow.body.batch.id)).id)).status).toBe(200);
    await announceBatch(follow.body.batch.id);
    expect(await monthlyDocsOf(bad.user.id)).toHaveLength(1);
    expect(await notices(bad.user.id, "investor.monthly_statement_ready")).toHaveLength(2);
    expect(await notices(ok.user.id, "investor.monthly_statement_ready")).toHaveLength(2); // not told again
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("approved");
    expect((await batchApi.followUp(admin, batch.id)).status).toBe(409); // nobody is left out any more
  });

  it("an investor left out by an admin (with a reason) is not in the batch, and goes in the follow-up", async () => {
    const a = await activeInvestor();
    const b = await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const batch = await builtBatch();
    const admin = await createAdminWith(["admin"]);
    await batchApi.reopen(admin, batch.id);
    expect((await batchApi.exclude(admin, batch.id, b.investorProfile.id, "ab")).status).toBe(422); // a reason in words
    expect((await batchApi.exclude(admin, batch.id, b.investorProfile.id, "Their address is being corrected")).status).toBe(200);
    expect((await batchApi.raise(admin, batch.id)).status).toBe(200);
    await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(batch.id)).id);
    await announceBatch(batch.id);
    expect(await monthlyDocsOf(b.user.id)).toEqual([]);
    expect(await monthlyDocsOf(a.user.id)).toHaveLength(1);
    const follow = await batchApi.followUp(admin, batch.id);
    expect(follow.body.batch.counts).toEqual({ generated: 1, failed: 0, excluded: 0 });
  });

  it("a batch in which no statement could be made cannot be approved: it goes back to be fixed", async () => {
    const bad = await activeInvestor();
    const spy = failRenderFor(bad.investorProfile.id);
    const batch = await builtBatch();
    spy.mockRestore();
    expect(batch.status).toBe("rejected");
    expect(await prisma.approvalRequest.count({ where: { entityType: "statement_batch" } })).toBe(0);
    expect((await batchApi.raise(await createAdminWith(["admin"]), batch.id)).status).toBe(409);
  });
});

describe("a corrected statement", () => {
  it("is a new version marked Corrected, approved the same way, shown in Documents in place of the original, emailed, with the original and its reason kept", async () => {
    const a = await activeInvestor({ fullName: "Amara Okafor" });
    const { batch } = await publishedBatch();
    const v1 = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id } });
    const admin = await createAdminWith(["admin"]);
    const reason = "Capital held was shown without a refund that left that month";

    const made = await batchApi.correct(admin, [{ statementId: v1.id, reason }]);
    expect(made.status).toBe(201);
    expect(made.body.batch).toMatchObject({ kind: "correction", sequence: 2, status: "pending_approval", counts: { generated: 1, failed: 0, excluded: 0 } });
    const v2 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: v1.id } });
    expect(v2).toMatchObject({ version: 2, kind: "monthly", investorId: a.investorProfile.id });

    // The text says so on its face; the reason a person gave is nowhere on it.
    const text = await statementText(v2.id);
    expect(text).toContain("Monthly Statement (Corrected)");
    expect(text).toContain("Corrected statement (version 2)");
    expect(text).toContain("It replaces the one issued on");
    expect(text).not.toContain(reason);

    // Until approved the investor still sees the original only.
    let docs = await monthlyDocsOf(a.user.id);
    expect(docs.map((d) => d.id)).toEqual([v1.id]);

    const approver = await createAdminWith(["admin"]);
    const req = await pendingRequest(made.body.batch.id);
    const detail = await request(app).get(`/admin/approvals/${req.id}`).set(approver.headers);
    expect(detail.body.description.corrections).toEqual([expect.objectContaining({ investorName: "Amara Okafor", newVersion: 2, reason })]);
    expect((await approveRequest(approver, req.id)).status).toBe(200);
    await announceBatch(made.body.batch.id);

    docs = await monthlyDocsOf(a.user.id);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ id: v2.id, title: "Monthly statement (corrected)" });
    expect((await downloadDoc(a.user.id, v2.id)).body.filename).toBe(`Investment-Portal-monthly-statement-${thisMonth()}-corrected.pdf`);
    expect((await downloadDoc(a.user.id, v1.id)).status).toBe(404); // replaced: no longer the investor's to open
    const corrected = await notices(a.user.id, "investor.monthly_statement_corrected");
    expect(corrected.map((n) => n.channel)).toEqual(["email", "in_app"]);
    expect(await notices(a.user.id, "investor.monthly_statement_ready")).toHaveLength(2); // the first one, not repeated

    // The original is kept, whole, and an admin can still open it.
    expect(await prisma.statement.findUnique({ where: { id: v1.id } })).not.toBeNull();
    expect(await headObject(v1.fileKey)).not.toBeNull();
    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { statementId: v1.id } });
    expect((await batchApi.download(admin, batch.id, item.id)).status).toBe(200);
  });

  it("is refused for a statement that is not published, not monthly, already corrected, named twice, or with no reason in words; a correction is itself corrected by a newer version", async () => {
    await activeInvestor();
    const pending = await builtBatch();
    const draft = await prisma.statement.findFirstOrThrow({ where: { batchId: pending.id } });
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.correct(admin, [{ statementId: draft.id, reason: "Not published yet" }])).status).toBe(409);
    await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(pending.id)).id);

    expect((await batchApi.correct(admin, [])).status).toBe(422);
    expect((await batchApi.correct(admin, [{ statementId: draft.id, reason: "x" }])).status).toBe(422);
    expect((await batchApi.correct(admin, [{ statementId: draft.id, reason: "Twice a" }, { statementId: draft.id, reason: "Twice b" }])).status).toBe(422);
    expect((await batchApi.correct(admin, [{ statementId: "00000000-0000-4000-8000-000000000000", reason: "Does not exist" }])).status).toBe(404);

    const first = await batchApi.correct(admin, [{ statementId: draft.id, reason: "First correction" }]);
    expect(first.status).toBe(201);
    expect((await batchApi.correct(admin, [{ statementId: draft.id, reason: "Another one" }])).status).toBe(409); // already being corrected
    await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(first.body.batch.id)).id);
    expect((await batchApi.correct(admin, [{ statementId: draft.id, reason: "Another one" }])).status).toBe(409); // corrected: correct the newer one
    const v2 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: draft.id } });
    const second = await batchApi.correct(admin, [{ statementId: v2.id, reason: "Second correction" }]);
    expect(second.status).toBe(201);
    expect((await prisma.statement.findFirstOrThrow({ where: { supersedesId: v2.id } })).version).toBe(3);
  });

  it("a payout advice or an account statement can never be corrected through this", async () => {
    const a = await activeInvestor();
    const stmt = await prisma.statement.create({ data: { investorId: a.investorProfile.id, kind: "transaction_ledger", periodStart: new Date("2026-01-01T00:00:00Z"), periodEnd: new Date("2026-01-31T00:00:00Z"), fileKey: "statements/x.pdf", contentHash: "0".repeat(64), generatedAt: new Date() } });
    const res = await batchApi.correct(await createAdminWith(["admin"]), [{ statementId: stmt.id, reason: "Trying it on" }]);
    expect(res.status).toBe(409);
  });
});

describe("the month, the monthly job and the sweep", () => {
  it("builds only a month that is over, once, and the monthly job makes the previous month's batch and does nothing the second time", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await batchApi.build(admin, thisMonth())).status).toBe(422); // not over yet
    expect((await batchApi.build(admin, "2026-13")).status).toBe(422);
    await expect(createMonthlyBatch(null, "nope")).rejects.toThrow();

    const first = await runMonthlyBuild(new Date());
    expect(first.batchId).not.toBeNull();
    const second = await runMonthlyBuild(new Date());
    expect(second.batchId).toBe(first.batchId);
    expect(await prisma.statementBatch.count({ where: { kind: "monthly" } })).toBe(1);
    const batch = await prisma.statementBatch.findUniqueOrThrow({ where: { id: first.batchId! } });
    expect(batch).toMatchObject({ kind: "monthly", sequence: 1, status: "building", builtBy: null });
    expect(batch.reference).toBe(`SB-${previousMonth(new Date()).replace("-", "")}-1`);
    expect((await batchApi.build(admin, previousMonth(new Date()))).status).toBe(409);
  });

  it("an empty month finishes as a batch with nothing to approve (rejected, so it can be discarded), with no approval raised", async () => {
    const batch = await createMonthlyBatch(null, previousMonth(new Date()));
    expect(await generateMonthlyBatch(batch.id)).toBe("finished");
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("rejected");
    expect(await prisma.approvalRequest.count({ where: { entityType: "statement_batch" } })).toBe(0);
  });

  it("the sweep finds a build that stopped and an announcement that stopped, and a rerun of the build carries on", async () => {
    await activeInvestor();
    await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const batch = await monthBatch();
    expect((await findBatchesToBuild()).map((b) => b.id)).toEqual([batch.id]);
    await runStatementBatchesSweep(); // queues; nothing throws
    await generateMonthlyBatch(batch.id);
    expect(await findBatchesToBuild()).toEqual([]);
    expect(await generateMonthlyBatch(batch.id)).toBe("skipped"); // already built

    const { batch: published } = await publishedBatchFrom(batch.id);
    expect(await findBatchesToAnnounce()).toEqual([]);
    await forgetAnnouncements(published.id, true);
    expect(await findBatchesToAnnounce()).toEqual([published.id]);
  });

  it("a build that stopped part-way resumes with the investors that have no statement yet", async () => {
    const a = await activeInvestor();
    await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const batch = await monthBatch();
    const { generateItem } = await import("../../src/statements/batches");
    expect(await generateItem(batch.id, a.investorProfile.id)).toBe("generated");
    expect(await generateItem(batch.id, a.investorProfile.id)).toBe("exists");
    expect(await prisma.statement.count()).toBe(1); // the repeat left no second file or row
    expect(await generateMonthlyBatch(batch.id)).toBe("finished");
    expect(await prisma.statementBatchItem.count({ where: { batchId: batch.id } })).toBe(2);
    expect(await prisma.statement.count()).toBe(2);
  });
});

async function publishedBatchFrom(batchId: string) {
  const approver = await createAdminWith(["admin"]);
  await approveRequest(approver, (await pendingRequest(batchId)).id);
  await announceBatch(batchId);
  return { batch: await prisma.statementBatch.findUniqueOrThrow({ where: { id: batchId } }) };
}

describe("who may call what", () => {
  it("every route: finance admin reads and raises; admin and super admin also build, change and correct; compliance, investor, agent and anonymous are refused", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    const item = await prisma.statementBatchItem.findFirstOrThrow({ where: { batchId: batch.id } });
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const { user } = await createUser();
    const agent = await createAgent();
    const investor = { headers: authHeaderFor(user.id) };
    const id = batch.id;

    // Reads and the preview: payments roles.
    for (const who of [finance, admin]) {
      expect((await batchApi.list(who)).status).toBe(200);
      expect((await batchApi.get(who, id)).status).toBe(200);
      expect((await batchApi.items(who, id)).status).toBe(200);
      expect((await batchApi.download(who, id, item.id)).status).toBe(200);
    }
    for (const who of [compliance, investor, agent]) {
      expect((await batchApi.list(who)).status).toBe(403);
      expect((await batchApi.get(who, id)).status).toBe(403);
      expect((await batchApi.items(who, id)).status).toBe(403);
      expect((await batchApi.download(who, id, item.id)).status).toBe(403);
      expect((await batchApi.raise(who, id)).status).toBe(403);
    }
    expect((await request(app).get("/admin/statement-batches")).status).toBe(401);
    expect((await request(app).get(`/admin/statement-batches/${id}`).set({ Authorization: "Bearer nonsense" })).status).toBe(401);

    // Changes: admin and super admin only.
    const month = "2020-01";
    for (const who of [finance, compliance, investor, agent]) {
      expect((await batchApi.build(who, month)).status).toBe(403);
      expect((await batchApi.regenerate(who, id)).status).toBe(403);
      expect((await batchApi.exclude(who, id, item.investorId)).status).toBe(403);
      expect((await batchApi.reopen(who, id)).status).toBe(403);
      expect((await batchApi.discard(who, id)).status).toBe(403);
      expect((await batchApi.followUp(who, id)).status).toBe(403);
      expect((await batchApi.correct(who, [{ statementId: item.statementId!, reason: "Not allowed" }])).status).toBe(403);
    }
    expect((await batchApi.build(admin, month)).status).toBe(202); // an old, empty month: allowed and queued
    const superAdmin = await createAdminWith(["super_admin"]);
    expect((await batchApi.get(superAdmin, id)).status).toBe(200);
    expect((await batchApi.reopen(superAdmin, id)).status).toBe(200);
    expect((await batchApi.raise(finance, id)).status).toBe(200); // a payments role may raise it again
    // Bad input and bad ids.
    expect((await batchApi.build(admin, "2026-1")).status).toBe(422);
    expect((await batchApi.get(admin, "not-a-uuid")).status).toBe(422);
    expect((await batchApi.get(admin, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("the investor's documents: someone else's id, a draft, the wrong kind and an anonymous caller are all refused", async () => {
    const a = await activeInvestor();
    await builtBatch();
    const sid = (await prisma.statement.findFirstOrThrow({ where: { kind: "monthly" } })).id;
    expect((await downloadDoc(a.user.id, sid)).status).toBe(404);
    expect((await request(app).get(`/documents/monthly_statement/${sid}/download`)).status).toBe(401);
    expect((await documentsOf(a.user.id)).status).toBe(200);
    expect((await request(app).get(`/documents/statement/${sid}/download`).set(authHeaderFor(a.user.id))).status).toBe(404); // a monthly statement is not an account statement
  });
});
