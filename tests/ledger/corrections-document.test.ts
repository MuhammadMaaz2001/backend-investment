import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject, putObject } from "../../src/lib/s3";
import { authHeaderFor } from "../helpers/auth";
import { PDF_BYTES, PNG_BYTES } from "../helpers/uploads";
import { createApprovedInvestor } from "../factories/users";
import { createAgent } from "../factories/agents";
import { CORRECTIONS, PRESIGN, approvalRequestFor, approveRequest, categoryLeg, correctionBody, createAdminWith, raiseCorrection, scenario, type TestAdmin, uploadedDocument } from "../factories/ledgerCorrections";

// The supporting document of a manual ledger correction: required, uploaded through a presign into the administrator's own folder, checked like every
// other upload when the correction is raised (a refused file is deleted), frozen with the correction, opened through a one-minute link, every open audited.

const presign = (admin: TestAdmin, body: Record<string, unknown> = { fileName: "Instruction Letter.pdf", mimeType: "application/pdf", sizeBytes: 300 }) => request(app).post(PRESIGN).set(admin.headers).send(body);
const openDocument = (admin: { headers: object }, id: string) => request(app).get(`${CORRECTIONS}/${id}/document`).set(admin.headers as never);
const exists = async (key: string) => (await headObject(key)) !== null;

describe("getting a link to upload the document", () => {
  it("mints a key in the administrator's own folder, for finance admin, admin and super admin only", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const res = await presign(admin);
    expect(res.status).toBe(200);
    expect(res.body.objectKey.startsWith(`ledger-correction-documents/${admin.user.id}/`)).toBe(true);
    expect(res.body.objectKey).toMatch(/Instruction_Letter\.pdf$/);
    expect(res.body.expiresIn).toBe(300);
    for (const role of ["admin", "super_admin"]) expect((await presign(await createAdminWith([role]))).status).toBe(200);
    expect((await presign(await createAdminWith(["compliance_admin"]))).status).toBe(403);
    expect((await request(app).post(PRESIGN).set((await createAgent()).headers).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 })).status).toBe(403);
    const { user } = await createApprovedInvestor();
    expect((await request(app).post(PRESIGN).set(authHeaderFor(user.id)).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 })).status).toBe(403);
    expect((await request(app).post(PRESIGN).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 })).status).toBe(401);
  });

  it("refuses a type that is not a PDF, JPEG or PNG, a size over 10 MB, an empty name and unknown fields", async () => {
    const admin = await createAdminWith(["admin"]);
    expect((await presign(admin, { fileName: "a.txt", mimeType: "text/plain", sizeBytes: 10 })).status).toBe(422);
    expect((await presign(admin, { fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 * 1024 * 1024 + 1 })).status).toBe(422);
    expect((await presign(admin, { fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 0 })).status).toBe(422);
    expect((await presign(admin, { fileName: " ", mimeType: "application/pdf", sizeBytes: 10 })).status).toBe(422);
    expect((await presign(admin, { fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10, extra: true })).status).toBe(422);
  });
});

describe("raising a correction with the document", () => {
  it("records the file as found, never audits its name or key, and shows the approver what it is without where it is stored", async () => {
    const s = await scenario();
    const file = await uploadedDocument(s.maker, "image/png", "../../signed\u0007 note.png");
    const res = await raiseCorrection(s.maker, await s.body({ document: file }));
    expect(res.status).toBe(201);
    const row = await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: res.body.correction.id } });
    expect(row).toMatchObject({ documentKey: file.objectKey, documentType: "image/png", documentSize: PNG_BYTES().length });
    expect(row.documentName).toBe(".._.._signed note.png"); // no path, no control character
    expect(res.body.correction.document).toEqual({ fileName: ".._.._signed note.png", contentType: "image/png", sizeBytes: PNG_BYTES().length });
    expect(JSON.stringify(res.body)).not.toContain(file.objectKey);

    const entries = JSON.stringify(await prisma.auditLog.findMany());
    expect(entries).not.toContain(file.objectKey);
    expect(entries).not.toContain("signed note");
    expect(entries).not.toContain("ledger-correction-documents");
    expect((await approveRequest(s.checker, res.body.approvalRequest.id)).status).toBe(200);
  });

  it("the super admin raises it directly, with a document, and can open it", async () => {
    const s = await scenario();
    const sup = await createAdminWith(["super_admin"]);
    const res = await raiseCorrection(sup, await s.body({ document: await uploadedDocument(sup) }));
    expect(res.status).toBe(201);
    expect(res.body.approvalRequest.directBySuperAdmin).toBe(true);
    expect((await openDocument(sup, res.body.correction.id)).status).toBe(200);
  });
});

describe("the checks on the file, as for every other upload", () => {
  it("refuses a file that was never uploaded, a key that is not the caller's own folder, and path tricks; nothing is recorded", async () => {
    const s = await scenario();
    const other = await createAdminWith(["admin"]);
    const theirs = await uploadedDocument(other);
    const attempts = [
      { objectKey: `ledger-correction-documents/${s.maker.user.id}/${randomUUID()}-never-uploaded.pdf`, fileName: "x.pdf" },
      { objectKey: theirs.objectKey, fileName: "x.pdf" }, // another administrator's upload
      { objectKey: `ledger-correction-documents/${s.maker.user.id}/../${other.user.id}/x.pdf`, fileName: "x.pdf" },
      { objectKey: `kyc/${s.maker.user.id}/x.pdf`, fileName: "x.pdf" },
      { objectKey: `agent-referral-consent/${s.maker.user.id}/x.pdf`, fileName: "x.pdf" }, // another feature's folder
      { objectKey: `/ledger-correction-documents/${s.maker.user.id}/x.pdf`, fileName: "x.pdf" },
    ];
    for (const document of attempts) expect((await raiseCorrection(s.maker, await s.body({ document }))).status).toBe(400);
    expect(await exists(theirs.objectKey)).toBe(true); // refusing the key never deletes someone else's file
    expect(await prisma.ledgerCorrection.count()).toBe(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
  });

  it("refuses and deletes a file whose contents are not its type, an empty file, and a type that is not allowed", async () => {
    const s = await scenario();
    const key = async (name: string) => (await presign(s.maker, { fileName: name, mimeType: "application/pdf", sizeBytes: 300 })).body.objectKey as string;
    const notAPdf = await key("fake.pdf");
    await putObject(notAPdf, Buffer.from("MZ this is a program, not a pdf, padded padded padded"), "application/pdf");
    const empty = await key("empty.pdf");
    await putObject(empty, Buffer.alloc(0), "application/pdf");
    const text = await key("notes.pdf");
    await putObject(text, Buffer.from("plain text"), "text/plain");
    for (const objectKey of [notAPdf, empty, text]) {
      const res = await raiseCorrection(s.maker, await s.body({ document: { objectKey, fileName: "x.pdf" } }));
      expect(res.status).toBe(400);
      expect(await exists(objectKey)).toBe(false); // a refused upload leaves nothing behind
    }
    expect(await prisma.ledgerCorrection.count()).toBe(0);
  });

  it("refuses a file that is too large", async () => {
    const s = await scenario();
    const objectKey = (await presign(s.maker)).body.objectKey as string;
    await putObject(objectKey, Buffer.concat([PDF_BYTES(), Buffer.alloc(10 * 1024 * 1024)]), "application/pdf");
    const res = await raiseCorrection(s.maker, await s.body({ document: { objectKey, fileName: "big.pdf" } }));
    expect(res.status).toBe(400);
    expect(await exists(objectKey)).toBe(false);
  });

  it("a file already used for one correction cannot be used for another, and refusing it never deletes it", async () => {
    const s = await scenario();
    const file = await uploadedDocument(s.maker);
    const one = await raiseCorrection(s.maker, await s.body({ document: file }));
    expect(one.status).toBe(201);
    const again = await raiseCorrection(s.maker, await s.body({ document: file, amount: "5.00" }));
    expect(again.status).toBe(400);
    expect(again.body.error?.message ?? again.body.message).toMatch(/already used/);
    expect(await exists(file.objectKey)).toBe(true);
    expect((await openDocument(s.maker, one.body.correction.id)).status).toBe(200);
  });

  it("two requests naming the same file at the same moment: one wins, the other is told, the file survives", async () => {
    const s = await scenario();
    const file = await uploadedDocument(s.maker);
    const [a, b] = await Promise.all([raiseCorrection(s.maker, await s.body({ document: file })), raiseCorrection(s.maker, await s.body({ document: file, amount: "5.00" }))]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect(await prisma.ledgerCorrection.count({ where: { documentKey: file.objectKey } })).toBe(1);
    expect(await exists(file.objectKey)).toBe(true);
  });

  it("a request refused for another reason (the books, the accounts, the amount, the reason) leaves a good file in place for the next try", async () => {
    const s = await scenario({ first: "100.00" });
    const file = await uploadedDocument(s.maker);
    expect((await raiseCorrection(s.maker, await s.body({ document: file, amount: "100.01" }))).status).toBe(422); // overdraws
    expect((await raiseCorrection(s.maker, correctionBody({ debit: { ownerType: "investor", ownerId: randomUUID(), accountType: "principal" }, credit: categoryLeg(s.from.id), document: file }))).status).toBe(422);
    expect((await raiseCorrection(s.maker, await s.body({ document: file, reason: "short" }))).status).toBe(422);
    expect((await raiseCorrection(s.maker, await s.body({ document: file, amount: "0" }))).status).toBe(422);
    expect(await exists(file.objectKey)).toBe(true);
    expect((await raiseCorrection(s.maker, await s.body({ document: file, amount: "10.00" }))).status).toBe(201);
  });

  it("refuses a malformed document", async () => {
    const s = await scenario();
    for (const document of [{}, { objectKey: "" }, { objectKey: "k", fileName: "" }, { objectKey: "k", fileName: "a.pdf", extra: 1 }, "key", null]) {
      expect((await raiseCorrection(s.maker, await s.body({ document }))).status).toBe(422);
    }
  });
});

describe("opening the document", () => {
  it("gives a finance admin, admin or super admin a link that works for a minute to the real file, and audits each open without naming the file", async () => {
    const s = await scenario();
    const file = await uploadedDocument(s.maker);
    const res = await raiseCorrection(s.maker, await s.body({ document: file }));
    const opened = await openDocument(s.checker, res.body.correction.id);
    expect(opened.status).toBe(200);
    expect(opened.body.document).toEqual({ fileName: "Instruction.pdf", contentType: "application/pdf", sizeBytes: PDF_BYTES().length });
    expect(opened.body.expiresIn).toBe(60);
    expect(new URL(opened.body.viewUrl).searchParams.get("X-Amz-Expires")).toBe("60");
    const fetched = await fetch(opened.body.viewUrl);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(PDF_BYTES())).toBe(true);

    expect((await openDocument(s.maker, res.body.correction.id)).status).toBe(200);
    expect((await openDocument(await createAdminWith(["super_admin"]), res.body.correction.id)).status).toBe(200);
    const entries = await prisma.auditLog.findMany({ where: { action: "ledger_correction_document_opened", entityId: res.body.correction.id }, orderBy: { createdAt: "asc" } });
    expect(entries).toHaveLength(3);
    expect(entries[0].actor).toBe(s.checker.user.id);
    expect(JSON.parse(entries[0].details!)).toMatchObject({ reference: res.body.correction.reference });
    expect(JSON.stringify(entries)).not.toContain(file.objectKey);
    expect(JSON.stringify(entries)).not.toContain("Instruction");
  });

  it("is refused to a compliance admin, an agent, an investor and a stranger; a bad or unknown id is refused too, and nothing is audited", async () => {
    const s = await scenario();
    const res = await raiseCorrection(s.maker, await s.body());
    const { user } = await createApprovedInvestor();
    expect((await openDocument(await createAdminWith(["compliance_admin"]), res.body.correction.id)).status).toBe(403);
    expect((await openDocument(await createAgent(), res.body.correction.id)).status).toBe(403);
    expect((await openDocument({ headers: authHeaderFor(user.id) }, res.body.correction.id)).status).toBe(403);
    expect((await request(app).get(`${CORRECTIONS}/${res.body.correction.id}/document`)).status).toBe(401);
    expect((await openDocument(s.maker, randomUUID())).status).toBe(404);
    expect((await openDocument(s.maker, "not-a-uuid")).status).toBe(422);
    expect(await prisma.auditLog.count({ where: { action: "ledger_correction_document_opened" } })).toBe(0);
  });

  it("stays openable after the correction is rejected, withdrawn or posted: it is the record of what was asked", async () => {
    const s = await scenario();
    const rejected = await raiseCorrection(s.maker, await s.body());
    await request(app).post(`/admin/approvals/${rejected.body.approvalRequest.id}/reject`).set(s.checker.headers).send({ remarks: "No" });
    const withdrawn = await raiseCorrection(s.maker, await s.body());
    await request(app).post(`/admin/approvals/${withdrawn.body.approvalRequest.id}/withdraw`).set(s.maker.headers).send({});
    const posted = await raiseCorrection(s.maker, await s.body({ amount: "5.00" }));
    await approveRequest(s.checker, posted.body.approvalRequest.id);
    for (const r of [rejected, withdrawn, posted]) expect((await openDocument(s.maker, r.body.correction.id)).status).toBe(200);
  });
});

describe("what the database holds to for the document", () => {
  it("one stored file supports one correction only, and a document is never optional", async () => {
    const s = await scenario();
    const file = await uploadedDocument(s.maker);
    const raised = await raiseCorrection(s.maker, await s.body({ document: file }));
    const row = await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: raised.body.correction.id } });
    const { id: _id, reference: _ref, ...rest } = row;
    await expect(prisma.ledgerCorrection.create({ data: { ...rest, reference: "LC-ZZZZZZZZ", approvalRequestId: (await approvalRequestFor(s.maker.user.id)).id, ledgerTransactionId: null, status: "pending_approval", postedAt: null, decidedAt: null } as never })).rejects.toThrow();
    await expect(prisma.ledgerCorrection.create({ data: { ...rest, reference: "LC-YYYYYYYY", approvalRequestId: (await approvalRequestFor(s.maker.user.id)).id, documentKey: `ledger-correction-documents/${s.maker.user.id}/${randomUUID()}.pdf`, documentName: "", ledgerTransactionId: null, status: "pending_approval", postedAt: null, decidedAt: null } as never })).rejects.toThrow();
  });
});
