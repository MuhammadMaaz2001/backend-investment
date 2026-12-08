import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { getStatementsQueue, investmentCertificateJobId, runStatementsSweep } from "../../src/jobs/statements";
import { findInvestmentCertificatesMissing, generateInvestmentCertificate } from "../../src/statements/investorDocuments";
import { longDate } from "../../src/statements/document";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { ENGINE_WORDS } from "../helpers/documentScan";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { buildPool, createAdminWith, pendingPoolRequest, approveRequest } from "../factories/pools";

// The investment confirmation (kind investment_certificate): one per activated investment, written by a job after the activation has
// committed, kept privately under a random key and hashed. Who, which investment, the signed principal, tenure, dates, payout frequency and
// target return range - and nothing of the returns engine, a pool or an agent.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const textOf = async (fileKey: string) => (await extractPdfText(await getObjectBytes(fileKey))).join("\n");
const certificateOf = (investmentId: string) => prisma.statement.findFirstOrThrow({ where: { investmentId, kind: "investment_certificate" } });


describe("when an investment is activated", () => {
  it("the activation queues its confirmation once it has committed, and does not write it itself", async () => {
    const a = await createRealActivatedInvestment();
    const job = await getStatementsQueue().getJob(investmentCertificateJobId(a.investment.id));
    expect(job?.name).toBe("investment_certificate");
    expect(job?.data).toEqual({ investmentId: a.investment.id });
    expect(await prisma.statement.count({ where: { kind: "investment_certificate" } })).toBe(0);
  });

  it("a pool's activation queues one for every member, and none of them names the pool", async () => {
    const built = await buildPool({ count: 2, fund: true });
    const req = await pendingPoolRequest(built.pool.id);
    const res = await approveRequest(await createAdminWith(["admin"]), req!.id);
    expect(res.status).toBe(200);
    for (const m of built.members) {
      expect((await getStatementsQueue().getJob(investmentCertificateJobId(m.investment.id)))?.name).toBe("investment_certificate");
      expect(await generateInvestmentCertificate(m.investment.id)).toBe("created");
      const text = await textOf((await certificateOf(m.investment.id)).fileKey);
      expect(text).toContain(m.investment.internalRef);
      expect(text).not.toContain(built.pool.internalRef);
      // (the fixture's investors are called "Pool Investor n": their name is the one place the word may appear)
      expect(text.replaceAll(m.investorProfile.fullName, "")).not.toMatch(/pool/i);
    }
  });
});

describe("generateInvestmentCertificate", () => {
  it("writes a private, hashed PDF titled Investment Confirmation with the signed terms and nothing of the returns engine", async () => {
    const a = await createRealActivatedInvestment({ fullName: "Amara Okafor" });
    expect(await generateInvestmentCertificate(a.investment.id)).toBe("created");
    const investment = await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id }, include: { investor: true } });

    const row = await certificateOf(a.investment.id);
    expect(row).toMatchObject({ investorId: a.investorProfile.id, investmentId: a.investment.id, payoutId: null, withdrawalId: null, envelopeId: null });
    expect(row.periodStart!.toISOString()).toBe(investment.startDate!.toISOString());
    expect(row.periodEnd!.toISOString()).toBe(investment.maturityDate!.toISOString());
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    for (const id of [a.investment.id, a.investorProfile.id, row.id]) expect(row.fileKey).not.toContain(id);
    const bytes = await getObjectBytes(row.fileKey);
    expect(row.contentHash).toBe(sha256(bytes));
    await assertEmbeddedFontsAreIntact(bytes);

    const text = (await extractPdfText(bytes)).join("\n");
    expect(text).toContain("Investment Confirmation");
    expect(text).not.toMatch(/certificate/i);
    expect(text).toContain("Amara Okafor");
    expect(text).toContain(investment.investor.investorRfid!);
    expect(text).toContain(investment.internalRef);
    expect(text).toContain(a.pkg.name);
    expect(text).toContain("USD 50,000.00");
    expect(text).toContain("3 years");
    expect(text).toContain(longDate(investment.startDate!));
    expect(text).toContain(longDate(investment.maturityDate!));
    expect(text).toContain("Quarterly");
    expect(text).toContain("Target annual return range");
    expect(text).toContain("14.00% – 17.00% a year");
    expect(text).toContain("Date issued");
    expect(text).toContain("Master Investment Management and Participation Agreement governs");
    expect(text).toMatch(/Returns are not\s+guaranteed/);
    expect(text).not.toMatch(ENGINE_WORDS);
    expect(text).not.toContain(a.user.email);
  });

  it("tells the investor once, in the app only, with a link to the document and no amount", async () => {
    const a = await createRealActivatedInvestment();
    expect(await generateInvestmentCertificate(a.investment.id)).toBe("created");
    expect(await generateInvestmentCertificate(a.investment.id)).toBe("exists");
    const row = await certificateOf(a.investment.id);
    const rows = await prisma.notification.findMany({ where: { userId: a.user.id, type: "investor.investment_certificate_ready" } });
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["in_app", "sent"]]);
    const bell = await request(app).get("/notifications").set(authHeaderFor(a.user.id));
    const item = bell.body.items.find((i: { type: string }) => i.type === "investor.investment_certificate_ready");
    expect(item.link).toEqual({ type: "statement", id: row.id });
    expect(item.title).toBe("Your investment confirmation is ready");
    expect(`${item.title} ${item.text}`).not.toMatch(/\d+\.\d{2}|USD|\$/);
  });

  it("is idempotent: two runs at once leave one confirmation and one file", async () => {
    const a = await createRealActivatedInvestment();
    const results = await Promise.all([generateInvestmentCertificate(a.investment.id), generateInvestmentCertificate(a.investment.id)]);
    expect([...results].sort()).toEqual(["created", "exists"]);
    expect(await prisma.statement.count({ where: { investmentId: a.investment.id, kind: "investment_certificate" } })).toBe(1);
    // and the database refuses a second one however it is written
    const row = await certificateOf(a.investment.id);
    await expect(prisma.statement.create({ data: { ...row, id: undefined, fileKey: "statements/x.pdf" } as never })).rejects.toThrow();
  });

  it("writes nothing for an investment that is not active yet, or has no signed return range (and the sweep leaves that one alone)", async () => {
    const { pkg } = await createReturnsPackage();
    const noRange = await createActiveFor(pkg.id, { start: "2026-01-01", roi: null });
    expect(await generateInvestmentCertificate(noRange.investment.id)).toBe("not_ready");
    expect((await findInvestmentCertificatesMissing()).map((r) => r.id)).not.toContain(noRange.investment.id);
    expect(await generateInvestmentCertificate("00000000-0000-4000-8000-000000000000")).toBe("not_ready");
    expect(await prisma.statement.count({ where: { kind: "investment_certificate" } })).toBe(0);
  });

  it("prints the tenure the dates span, and the signed maturity date after an early exit moved it", async () => {
    const { pkg } = await createReturnsPackage();
    const active = await createActiveFor(pkg.id, { start: "2026-01-01", maturity: "2031-01-01" });
    await prisma.$executeRaw`UPDATE investments SET original_maturity_date = maturity_date, maturity_date = '2027-03-31' WHERE id = ${active.investment.id}::uuid`;
    expect(await generateInvestmentCertificate(active.investment.id)).toBe("created");
    const row = await certificateOf(active.investment.id);
    expect(row.periodEnd!.toISOString().slice(0, 10)).toBe("2031-01-01");
    const text = await textOf(row.fileKey);
    expect(text).toContain("5 years");
    expect(text).toContain("1 January 2031");
    expect(text).not.toContain("31 March 2027");
  });
});

describe("the backstop", () => {
  it("finds an activated investment with no confirmation and queues it again", async () => {
    const a = await createRealActivatedInvestment();
    await getStatementsQueue().obliterate({ force: true }); // as if the enqueue after the activation had been lost
    expect((await findInvestmentCertificatesMissing()).map((r) => r.id)).toEqual([a.investment.id]);
    await runStatementsSweep();
    expect((await getStatementsQueue().getJob(investmentCertificateJobId(a.investment.id)))?.data).toEqual({ investmentId: a.investment.id });
    await generateInvestmentCertificate(a.investment.id);
    expect(await findInvestmentCertificatesMissing()).toEqual([]);
  });
});

describe("who sees it", () => {
  it("is in the investor's documents and downloadable by them alone; anyone else gets a 404", async () => {
    const a = await createRealActivatedInvestment();
    await generateInvestmentCertificate(a.investment.id);
    const row = await certificateOf(a.investment.id);
    const mine = authHeaderFor(a.user.id);
    const list = await request(app).get("/documents").set(mine);
    const item = list.body.documents.find((d: { kind: string }) => d.kind === "investment_certificate");
    expect(item).toMatchObject({ id: row.id, title: "Investment confirmation", investmentId: a.investment.id, internalRef: a.investment.internalRef, signingCertificateId: null });
    const dl = await request(app).get(`/documents/investment_certificate/${row.id}/download`).set(mine);
    expect(dl.status).toBe(200);
    expect(dl.body.filename).toBe(`Investment-Portal-investment-confirmation-${a.investment.internalRef}.pdf`);
    expect(sha256(Buffer.from(await (await fetch(dl.body.url)).arrayBuffer()))).toBe(row.contentHash);

    const other = await createRealActivatedInvestment({ fullName: "Someone Else" });
    const stranger = await request(app).get(`/documents/investment_certificate/${row.id}/download`).set(authHeaderFor(other.user.id));
    expect(stranger.status).toBe(404);
    // under another kind it is just as missing, for its owner too
    expect((await request(app).get(`/documents/payout_advice/${row.id}/download`).set(mine)).status).toBe(404);
  });
});
