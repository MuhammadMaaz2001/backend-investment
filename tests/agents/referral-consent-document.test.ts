import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { headObject, putObject } from "../../src/lib/s3";
import { authHeaderFor } from "../helpers/auth";
import { PDF_BYTES, PNG_BYTES, storeSample } from "../helpers/uploads";
import { createApprovedInvestor } from "../factories/users";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { createAgent } from "../factories/agents";

// The optional document that proves an investor's consent to a change of agent: uploaded through a presign into the administrator's own folder,
// checked like every other upload when the change is raised (a refused file is deleted), frozen with the request, private to admin and super admin,
// and every open audited.

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const consent = { consentMethod: "email", consentRecordedOn: day(-1), consentNote: "Wrote to confirm" };
const PRESIGN = "/admin/agents/links/consent-document/presign";
const presign = (admin: TestAdmin, body: Record<string, unknown> = { fileName: "Consent Letter.pdf", mimeType: "application/pdf", sizeBytes: 300 }) => request(app).post(PRESIGN).set(admin.headers).send(body);
const requestLink = (admin: TestAdmin, body: Record<string, unknown>) => request(app).post("/admin/agents/links").set(admin.headers).send(body);
const openDocument = (admin: { headers: { Authorization: string } }, linkId: string) => request(app).get(`/admin/agents/links/${linkId}/consent-document`).set(admin.headers);
const exists = async (key: string) => (await headObject(key)) !== null;

async function scenario() {
  const agent = await createAgent();
  const { investorProfile } = await createApprovedInvestor();
  const maker = await createAdminWith(["admin"]);
  const body = (extra: Record<string, unknown> = {}) => ({ investorId: investorProfile.id, agentId: agent.agent.id, effectiveFrom: day(0), reason: "The investor asked to be introduced through this agent", ...consent, ...extra });
  return { agent, investorProfile, maker, body };
}

/** An uploaded, stored file for this admin, ready to be named in a request. */
async function uploaded(admin: TestAdmin, mime: "application/pdf" | "image/jpeg" | "image/png" = "application/pdf", fileName = "Consent Letter.pdf") {
  const res = await presign(admin, { fileName, mimeType: mime, sizeBytes: 300 });
  expect(res.status).toBe(200);
  await storeSample(res.body.objectKey, mime);
  return { objectKey: res.body.objectKey as string, fileName };
}

describe("getting a link to upload the document", () => {
  it("mints a key in the administrator's own folder, for admin and super admin only", async () => {
    const admin = await createAdminWith(["admin"]);
    const res = await presign(admin);
    expect(res.status).toBe(200);
    expect(res.body.objectKey.startsWith(`agent-referral-consent/${admin.user.id}/`)).toBe(true);
    expect(res.body.objectKey).toMatch(/Consent_Letter\.pdf$/);
    expect(res.body.uploadUrl).toContain(encodeURIComponent("Consent_Letter.pdf").replace(/%2F/g, "/"));
    expect(res.body.expiresIn).toBe(300);

    expect((await presign(await createAdminWith(["super_admin"]))).status).toBe(200);
    for (const role of ["finance_admin", "compliance_admin"]) expect((await presign(await createAdminWith([role]))).status).toBe(403);
    const agent = await createAgent();
    expect((await request(app).post(PRESIGN).set(agent.headers).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 })).status).toBe(403);
    const { user } = await createApprovedInvestor();
    expect((await request(app).post(PRESIGN).set({ Authorization: authHeaderFor(user.id).Authorization }).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 1 })).status).toBe(403);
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

describe("raising a change of agent with the document", () => {
  it("records the file as found, audits that a document was attached (never its name or key), and shows it to the approver", async () => {
    const { agent, investorProfile, maker, body } = await scenario();
    const file = await uploaded(maker, "image/png", "../../signed\u0007 consent.png");
    const res = await requestLink(maker, body({ consentDocument: file }));
    expect(res.status).toBe(201);

    const link = await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: res.body.linkId } });
    expect(link).toMatchObject({ consentDocumentKey: file.objectKey, consentDocumentType: "image/png", consentDocumentSize: PNG_BYTES().length });
    expect(link.consentDocumentName).toBe(".._.._signed consent.png"); // no path, no control character
    expect(link.agentId).toBe(agent.agent.id);

    // The audit entry says a document was attached; the key and the name are in no audit entry.
    const entries = await prisma.auditLog.findMany({ where: { entityId: link.id } });
    expect(JSON.parse(entries.find((e) => e.action === "agent_referral_requested")!.details!)).toMatchObject({ consentDocument: true });
    expect(JSON.stringify(entries)).not.toContain(file.objectKey);
    expect(JSON.stringify(entries)).not.toContain("consent.png");

    // The approver (a different administrator) sees what was attached, not where it is stored.
    const checker = await createAdminWith(["admin"]);
    const detail = await request(app).get(`/admin/approvals/${res.body.approvalRequest.id}`).set(checker.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.description.consent.document).toEqual({ fileName: ".._.._signed consent.png", contentType: "image/png", sizeBytes: PNG_BYTES().length });
    expect(JSON.stringify(detail.body)).not.toContain(file.objectKey);

    // The list tells every admin role only that there is one.
    const compliance = await createAdminWith(["compliance_admin"]);
    const list = await request(app).get("/admin/agents/links").query({ investorId: investorProfile.id }).set(compliance.headers);
    expect(list.status).toBe(200);
    expect(list.body.links[0].consent).toMatchObject({ hasDocument: true, method: "email" });
    expect(JSON.stringify(list.body)).not.toContain("agent-referral-consent");
    expect(JSON.stringify(list.body)).not.toContain("consent.png");
    expect((await approveRequest(checker, res.body.approvalRequest.id)).status).toBe(200);
  });

  it("works without a document exactly as before, and the link says it has none", async () => {
    const { investorProfile, maker, body } = await scenario();
    const res = await requestLink(maker, body());
    expect(res.status).toBe(201);
    expect(await prisma.agentReferralLink.findUniqueOrThrow({ where: { id: res.body.linkId } })).toMatchObject({ consentDocumentKey: null, consentDocumentName: null, consentDocumentType: null, consentDocumentSize: null });
    const list = await request(app).get("/admin/agents/links").query({ investorId: investorProfile.id }).set(maker.headers);
    expect(list.body.links[0].consent.hasDocument).toBe(false);
    expect((await openDocument(maker, res.body.linkId)).status).toBe(404);
  });

  it("the super admin raises it directly, with a document", async () => {
    const { investorProfile, body } = await scenario();
    const superAdmin = await createAdminWith(["super_admin"]);
    const file = await uploaded(superAdmin);
    const res = await requestLink(superAdmin, body({ consentDocument: file }));
    expect(res.status).toBe(201);
    expect(res.body.approvalRequest.directBySuperAdmin).toBe(true);
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).referredByAgentId).not.toBeNull();
    expect((await openDocument(superAdmin, res.body.linkId)).status).toBe(200);
  });
});

describe("the checks on the file, as for every other upload", () => {
  it("refuses a file that was never uploaded, a key that is not the caller's own folder, and path tricks; nothing is recorded", async () => {
    const { maker, body } = await scenario();
    const other = await createAdminWith(["admin"]);
    const theirs = await uploaded(other);
    const attempts = [
      { objectKey: `agent-referral-consent/${maker.user.id}/${randomUUID()}-never-uploaded.pdf`, fileName: "x.pdf" },
      { objectKey: theirs.objectKey, fileName: "x.pdf" }, // another administrator's upload
      { objectKey: `agent-referral-consent/${maker.user.id}/../${other.user.id}/x.pdf`, fileName: "x.pdf" },
      { objectKey: `kyc/${maker.user.id}/x.pdf`, fileName: "x.pdf" },
      { objectKey: `/agent-referral-consent/${maker.user.id}/x.pdf`, fileName: "x.pdf" },
    ];
    for (const consentDocument of attempts) expect((await requestLink(maker, body({ consentDocument }))).status).toBe(400);
    expect(await exists(theirs.objectKey)).toBe(true); // refusing the key never deletes someone else's file
    expect(await prisma.agentReferralLink.count()).toBe(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
  });

  it("refuses and deletes a file whose contents are not its type, an empty file, and a type that is not allowed", async () => {
    const { maker, body } = await scenario();
    const key = async (name: string) => (await presign(maker, { fileName: name, mimeType: "application/pdf", sizeBytes: 300 })).body.objectKey as string;

    const notAPdf = await key("fake.pdf");
    await putObject(notAPdf, Buffer.from("MZ this is a program, not a pdf, padded padded padded"), "application/pdf");
    const empty = await key("empty.pdf");
    await putObject(empty, Buffer.alloc(0), "application/pdf");
    const text = await key("notes.pdf");
    await putObject(text, Buffer.from("plain text"), "text/plain");

    for (const objectKey of [notAPdf, empty, text]) {
      const res = await requestLink(maker, body({ consentDocument: { objectKey, fileName: "x.pdf" } }));
      expect(res.status).toBe(400);
      expect(await exists(objectKey)).toBe(false); // a refused upload leaves nothing behind
    }
    expect(await prisma.agentReferralLink.count()).toBe(0);
  });

  it("refuses a file that is too large", async () => {
    const { maker, body } = await scenario();
    const objectKey = (await presign(maker)).body.objectKey as string;
    await putObject(objectKey, Buffer.concat([PDF_BYTES(), Buffer.alloc(10 * 1024 * 1024)]), "application/pdf");
    const res = await requestLink(maker, body({ consentDocument: { objectKey, fileName: "big.pdf" } }));
    expect(res.status).toBe(400);
    expect(await exists(objectKey)).toBe(false);
  });

  it("a file already used for one change cannot be used for another, and refusing it never deletes it", async () => {
    const first = await scenario();
    const file = await uploaded(first.maker);
    const one = await requestLink(first.maker, first.body({ consentDocument: file }));
    expect(one.status).toBe(201);

    const { investorProfile } = await createApprovedInvestor();
    const again = await requestLink(first.maker, { ...first.body({ consentDocument: file }), investorId: investorProfile.id });
    expect(again.status).toBe(400);
    expect(again.body.error?.message ?? again.body.message).toMatch(/already used/);
    expect(await exists(file.objectKey)).toBe(true);
    expect((await openDocument(first.maker, one.body.linkId)).status).toBe(200);
  });

  it("two requests naming the same file at the same moment: one wins, the other is told, the file survives", async () => {
    const first = await scenario();
    const second = await createApprovedInvestor();
    const file = await uploaded(first.maker);
    const [a, b] = await Promise.all([
      requestLink(first.maker, first.body({ consentDocument: file })),
      requestLink(first.maker, { ...first.body({ consentDocument: file }), investorId: second.investorProfile.id }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect(await prisma.agentReferralLink.count({ where: { consentDocumentKey: file.objectKey } })).toBe(1);
    expect(await exists(file.objectKey)).toBe(true);
  });

  it("a request refused for another reason leaves a good file in place, and it can be used on the next try", async () => {
    const { agent, maker, body } = await scenario();
    const file = await uploaded(maker);
    const lapsed = await createAgent({ lapsed: "admin_set" });
    expect((await requestLink(maker, body({ agentId: lapsed.agent.id, consentDocument: file }))).status).toBe(409);
    expect((await requestLink(maker, body({ effectiveFrom: day(-1), consentDocument: file }))).status).toBe(422);
    expect(await exists(file.objectKey)).toBe(true);
    expect((await requestLink(maker, body({ agentId: agent.agent.id, consentDocument: file }))).status).toBe(201);
  });

  it("refuses a malformed consentDocument", async () => {
    const { maker, body } = await scenario();
    for (const consentDocument of [{}, { objectKey: "" }, { objectKey: "k", fileName: "" }, { objectKey: "k", fileName: "a.pdf", extra: 1 }, "key"]) {
      expect((await requestLink(maker, body({ consentDocument }))).status).toBe(422);
    }
  });
});

describe("opening the document", () => {
  it("gives an admin or super admin a short-lived link to the real file, and audits each open without naming the file", async () => {
    const { maker, body } = await scenario();
    const file = await uploaded(maker);
    const res = await requestLink(maker, body({ consentDocument: file }));

    const checker = await createAdminWith(["admin"]);
    const opened = await openDocument(checker, res.body.linkId);
    expect(opened.status).toBe(200);
    expect(opened.body.document).toEqual({ fileName: "Consent Letter.pdf", contentType: "application/pdf", sizeBytes: PDF_BYTES().length });
    expect(opened.body.expiresIn).toBe(300);
    const fetched = await fetch(opened.body.viewUrl);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(PDF_BYTES())).toBe(true);

    expect((await openDocument(await createAdminWith(["super_admin"]), res.body.linkId)).status).toBe(200);
    const entries = await prisma.auditLog.findMany({ where: { action: "agent_referral_consent_opened", entityId: res.body.linkId }, orderBy: { createdAt: "asc" } });
    expect(entries.map((e) => e.actor)).toEqual([checker.user.id, expect.any(String)]);
    expect(JSON.parse(entries[0].details!)).toMatchObject({ investorId: expect.any(String), agentId: expect.any(String) });
    expect(JSON.stringify(entries)).not.toContain(file.objectKey);
    expect(JSON.stringify(entries)).not.toContain("Consent Letter");
  });

  it("is for admin and super admin only: every other role and an unauthenticated caller is refused, and so is a bad or unknown id", async () => {
    const { maker, body } = await scenario();
    const res = await requestLink(maker, body({ consentDocument: await uploaded(maker) }));
    for (const role of ["finance_admin", "compliance_admin"]) expect((await openDocument(await createAdminWith([role]), res.body.linkId)).status).toBe(403);
    expect((await openDocument(await createAgent(), res.body.linkId)).status).toBe(403);
    const { user } = await createApprovedInvestor();
    expect((await openDocument({ headers: authHeaderFor(user.id) }, res.body.linkId)).status).toBe(403);
    expect((await request(app).get(`/admin/agents/links/${res.body.linkId}/consent-document`)).status).toBe(401);
    expect((await openDocument(maker, randomUUID())).status).toBe(404);
    expect((await openDocument(maker, "not-a-uuid")).status).toBe(422);
    expect(await prisma.auditLog.count({ where: { action: "agent_referral_consent_opened" } })).toBe(0);
  });

  it("stays openable after the change is rejected or withdrawn: it is the record of what was asked", async () => {
    const { maker, body } = await scenario();
    const rejected = await requestLink(maker, body({ consentDocument: await uploaded(maker) }));
    expect((await rejectRequest(await createAdminWith(["admin"]), rejected.body.approvalRequest.id)).status).toBe(200);
    expect((await openDocument(maker, rejected.body.linkId)).status).toBe(200);

    const withdrawn = await requestLink(maker, body({ consentDocument: await uploaded(maker, "image/jpeg", "second.jpg") }));
    expect(withdrawn.status).toBe(201);
    expect((await request(app).post(`/admin/approvals/${withdrawn.body.approvalRequest.id}/withdraw`).set(maker.headers).send({})).status).toBe(200);
    const opened = await openDocument(maker, withdrawn.body.linkId);
    expect(opened.status).toBe(200);
    expect(opened.body.document.contentType).toBe("image/jpeg");
  });
});

describe("what the database itself holds to", () => {
  it("refuses any later change to the document, but lets the link move through its states", async () => {
    const { maker, body } = await scenario();
    const res = await requestLink(maker, body({ consentDocument: await uploaded(maker) }));
    const id = res.body.linkId as string;
    await expect(prisma.agentReferralLink.update({ where: { id }, data: { consentDocumentName: "other.pdf" } })).rejects.toThrow(/cannot be changed once it is recorded/);
    await expect(prisma.agentReferralLink.update({ where: { id }, data: { consentDocumentKey: null, consentDocumentName: null, consentDocumentType: null, consentDocumentSize: null } })).rejects.toThrow();
    await expect(prisma.agentReferralLink.update({ where: { id }, data: { consentDocumentSize: 1 } })).rejects.toThrow();
    expect((await approveRequest(await createAdminWith(["admin"]), res.body.approvalRequest.id)).status).toBe(200);
    expect(await prisma.agentReferralLink.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "approved", consentDocumentName: "Consent Letter.pdf" });
  });

  it("allows the four columns only together, a real type and size, the feature's folder, and never on a sign-up link", async () => {
    const { agent, investorProfile, maker } = await scenario();
    // What every administrator-made link must carry anyway (an older check), so only the document columns decide each case below.
    const admin = { reason: "Moved at the investor's request", consentGiven: true, consentMethod: "email", consentRecordedOn: new Date(`${day(-1)}T00:00:00Z`), requestedBy: maker.user.id };
    const base = { id: randomUUID(), investorId: investorProfile.id, agentId: agent.agent.id, status: "approved" as const, effectiveFrom: new Date(`${day(0)}T00:00:00Z`), createdAt: new Date() };
    const doc = { consentDocumentKey: `agent-referral-consent/${randomUUID()}/f.pdf`, consentDocumentName: "f.pdf", consentDocumentType: "application/pdf", consentDocumentSize: 10 };
    const make = (extra: { source: string } & object) => prisma.agentReferralLink.create({ data: { ...base, id: randomUUID(), ...(extra.source === "referral_code" ? {} : admin), ...extra } as never });

    await expect(make({ source: "admin_assignment", consentDocumentName: "only-a-name.pdf" })).rejects.toThrow();
    await expect(make({ source: "admin_assignment", ...doc, consentDocumentSize: 0 })).rejects.toThrow();
    await expect(make({ source: "admin_assignment", ...doc, consentDocumentType: "text/html" })).rejects.toThrow();
    await expect(make({ source: "admin_assignment", ...doc, consentDocumentKey: "kyc/elsewhere/f.pdf" })).rejects.toThrow();
    await expect(make({ source: "referral_code", ...doc })).rejects.toThrow();
    const good = await make({ source: "admin_relink", status: "superseded", ...doc });
    expect(good.consentDocumentKey).toBe(doc.consentDocumentKey);
    await expect(make({ source: "admin_relink", status: "superseded", ...doc })).rejects.toThrow(); // one file, one link
    expect(await make({ source: "admin_relink", status: "superseded" })).toMatchObject({ consentDocumentKey: null }); // and none is fine, any number of times
  });
});
