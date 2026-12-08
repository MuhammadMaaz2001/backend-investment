import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject } from "../../src/lib/s3";
import { generatePayoutAdvice } from "../../src/statements/service";
import { generateMaturityStatement } from "../../src/statements/maturity";
import { generateInvestmentCertificate, generateSigningCertificate, generateWithdrawalConfirmation } from "../../src/statements/investorDocuments";
import { authHeaderFor } from "../helpers/auth";
import { buildSyntheticPdfBytes, createTestTemplate } from "../factories/esign";
import { createAdminWith } from "../factories/refunds";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { approvedWithdrawal, payFinalPayout, paymentOfWithdrawal, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";

// GET /admin/investments/:id/documents and its download: the documents written for one investment (payout advices, the maturity statement, the
// investment confirmation, withdrawal confirmations, the signing certificate). Each kind has its own roles: the payments roles open them all,
// compliance_admin only the signing certificate. A kind outside the viewer's roles is not listed and is 403 to open; another investment's
// document is 404; every download is audited.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A signed envelope for an investment, written directly (the real signing flow is covered by the e-sign tests). */
async function signedEnvelopeFor(investment: { id: string }, userId: string) {
  const template = await createTestTemplate({ name: `Agreement ${randomUUID()}`, activate: false });
  const id = randomUUID();
  const key = `esign/envelopes/${id}/signed.pdf`;
  const bytes = await buildSyntheticPdfBytes(2);
  await putObject(key, bytes, "application/pdf");
  const at = new Date("2025-12-20T09:15:30Z");
  await prisma.esignEnvelope.create({ data: { id, templateId: template.id, investmentId: investment.id, status: "completed", finalPdfUrl: key, documentHash: sha256(bytes), completedDate: at, createdAt: at } });
  await prisma.esignRecipient.create({ data: { envelopeId: id, role: "investor", userId, status: "signed", signedDate: at, ipAddress: "203.0.113.5", displayName: "Amara Okafor", documentHash: sha256(bytes) } });
  return id;
}

/** One investment with every kind of document written for it. */
async function investmentWithEveryDocument() {
  const m = await settledInvestment({ scenario: "none" });
  const payout = await payFinalPayout(m);
  const { withdrawal } = await approvedWithdrawal(m);
  await sendQueued();
  await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
  const payment = await paymentOfWithdrawal(withdrawal.id);
  const envelopeId = await signedEnvelopeFor(m.investment, m.user.id);
  expect(await generatePayoutAdvice(payout.id)).toBe("created");
  expect(await generateMaturityStatement(m.investment.id)).toBe("created");
  expect(await generateInvestmentCertificate(m.investment.id)).toBe("created");
  expect(await generateWithdrawalConfirmation(payment.id)).toBe("created");
  expect(await generateSigningCertificate(envelopeId)).toBe("created");
  return { ...m, envelopeId };
}

const list = (headers: Record<string, string>, investmentId: string) => request(app).get(`/admin/investments/${investmentId}/documents`).set(headers);
const download = (headers: Record<string, string>, investmentId: string, documentId: string) => request(app).get(`/admin/investments/${investmentId}/documents/${documentId}/download`).set(headers);

describe("the list", () => {
  it("the payments roles see every kind, newest first, each with its hash; compliance_admin sees only the signing certificate", async () => {
    const m = await investmentWithEveryDocument();
    const rows = await prisma.statement.findMany({ where: { investmentId: m.investment.id } });
    for (const roles of [["finance_admin"], ["admin"]]) {
      const res = await list((await createAdminWith(roles)).headers, m.investment.id);
      expect(res.status, roles[0]).toBe(200);
      expect(res.body.documents.map((d: { kind: string }) => d.kind).sort()).toEqual(["investment_certificate", "maturity_statement", "payout_advice", "signing_certificate", "withdrawal_confirmation"]);
      for (const d of res.body.documents) {
        expect(d.contentHash).toBe(rows.find((r) => r.id === d.id)!.contentHash);
        expect(d).toMatchObject({ visibleToInvestor: true, returnedByBank: false });
      }
      const times = res.body.documents.map((d: { generatedAt: string }) => d.generatedAt);
      expect([...times].sort().reverse()).toEqual(times);
    }
    const compliance = await list((await createAdminWith(["compliance_admin"])).headers, m.investment.id);
    expect(compliance.status).toBe(200);
    expect(compliance.body.documents).toEqual([expect.objectContaining({ kind: "signing_certificate", title: "Signing certificate", periodStart: "2025-12-20" })]);
  });

  it("is 404 for an investment that does not exist, and closed to an investor", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    expect((await list(admin.headers, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const a = await createRealActivatedInvestment();
    expect((await list(authHeaderFor(a.user.id), a.investment.id)).status).toBe(403);
  });
});

describe("a download", () => {
  it("opens the file, is written to the audit log, is 403 for a kind outside the viewer's roles and 404 for another investment's document", async () => {
    const m = await investmentWithEveryDocument();
    const advice = await prisma.statement.findFirstOrThrow({ where: { investmentId: m.investment.id, kind: "payout_advice" } });
    const signing = await prisma.statement.findFirstOrThrow({ where: { investmentId: m.investment.id, kind: "signing_certificate" } });
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);

    const opened = await download(finance.headers, m.investment.id, advice.id);
    expect(opened.status).toBe(200);
    expect(opened.headers["cache-control"]).toContain("no-store");
    expect(opened.body).toMatchObject({ kind: "payout_advice", contentHash: advice.contentHash, expiresInSeconds: 60 });
    expect(opened.body.filename).toMatch(new RegExp(`^Investment-Portal-payout-advice-${m.investment.internalRef}-\\d{4}-\\d{2}-\\d{2}\\.pdf$`));
    expect(sha256(Buffer.from(await (await fetch(opened.body.url)).arrayBuffer()))).toBe(advice.contentHash);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "investor_document_opened", actor: finance.user.id } });
    expect(audit).toMatchObject({ entity: "investment", entityId: m.investment.id });
    expect(JSON.parse(audit.details as string)).toEqual({ statementId: advice.id, kind: "payout_advice" });
    expect(audit.ip).toBeTruthy();

    // compliance_admin: the signing certificate yes, anything else no (and nothing audited for the refusal)
    const theirs = await download(compliance.headers, m.investment.id, signing.id);
    expect(theirs.status).toBe(200);
    expect(theirs.body.filename).toBe(`Investment-Portal-signing-certificate-${m.investment.internalRef}.pdf`);
    expect((await download(compliance.headers, m.investment.id, advice.id)).status).toBe(403);
    expect(await prisma.auditLog.count({ where: { action: "investor_document_opened", actor: compliance.user.id } })).toBe(1);

    // another investment's id in the path: not found, however real the document is
    const other = await createRealActivatedInvestment({ fullName: "Someone Else" });
    expect((await download(finance.headers, other.investment.id, advice.id)).status).toBe(404);
    expect((await download(finance.headers, m.investment.id, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });
});
