import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { getStatementsQueue, runStatementsSweep, signingCertificateJobId } from "../../src/jobs/statements";
import { findSigningCertificatesMissing, generateSigningCertificate, printableIp, signedAtText } from "../../src/statements/investorDocuments";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { ENGINE_WORDS } from "../helpers/documentScan";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createSignableTemplate } from "../factories/esign";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";

// The signing certificate: one per signed envelope, written by a job after the signing has committed, offered as a second download on the
// agreement's row (never a row of its own). Who signed, when (to the second, UTC), from which IP address (in full), whether a witness signed,
// the SHA-256 of the signed file, the template version and the envelope reference. No RFID, no email, no bell of its own.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

async function signedAgreement(options: { witness?: boolean; fullName?: string } = {}) {
  const investor = await createApprovedInvestor({ fullName: options.fullName ?? "Amara Okafor" });
  const h = headers(investor.user.id);
  expect((await request(app).patch("/investors/me/agreement-profile").set(h).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" })).status).toBe(200);
  await ensureValidatedAccount(investor.user.id, TEST_BANK_ACCOUNT);
  const pkg = await createPublishedPackageWithAllocations();
  const committed = await request(app).post("/investments").set(h).send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
  expect(committed.status).toBe(201);
  const { template, fields } = await createSignableTemplate();
  const started = await request(app).post(`/esign/investments/${committed.body.investment.id}/envelope`).set(h);
  expect(started.status).toBe(200);
  const envelopeId = started.body.envelope.id as string;
  const values = [
    { fieldId: fields.confirm.id, value: "true" },
    { fieldId: fields.choice.id, value: "email" },
    { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Amara Okafor" } },
    ...(options.witness ? [{ fieldId: fields.witnessName.id, value: "Alex Witness" }, { fieldId: fields.witnessSignature.id, signature: { method: "typed", text: "Alex Witness" } }] : []),
  ];
  const signed = await request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(h).set("User-Agent", "vitest-signing-certificate/1.0").send({ witnessPresent: Boolean(options.witness), values });
  expect(signed.status).toBe(200);
  const envelope = await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId }, include: { recipients: true } });
  const investment = await prisma.investment.findUniqueOrThrow({ where: { id: committed.body.investment.id } });
  return { ...investor, envelope, investment, template };
}

const certificateOf = (envelopeId: string) => prisma.statement.findUniqueOrThrow({ where: { envelopeId } });

describe("when an agreement is signed", () => {
  it("the signing queues its certificate once it has committed, and does not write it itself", async () => {
    const s = await signedAgreement();
    const job = await getStatementsQueue().getJob(signingCertificateJobId(s.envelope.id));
    expect(job?.name).toBe("signing_certificate");
    expect(job?.data).toEqual({ envelopeId: s.envelope.id });
    expect(await prisma.statement.count({ where: { kind: "signing_certificate" } })).toBe(0);
  });
});

describe("generateSigningCertificate", () => {
  it("records the signer, the time to the second, the full IP address, no witness, the fingerprint and, last in its block, the envelope; not the template version", async () => {
    const s = await signedAgreement();
    const notificationsBefore = await prisma.notification.count({ where: { userId: s.user.id } });
    expect(await generateSigningCertificate(s.envelope.id)).toBe("created");
    // no bell of its own: the signing already told the investor
    expect(await prisma.notification.count({ where: { userId: s.user.id } })).toBe(notificationsBefore);

    const row = await certificateOf(s.envelope.id);
    const signer = s.envelope.recipients.find((r) => r.role === "investor")!;
    expect(row).toMatchObject({ kind: "signing_certificate", investorId: s.investorProfile.id, investmentId: s.investment.id, envelopeId: s.envelope.id });
    expect(row.periodStart!.toISOString().slice(0, 10)).toBe(signer.signedDate!.toISOString().slice(0, 10));
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    const bytes = await getObjectBytes(row.fileKey);
    expect(row.contentHash).toBe(sha256(bytes));
    await assertEmbeddedFontsAreIntact(bytes);

    const text = (await extractPdfText(bytes)).join("\n");
    expect(text).toContain("Signing Certificate");
    expect(text).toContain(s.template.name);
    expect(text).not.toContain("Template version");
    expect(text).not.toContain(`Version ${s.template.version}`);
    expect(text).toContain(s.investment.internalRef);
    expect(text).toContain(s.envelope.id);
    const hash = s.envelope.documentHash!;
    expect(text).toContain(hash.slice(0, 32));
    expect(text).toContain(hash.slice(32));
    // The envelope reference closes "The agreement": after the fingerprint, before "The signature".
    expect(text.indexOf(s.envelope.id)).toBeGreaterThan(text.indexOf(hash.slice(32)));
    expect(text.indexOf(s.envelope.id)).toBeLessThan(text.indexOf("The signature"));
    expect(text).toContain("Amara Okafor");
    expect(text).toContain(signedAtText(signer.signedDate!));
    expect(signedAtText(signer.signedDate!)).toMatch(/^\d{1,2} \w+ \d{4}, \d{2}:\d{2}:\d{2} UTC$/);
    expect(signer.ipAddress).toBeTruthy();
    expect(text).toContain(printableIp(signer.ipAddress));
    expect(text).toMatch(/Witness\s+No/);
    expect(text).not.toMatch(/RFID/);
    expect(text).not.toContain(s.user.email);
    expect(text).not.toContain("vitest-signing-certificate");
    expect(text).not.toMatch(ENGINE_WORDS);
  });

  it("names the witness, signed in the same session", async () => {
    const s = await signedAgreement({ witness: true });
    expect(await generateSigningCertificate(s.envelope.id)).toBe("created");
    const text = (await extractPdfText(await getObjectBytes((await certificateOf(s.envelope.id)).fileKey))).join("\n");
    expect(text).toContain("Yes – Alex Witness, in the same signing session");
  });

  it("prints the fingerprint of exactly the file the investor downloads", async () => {
    const s = await signedAgreement();
    await generateSigningCertificate(s.envelope.id);
    const dl = await request(app).get(`/documents/agreement/${s.envelope.id}/download`).set(headers(s.user.id));
    expect(dl.status).toBe(200);
    const agreementBytes = Buffer.from(await (await fetch(dl.body.url)).arrayBuffer());
    const text = (await extractPdfText(await getObjectBytes((await certificateOf(s.envelope.id)).fileKey))).join("\n");
    const hash = sha256(agreementBytes);
    expect(hash).toBe(s.envelope.documentHash);
    expect(text).toContain(`${hash.slice(0, 32)}`);
    expect(text).toContain(`${hash.slice(32)}`);
  });

  it("is idempotent, writes nothing for an envelope not signed, and the sweep finds one that was missed", async () => {
    const s = await signedAgreement();
    await getStatementsQueue().obliterate({ force: true });
    expect((await findSigningCertificatesMissing()).map((e) => e.id)).toEqual([s.envelope.id]);
    await runStatementsSweep();
    expect((await getStatementsQueue().getJob(signingCertificateJobId(s.envelope.id)))?.data).toEqual({ envelopeId: s.envelope.id });
    const results = await Promise.all([generateSigningCertificate(s.envelope.id), generateSigningCertificate(s.envelope.id)]);
    expect([...results].sort()).toEqual(["created", "exists"]);
    expect(await prisma.statement.count({ where: { envelopeId: s.envelope.id } })).toBe(1);
    expect(await findSigningCertificatesMissing()).toEqual([]);
    expect(await generateSigningCertificate("00000000-0000-4000-8000-000000000000")).toBe("not_ready");
  });
});

describe("printing", () => {
  it("prints an IPv4 address seen through an IPv6 socket as the IPv4 address, anything else as it is, and says when none was recorded", () => {
    expect(printableIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(printableIp("203.0.113.5")).toBe("203.0.113.5");
    expect(printableIp("2001:db8::1")).toBe("2001:db8::1");
    expect(printableIp("::1")).toBe("::1");
    expect(printableIp(null)).toBe("Not recorded");
    expect(signedAtText(new Date("2026-10-20T14:03:22.456Z"))).toBe("20 October 2026, 14:03:22 UTC");
  });
});

describe("who sees it", () => {
  it("is a second download on the agreement's row, never a row of its own, and only its owner can open it", async () => {
    const s = await signedAgreement();
    const mine = headers(s.user.id);
    const before = (await request(app).get("/documents").set(mine)).body.documents.find((d: { kind: string }) => d.kind === "agreement");
    expect(before.signingCertificateId).toBeNull();

    await generateSigningCertificate(s.envelope.id);
    const row = await certificateOf(s.envelope.id);
    const docs = (await request(app).get("/documents").set(mine)).body.documents as { kind: string; id: string; signingCertificateId: string | null }[];
    expect(docs.find((d) => d.kind === "agreement")).toMatchObject({ id: s.envelope.id, signingCertificateId: row.id });
    expect(docs.some((d) => d.kind === "signing_certificate")).toBe(false);
    expect(docs.filter((d) => d.kind !== "agreement").every((d) => d.signingCertificateId === null)).toBe(true);

    const dl = await request(app).get(`/documents/signing_certificate/${row.id}/download`).set(mine);
    expect(dl.status).toBe(200);
    expect(dl.body.filename).toBe(`Investment-Portal-signing-certificate-${s.investment.internalRef}.pdf`);
    expect(sha256(Buffer.from(await (await fetch(dl.body.url)).arrayBuffer()))).toBe(row.contentHash);

    const other = await createApprovedInvestor({ fullName: "Someone Else" });
    const stranger = await request(app).get(`/documents/signing_certificate/${row.id}/download`).set(headers(other.user.id));
    const invented = await request(app).get(`/documents/signing_certificate/00000000-0000-4000-8000-000000000000/download`).set(headers(other.user.id));
    expect(stranger.status).toBe(404);
    expect(stranger.body).toEqual(invented.body);
    expect((await request(app).get(`/documents/investment_certificate/${row.id}/download`).set(mine)).status).toBe(404);
  });
});
