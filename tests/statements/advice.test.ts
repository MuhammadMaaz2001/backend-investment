import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { adviceJobId, getStatementsQueue, runStatementsSweep } from "../../src/jobs/statements";
import { findPaidPayoutsWithoutAdvice, generatePayoutAdvice } from "../../src/statements/service";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { createApprovedInvestor } from "../factories/users";
import { approvedBatch, buildAsOf, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";

// The payout advice: one per paid payout, written after the settlement has committed, kept privately under a random
// key, hashed, and downloadable only by its owner through a link that expires within a minute.

const asInvestor = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function paidPayout() {
  const s = await dueQuarterScenario({ rate: "22" });
  await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { investorRfid: "BX-RFID-482913" } });
  const batch = await approvedBatch(s);
  expect(await sendApproved()).toBe(1);
  await settlement(batch.lines[0].id, "payout.transfer.paid");
  const payout = await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } });
  expect(payout.status).toBe("paid");
  return { ...s, payout };
}

describe("when a payout is paid", () => {
  it("the settlement queues its advice after it commits, and the advice is not written inside the settlement", async () => {
    const s = await paidPayout();
    const job = await getStatementsQueue().getJob(adviceJobId(s.payout.id));
    expect(job?.name).toBe("advice");
    expect(job?.data).toEqual({ payoutId: s.payout.id });
    expect(await prisma.statement.count()).toBe(0); // the job writes it, not the settlement
  });
});

describe("generatePayoutAdvice: telling the investor", () => {
  it("writes one 'statement ready' bell entry, linked to the document, by the run that wrote it and never again; no email", async () => {
    const s = await paidPayout();
    expect(await generatePayoutAdvice(s.payout.id)).toBe("created");
    expect(await generatePayoutAdvice(s.payout.id)).toBe("exists");
    const statement = await prisma.statement.findFirstOrThrow({ where: { payoutId: s.payout.id } });
    const rows = await prisma.notification.findMany({ where: { userId: s.investor.user.id, type: "investor.statement_ready" } });
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["in_app", "sent"]]);
    const bell = await request(app).get("/notifications").set(asInvestor(s.investor.user.id));
    const item = bell.body.items.find((i: { type: string }) => i.type === "investor.statement_ready");
    expect(item.link).toEqual({ type: "statement", id: statement.id });
    expect(`${item.title} ${item.text}`).not.toMatch(/\d+\.\d{2}|USD|\$/);
  });
});

describe("generatePayoutAdvice", () => {
  it("writes a private, hashed PDF with the investor's RFID, the payout and the period, and no figure of the returns engine", async () => {
    const s = await paidPayout();
    expect(await generatePayoutAdvice(s.payout.id)).toBe("created");

    const row = await prisma.statement.findFirstOrThrow({ where: { payoutId: s.payout.id } });
    expect(row).toMatchObject({ kind: "payout_advice", investorId: s.investor.investorProfile.id, investmentId: s.investor.investment.id });
    expect(row.periodStart.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(row.periodEnd.toISOString().slice(0, 10)).toBe("2026-03-31");

    // a random key: nothing in it comes from any id
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    for (const id of [s.payout.id, s.investor.investorProfile.id, s.investor.investment.id, row.id, s.investor.user.id]) expect(row.fileKey).not.toContain(id);

    const bytes = await getObjectBytes(row.fileKey);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(row.contentHash).toBe(sha256(bytes));
    expect(await assertEmbeddedFontsAreIntact(bytes)).toBe(3);

    const text = (await extractPdfText(bytes)).join("\n");
    expect(text).toContain("Payout Advice");
    expect(text).toContain("BX-RFID-482913");
    expect(text).toContain(s.investor.investment.internalRef);
    expect(text).toContain("Amara Okafor");
    expect(text).toContain(`USD ${Number(s.payout.netAmount).toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
    expect(text).toContain("1 January 2026 to 31 March 2026");
    expect(text).not.toMatch(/buffer|advance|floor|cap\b|the company's share|investor share|split|rate/i);
    // none of the figures the engine worked out for the period is on it
    for (const d of await prisma.distribution.findMany()) {
      for (const v of [d.grossAmount, d.actualInvestorShare, d.bricketxShare, d.floorAmount, d.capAmount]) {
        if (!v.eq(s.payout.netAmount)) expect(text.includes(v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ","))).toBe(false);
      }
    }
  });

  it("is idempotent: a second run, and two at once, leave exactly one advice and one file", async () => {
    const s = await paidPayout();
    const results = await Promise.all([generatePayoutAdvice(s.payout.id), generatePayoutAdvice(s.payout.id)]);
    expect([...results].sort()).toEqual(["created", "exists"]);
    expect(await generatePayoutAdvice(s.payout.id)).toBe("exists");
    expect(await prisma.statement.count({ where: { payoutId: s.payout.id } })).toBe(1);
    const row = await prisma.statement.findFirstOrThrow({ where: { payoutId: s.payout.id } });
    expect((await getObjectBytes(row.fileKey)).length).toBeGreaterThan(1000);
  });

  it("writes nothing for a payout that is not paid", async () => {
    const s = await dueQuarterScenario({ rate: "22" });
    await buildAsOf(new Date("2026-04-01T00:00:00Z"), s.maker.user.id);
    const line = await prisma.payout.findFirstOrThrow();
    expect(line.status).toBe("scheduled");
    expect(await generatePayoutAdvice(line.id)).toBe("not_paid");
    expect(await generatePayoutAdvice("00000000-0000-4000-8000-000000000000")).toBe("not_paid");
    expect(await prisma.statement.count()).toBe(0);
  });

  it("leaves a gap where a name cannot be printed, and still writes the advice", async () => {
    const s = await paidPayout();
    await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { fullName: "محمد علي" } });
    expect(await generatePayoutAdvice(s.payout.id)).toBe("created");
    const row = await prisma.statement.findFirstOrThrow({ where: { payoutId: s.payout.id } });
    const text = (await extractPdfText(await getObjectBytes(row.fileKey))).join("\n");
    expect(text).toContain("Shown in your Investment Portal account");
    expect(text).toContain("BX-RFID-482913");
  });
});

describe("the backstop", () => {
  it("finds a paid payout with no advice and queues it again", async () => {
    const s = await paidPayout();
    expect(await findPaidPayoutsWithoutAdvice()).toEqual([{ id: s.payout.id }]);
    await getStatementsQueue().obliterate({ force: true }); // as if the enqueue after the settlement had been lost
    // (The sweep also hands over the investment's own documents, so its total is not the advice alone.)
    expect(await runStatementsSweep()).toBeGreaterThanOrEqual(1);
    expect((await getStatementsQueue().getJob(adviceJobId(s.payout.id)))?.name).toBe("advice");

    await generatePayoutAdvice(s.payout.id);
    expect(await findPaidPayoutsWithoutAdvice()).toEqual([]);
    await getStatementsQueue().obliterate({ force: true });
    await runStatementsSweep();
    expect(await getStatementsQueue().getJob(adviceJobId(s.payout.id))).toBeFalsy();
  });
});

describe("what is stored cannot be changed", () => {
  it("refuses any update of a statement, and an advice without a payout (or a statement with one)", async () => {
    const s = await paidPayout();
    await generatePayoutAdvice(s.payout.id);
    await expect(prisma.$executeRaw`UPDATE statements SET content_hash = 'tampered'`).rejects.toThrow(/never changed/);
    await expect(
      prisma.statement.create({ data: { investorId: s.investor.investorProfile.id, kind: "payout_advice", periodStart: new Date("2026-01-01"), periodEnd: new Date("2026-01-31"), fileKey: "x", contentHash: "y", generatedAt: new Date() } }),
    ).rejects.toThrow();
    await expect(
      prisma.statement.create({ data: { investorId: s.investor.investorProfile.id, kind: "transaction_ledger", payoutId: s.payout.id, periodStart: new Date("2026-01-01"), periodEnd: new Date("2026-01-31"), fileKey: "x", contentHash: "y", generatedAt: new Date() } }),
    ).rejects.toThrow();
  });
});

describe("downloading an advice", () => {
  it("gives the owner a link that works for under a minute, and nobody else anything", async () => {
    const s = await paidPayout();
    await generatePayoutAdvice(s.payout.id);
    const row = await prisma.statement.findFirstOrThrow({ where: { payoutId: s.payout.id } });
    const owner = asInvestor(s.investor.user.id);

    const listed = await request(app).get("/documents").set(owner);
    expect(listed.status).toBe(200);
    const doc = listed.body.documents.find((d: { kind: string }) => d.kind === "payout_advice");
    expect(doc).toMatchObject({ id: row.id, title: "Payout advice", investmentId: s.investor.investment.id, internalRef: s.investor.investment.internalRef, periodStart: "2026-01-01", periodEnd: "2026-03-31" });
    expect(JSON.stringify(listed.body)).not.toContain(row.fileKey); // the list names no file

    const res = await request(app).get(`/documents/payout_advice/${row.id}/download`).set(owner);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body).toMatchObject({ expiresInSeconds: 60 });
    expect(res.body.filename).toMatch(/^Investment-Portal-payout-advice-.*\.pdf$/);
    const url = new URL(res.body.url);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(url.searchParams.get("response-content-disposition")).toContain("attachment");
    const fetched = Buffer.from(await (await fetch(res.body.url)).arrayBuffer());
    expect(sha256(fetched)).toBe(row.contentHash);

    // someone else, the same id under another kind, an id that does not exist, and no one at all
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const stranger = await request(app).get(`/documents/payout_advice/${row.id}/download`).set(asInvestor(other.user.id));
    const missing = await request(app).get(`/documents/payout_advice/00000000-0000-4000-8000-000000000000/download`).set(asInvestor(other.user.id));
    expect(stranger.status).toBe(404);
    expect(stranger.body).toEqual(missing.body);
    expect((await request(app).get(`/documents/statement/${row.id}/download`).set(owner)).status).toBe(404);
    expect((await request(app).get(`/documents/agreement/${row.id}/download`).set(owner)).status).toBe(404);
    expect((await request(app).get(`/statements/${row.id}/download`).set(owner)).status).toBe(404); // not an account statement
    expect((await request(app).get(`/documents/payout_advice/${row.id}/download`)).status).toBe(401);
    expect((await request(app).get(`/documents/payslip/${row.id}/download`).set(owner)).status).toBe(422);
    expect((await request(app).get("/documents").set(asInvestor(other.user.id))).body).toEqual({ documents: [] });
  });
});
