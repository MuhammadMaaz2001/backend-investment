import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import ExcelJS from "exceljs";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { computeAum } from "../../src/dashboard/aum";
import { REPORT_XLSX_MAX_ROWS } from "../../src/config/constants";
import { REPORT_KINDS } from "../../src/reports/kinds";
import { buildFiles, neutralise } from "../../src/reports/files";
import { createMonthlyReports, generateReport, resolvePeriod } from "../../src/reports/service";
import { runMonthlyReports, runReportsSweep } from "../../src/jobs/reports";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { createUser } from "../factories/users";
import { createAgent, agentInvestorScenario, earlyExit, seedTiers } from "../factories/agents";
import { createFundedInvestment, createUnmatchedDeposit, createAdminWith } from "../factories/refunds";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";
import { activeInvestor } from "../factories/statements";
import { allText, figure, madeReport, reportApi, sheetRows, sumOf, thisMonth, today, workbookOf } from "../factories/reports";

// Reports (Slice 7.6): the five built first (AUM, payout, profit distribution, reconciliation, commission), each held against the LEDGER; stored as
// immutable snapshots, asked for on demand or made monthly, downloadable by a short link that is audited.

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

describe("who may ask for what", () => {
  it("finance admin, admin and super admin list the money kinds, ask for a report and read it; a compliance admin sees only the KYC report (the admin, with full compliance access, sees it too); investor, agent and anonymous cannot", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const admin = await createAdminWith(["admin"]);
    const sa = await createAdminWith(["super_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    const { user } = await createUser();
    const agent = await createAgent();
    const investor = { headers: authHeaderFor(user.id) };
    const kindsOf = async (who: { headers: object }) => (await reportApi.kinds(who)).body.kinds.map((k: { kind: string }) => k.kind);

    const money = ["aum", "payout", "profit_distribution", "reconciliation", "commission", "withdrawal", "investor", "agent_performance", "ledger_export", "package_performance", "category_allocation"];
    expect(await kindsOf(finance)).toEqual(money);
    expect(await kindsOf(admin)).toEqual(REPORT_KINDS.map((k) => k.kind));
    expect(await kindsOf(sa)).toEqual(REPORT_KINDS.map((k) => k.kind));
    expect(await kindsOf(compliance)).toEqual(["kyc_compliance"]);
    // `monthly` says which kinds the monthly job makes: every one but the ledger and audit log exports
    expect((await reportApi.kinds(sa)).body.kinds.map((k: { kind: string; monthly: boolean }) => [k.kind, k.monthly])).toEqual(REPORT_KINDS.map((k) => [k.kind, k.kind !== "ledger_export" && k.kind !== "audit_log_export"]));
    for (const who of [finance, admin, sa]) {
      expect((await reportApi.kinds(who)).body.kinds.find((k: { kind: string }) => k.kind === "aum")).toMatchObject({ input: "as_of", formats: ["pdf", "xlsx"], monthly: true });
      expect((await reportApi.list(who)).status).toBe(200);
    }
    const made = await reportApi.request(finance, { kind: "payout", month: thisMonth() });
    expect(made.status).toBe(202);
    expect(made.body.report).toMatchObject({ kind: "payout", status: "queued", source: "on_demand", files: [] });
    expect((await reportApi.get(admin, made.body.report.id)).status).toBe(200);
    expect((await reportApi.get(sa, made.body.report.id)).status).toBe(200);

    // A compliance admin reaches the reports, but none of the money ones.
    expect((await reportApi.list(compliance)).body).toMatchObject({ reports: [], total: 0 });
    expect((await reportApi.list(compliance, { kind: "payout" })).status).toBe(403);
    expect((await reportApi.request(compliance, { kind: "payout", month: thisMonth() })).status).toBe(403);
    expect((await reportApi.get(compliance, made.body.report.id)).status).toBe(403);
    for (const who of [investor, agent]) {
      expect((await reportApi.kinds(who)).status).toBe(403);
      expect((await reportApi.list(who)).status).toBe(403);
      expect((await reportApi.request(who, { kind: "payout", month: thisMonth() })).status).toBe(403);
      expect((await reportApi.get(who, made.body.report.id)).status).toBe(403);
      expect((await reportApi.download(who, made.body.report.id, made.body.report.id)).status).toBe(403);
    }
    expect((await request(app).get("/admin/reports")).status).toBe(401);
    expect((await request(app).post("/admin/reports").send({ kind: "payout", month: thisMonth() })).status).toBe(401);
    expect((await reportApi.get(finance, "not-a-uuid")).status).toBe(422);
    expect((await reportApi.get(finance, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("refuses a request that makes no sense, in words: the wrong shape for the kind, a future day, a backwards or over-long period, an unknown kind or field", async () => {
    const who = await createAdminWith(["finance_admin"]);
    const refused = async (body: Record<string, unknown>, status = 422) => expect((await reportApi.request(who, body)).status, JSON.stringify(body)).toBe(status);
    await refused({ kind: "aum" }); // needs a day
    await refused({ kind: "aum", asOf: today(), from: "2026-01-01", to: "2026-01-31" });
    await refused({ kind: "aum", asOf: today(), month: thisMonth() });
    await refused({ kind: "aum", asOf: "2999-01-01" });
    await refused({ kind: "payout" });
    await refused({ kind: "payout", asOf: today() });
    await refused({ kind: "payout", month: thisMonth(), from: "2026-01-01", to: "2026-01-31" });
    await refused({ kind: "payout", from: "2026-02-01", to: "2026-01-01" });
    await refused({ kind: "payout", from: "2026-01-01" });
    await refused({ kind: "payout", from: "2025-01-01", to: "2026-01-01" }); // a year and a day
    await refused({ kind: "payout", month: "2999-01" });
    await refused({ kind: "payout", month: "2026-13" });
    await refused({ kind: "nonsense", month: thisMonth() });
    await refused({ kind: "payout", month: thisMonth(), extra: true });
    expect((await reportApi.request(who, { kind: "payout", from: "2025-10-16", to: "2026-10-15" })).status).toBe(202); // exactly a year is allowed
    expect((await reportApi.request(who, { kind: "aum", asOf: today() })).status).toBe(202);
    expect((await reportApi.request(who, { kind: "aum", month: "2026-01" })).status).toBe(202); // the last day of January
    expect(resolvePeriod(REPORT_KINDS[0], { kind: "aum", month: "2026-01" }).end.toISOString().slice(0, 10)).toBe("2026-01-31");
    expect(await prisma.report.count()).toBe(3); // the three that were accepted
  });

  it("limits what one admin can ask for in an hour, with a Retry-After", async () => {
    const who = await createAdminWith(["finance_admin"]);
    for (let i = 0; i < 10; i++) expect((await reportApi.request(who, { kind: "payout", month: thisMonth() })).status).toBe(202);
    const eleventh = await reportApi.request(who, { kind: "payout", month: thisMonth() });
    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers["retry-after"])).toBeGreaterThan(0);
    // Another admin has their own allowance.
    expect((await reportApi.request(await createAdminWith(["admin"]), { kind: "payout", month: thisMonth() })).status).toBe(202);
  });
});

describe("the AUM report agrees with the ledger", () => {
  it("its figures are the ledger's, term by term; the identity balances; by category, package and investor each add up; the PDF is one page of the same figures", async () => {
    const a = await activeInvestor({ fullName: "Amara Okafor", principal: "250000.00" });
    await activeInvestor({ fullName: "Bola Adeyemi", principal: "100000.00" });
    const { id, admin } = await madeReport({ kind: "aum", asOf: today() });
    const aum = await computeAum();
    const wb = await workbookOf(id);

    expect(figure(wb, "Summary", "Capital locked (investors)")).toBe(Number(aum.capitalLocked.amount));
    expect(figure(wb, "Summary", "Capital deployed (categories)")).toBe(Number(aum.capitalDeployed.amount));
    expect(figure(wb, "Summary", "Company advance outstanding")).toBe(Number(aum.identity.left.payoutAdvance));
    expect(figure(wb, "Summary", "Money held in suspense")).toBe(Number(aum.moneyInSuspense.amount));
    expect(figure(wb, "Summary", "Difference between the two sides of the identity")).toBe(0);
    expect(Number(aum.capitalLocked.amount)).toBe(350000);

    const identity = sheetRows(wb, "Identity");
    const totals = identity.filter((r) => r["Term"] === "Total");
    expect(totals).toHaveLength(2);
    expect(Number(totals[0]["Amount (USD)"])).toBe(Number(totals[1]["Amount (USD)"]));
    expect(Number(identity.find((r) => r["Term"] === "Commission payable")!["Amount (USD)"])).toBe(Number(aum.identity.right.commissionPayable));

    expect(sumOf(sheetRows(wb, "By category"), "Capital deployed (USD)")).toBe(350000);
    expect(sumOf(sheetRows(wb, "By package"), "Capital locked (USD)")).toBe(350000);
    const investors = sheetRows(wb, "By investor");
    expect(investors).toHaveLength(2);
    expect(sumOf(investors, "Capital locked")).toBe(350000);
    expect(investors.find((r) => r["Investor"] === "Amara Okafor")!["RFID"]).toBe((await prisma.investorProfile.findUniqueOrThrow({ where: { id: a.investorProfile.id } })).investorRfid);

    // The PDF carries the same headline figures.
    const pdf = await prisma.reportFile.findFirstOrThrow({ where: { reportId: id, format: "pdf" } });
    const text = (await extractPdfText(await getObjectBytes(pdf.fileKey))).join("\n");
    expect(text).toContain("AUM Report");
    expect(text).toContain("USD 350,000.00");

    // A download link serves the real file, and is audited with ids only.
    const files = (await reportApi.get(admin, id)).body.report.files as { id: string; format: string; fileName: string }[];
    expect(files.map((f) => f.format)).toEqual(["pdf", "xlsx"]);
    const xlsxFile = files.find((f) => f.format === "xlsx")!;
    const link = await reportApi.download(admin, id, xlsxFile.id);
    expect(link.status).toBe(200);
    expect(link.body.expiresInSeconds).toBe(300);
    expect(Buffer.from(await (await fetch(link.body.url)).arrayBuffer()).subarray(0, 2).toString()).toBe("PK");
    const audits = await prisma.auditLog.findMany({ where: { action: "report_downloaded", entityId: id } });
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].details!)).toEqual({ fileId: xlsxFile.id, format: "xlsx" });
  });

  it("is as of the day asked for: a past day shows what the ledger said then, and later postings do not change it", async () => {
    const before = await madeReport({ kind: "aum", asOf: yesterday() });
    expect(figure(await workbookOf(before.id), "Summary", "Capital locked (investors)")).toBe(0);
    await activeInvestor({ principal: "250000.00" });
    const after = await madeReport({ kind: "aum", asOf: yesterday() });
    expect(figure(await workbookOf(after.id), "Summary", "Capital locked (investors)")).toBe(0); // posted today, not yesterday
    expect(figure(await workbookOf(before.id), "Summary", "Capital locked (investors)")).toBe(0); // the first report is unchanged
    const now = await madeReport({ kind: "aum", asOf: today() });
    expect(figure(await workbookOf(now.id), "Summary", "Capital locked (investors)")).toBe(250000);
  });
});

describe("the payout report agrees with the ledger", () => {
  it("lists what was paid in the period with the ledger's figure for the same payouts, no bank detail, and the open lines apart", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" });
    const batch = await approvedBatch(s);
    await sendApproved();
    await settlement(batch.lines[0].id, "payout.transfer.paid");
    const line = await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } });
    expect(line.status).toBe("paid");

    const { id } = await madeReport({ kind: "payout", month: thisMonth() });
    const wb = await workbookOf(id);
    const net = Number(line.netAmount);
    expect(net).toBeGreaterThan(0);
    expect(figure(wb, "Summary", "Paid in the period: net")).toBe(net);
    expect(figure(wb, "Summary", "The same payouts per the ledger (debit to profit payable)")).toBe(net);
    expect(figure(wb, "Summary", "Paid in the period: gross")).toBe(Number(line.grossAmount));
    const paid = sheetRows(wb, "Paid");
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ Investor: "Amara Okafor", Investment: s.investor.investment.internalRef, Status: "paid" });
    expect(Number(paid[0]["Net"])).toBe(net);
    expect(sheetRows(wb, "Open lines")).toHaveLength(0);

    // Nothing that could identify an account or reach the investor.
    const bank = (await prisma.investingAccount.findFirstOrThrow({ where: { investorId: s.investor.investorProfile.id } })).bankDetails as { iban?: string; accountNumber?: string };
    const text = allText(wb);
    for (const secret of [bank.iban, bank.accountNumber, s.investor.user.email]) if (secret) expect(text).not.toContain(secret);

    // Another month has none of it.
    const other = await madeReport({ kind: "payout", from: "2026-01-01", to: "2026-01-31" });
    expect(figure(await workbookOf(other.id), "Summary", "Paid in the period: net")).toBe(0);
  });
});

describe("the profit distribution report agrees with the ledger", () => {
  it("is dated by the period each belongs to, shows the day it was published, and its credited total is the ledger's credit to profit accrued", async () => {
    const s = await dueQuarterScenario({ principal: "100000.00" }); // Q1 2026 (1 Jan - 31 Mar) published and accrued
    const credited = (await prisma.distribution.findMany({ where: { investmentId: s.investor.investment.id } })).reduce((t, d) => t + Number(d.creditedAmount), 0);
    expect(credited).toBeGreaterThan(0);

    const { id } = await madeReport({ kind: "profit_distribution", from: "2026-03-01", to: "2026-03-31" });
    const wb = await workbookOf(id);
    expect(figure(wb, "Summary", "Distributions in force: credited to investors")).toBe(Math.round(credited * 100) / 100);
    expect(figure(wb, "Summary", "The same distributions per the ledger (credit to profit accrued)")).toBe(Math.round(credited * 100) / 100);
    const rows = sheetRows(wb, "Distributions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ Investor: "Amara Okafor", Investment: s.investor.investment.internalRef, Status: "accrued" });
    expect((rows[0]["Period end"] as Date).toISOString().slice(0, 10)).toBe("2026-03-31");
    expect(rows[0]["Published on"]).toBeInstanceOf(Date); // the publish date is a column, not the basis
    expect(Number(rows[0]["Days in period"])).toBe(90);
    expect(sumOf(sheetRows(wb, "By package"), "Credited")).toBe(Math.round(credited * 100) / 100);
    // Gross = investor's share + the company's share.
    expect(Math.round((Number(rows[0]["Investor's share"]) + Number(rows[0]["Company's share"])) * 100) / 100).toBe(Number(rows[0]["Gross profit"]));

    // By the period's end, not the day it was published: January's report has nothing, and neither does one for the month it was published in.
    const january = await madeReport({ kind: "profit_distribution", from: "2026-01-01", to: "2026-01-31" });
    expect(sheetRows(await workbookOf(january.id), "Distributions")).toHaveLength(0);
    const publishedMonth = await madeReport({ kind: "profit_distribution", month: thisMonth() });
    expect(sheetRows(await workbookOf(publishedMonth.id), "Distributions")).toHaveLength(0);
  });
});

describe("the reconciliation report agrees with the ledger", () => {
  it("counts the month's deposits by how they were reconciled, ties them to the ledger, and shows the suspense account and what still needs a person", async () => {
    const funded = await createFundedInvestment({ principal: "50000.00" });
    const stray = await createUnmatchedDeposit({ amount: 12345.67, payerName: "Jane Q Sender" });
    const { id } = await madeReport({ kind: "reconciliation", month: thisMonth() });
    const wb = await workbookOf(id);
    const aum = await computeAum();

    expect(figure(wb, "Summary", "Deposits received (USD)")).toBe(62345.67);
    expect(figure(wb, "Summary", "Deposits received (USD)", "Count")).toBe(2);
    expect(figure(wb, "Summary", "Applied to investments, per the ledger (deposits received)")).toBe(50000);
    expect(figure(wb, "Summary", "Money in suspense at the end of the period")).toBe(Number(aum.moneyInSuspense.amount));
    expect(figure(wb, "Summary", "Money in suspense at the end of the period")).toBe(12345.67);
    expect(figure(wb, "Summary", "Movement of the suspense account in the period")).toBe(12345.67);
    expect(figure(wb, "Summary", "Reconciliations still needing a person when this report was read", "Count")).toBe(1);

    const deposits = sheetRows(wb, "Deposits");
    expect(deposits).toHaveLength(2);
    expect(deposits.find((r) => r["Investment"] === funded.investment.internalRef)).toMatchObject({ Reconciliation: "matched" });
    expect(deposits.find((r) => r["Payer"] === "Jane Q Sender")).toMatchObject({ Reconciliation: "exception" });
    expect(sheetRows(wb, "Needs a person").map((r) => r["Payer"])).toEqual(["Jane Q Sender"]);
    expect(stray.reconciliation).toBeDefined();
    // An earlier month shows none of it, and no suspense balance yet.
    const earlier = await madeReport({ kind: "reconciliation", from: "2026-01-01", to: "2026-01-31" });
    const ew = await workbookOf(earlier.id);
    expect(figure(ew, "Summary", "Deposits received (USD)")).toBe(0);
    expect(figure(ew, "Summary", "Money in suspense at the end of the period")).toBe(0);
  });
});

describe("the commission report agrees with the ledger", () => {
  it("per agent: recorded, taken back, and owed at the end of the period as the ledger holds it; one row per commission, no email or bank detail", async () => {
    await seedTiers();
    const agent = await createAgent({ name: "Ngozi Eze" });
    const s = await agentInvestorScenario(agent);
    const first = await s.activate("250000.00"); // 6,250.00
    await s.activate("250000.00"); //              7,500.00
    await earlyExit(first.id); //                  the first is taken back

    const { id } = await madeReport({ kind: "commission", month: thisMonth() });
    const wb = await workbookOf(id);
    const aum = await computeAum();
    expect(figure(wb, "Summary", "Commission recorded in the period")).toBe(13750);
    expect(figure(wb, "Summary", "Commission taken back in the period")).toBe(6250);
    expect(figure(wb, "Summary", "Owed to agents at the end of the period, per the ledger (commission payable)")).toBe(Number(aum.identity.right.commissionPayable));
    expect(Number(aum.identity.right.commissionPayable)).toBe(7500);

    const byAgent = sheetRows(wb, "By agent");
    expect(byAgent).toHaveLength(1);
    expect(byAgent[0]).toMatchObject({ "Agent code": agent.agent.agentCode, Agent: "Ngozi Eze", "Commissions recorded": 2 });
    expect(Number(byAgent[0]["Owed at period end"])).toBe(7500);

    const rows = sheetRows(wb, "Commissions");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r["Status now"]).sort()).toEqual(["accrued", "clawed_back"]);
    expect(sumOf(rows, "Commission")).toBe(13750);
    const text = allText(wb);
    expect(text).not.toContain(agent.user.email);
    expect(text).not.toContain("GB82WEST");
  });
});

describe("a report is a snapshot, made once, stored and never changed", () => {
  it("making it twice makes one set of files; a ready report and its files cannot be changed or deleted, even directly", async () => {
    await activeInvestor();
    const { id } = await madeReport({ kind: "aum", asOf: today() });
    expect(await generateReport(id)).toBe("skipped");
    const files = await prisma.reportFile.findMany({ where: { reportId: id } });
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(f.fileKey).toMatch(/^reports\/[A-Za-z0-9_-]{32}\.(xlsx|pdf)$/);
      expect(f.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(Number(f.sizeBytes)).toBeGreaterThan(0);
    }
    const report = await prisma.report.findUniqueOrThrow({ where: { id } });
    expect(report).toMatchObject({ status: "ready", attempts: 1 });
    expect(report.dataAsOf).not.toBeNull();
    await expect(prisma.report.update({ where: { id }, data: { errorCode: "X" } })).rejects.toThrow(/never changed/);
    await expect(prisma.report.delete({ where: { id } })).rejects.toThrow(/never deleted/);
    await expect(prisma.reportFile.update({ where: { id: files[0].id }, data: { fileName: "x.xlsx" } })).rejects.toThrow(/never changed or deleted/);
    await expect(prisma.reportFile.delete({ where: { id: files[0].id } })).rejects.toThrow(/never changed or deleted/);
  });

  it("asking again makes a new report and keeps the old one", async () => {
    const who = await createAdminWith(["finance_admin"]);
    const one = await madeReport({ kind: "payout", month: thisMonth() }, who);
    const two = await madeReport({ kind: "payout", month: thisMonth() }, who);
    expect(two.id).not.toBe(one.id);
    const refs = (await prisma.report.findMany({ orderBy: { createdAt: "asc" } })).map((r) => r.reference);
    expect(refs).toEqual([`RP-PAYOUT-${thisMonth().replace("-", "")}-1`, `RP-PAYOUT-${thisMonth().replace("-", "")}-2`]);
    expect((await reportApi.list(who, { kind: "payout", month: thisMonth() })).body.total).toBe(2);
  });

  it("a report that fails is tried three times, then marked failed with a plain message, and the admin who asked is told; nothing is left in storage", async () => {
    const who = await createAdminWith(["finance_admin"]);
    const res = await reportApi.request(who, { kind: "payout", month: thisMonth() });
    const id = res.body.report.id as string;
    const spy = vi.spyOn(REPORT_KINDS[1], "generate").mockRejectedValue(new Error("boom"));
    await expect(generateReport(id)).rejects.toThrow("boom");
    expect((await prisma.report.findUniqueOrThrow({ where: { id } })).status).toBe("queued"); // back in line for the retry
    await expect(generateReport(id)).rejects.toThrow("boom");
    expect(await generateReport(id)).toBe("failed");
    spy.mockRestore();
    const failed = await reportApi.get(who, id);
    expect(failed.body.report).toMatchObject({ status: "failed", files: [], error: { code: "REPORT_FAILED" } });
    expect(failed.body.report.error.message).toMatch(/could not be produced/);
    expect(await prisma.reportFile.count({ where: { reportId: id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: who.user.id, type: "reports.failed" } })).toBe(1); // the bell (not emailed)
    expect(await generateReport(id)).toBe("skipped"); // failed is final; ask again for a new one
    expect(await prisma.auditLog.count({ where: { action: "report_failed", entityId: id } })).toBe(1);
  });

  it("tells the admin who asked when it is ready", async () => {
    const { id, admin } = await madeReport({ kind: "payout", month: thisMonth() });
    const rows = await prisma.notification.findMany({ where: { userId: admin.user.id, type: "reports.ready" }, orderBy: { channel: "asc" } });
    expect(rows.map((r) => r.channel)).toEqual(["in_app"]); // the bell (not emailed)
    expect(JSON.stringify(rows.map((r) => r.payload))).toContain(id);
    expect(await prisma.auditLog.count({ where: { action: "report_generated", entityId: id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "report_requested", entityId: id } })).toBe(1);
  });

  it("a download of a file that is not that report's, or a report that is not ready, is a 404", async () => {
    const who = await createAdminWith(["finance_admin"]);
    const a = await madeReport({ kind: "payout", month: thisMonth() }, who);
    const b = await madeReport({ kind: "payout", month: thisMonth() }, who);
    const fileOfB = await prisma.reportFile.findFirstOrThrow({ where: { reportId: b.id } });
    expect((await reportApi.download(who, a.id, fileOfB.id)).status).toBe(404);
    const queued = await reportApi.request(who, { kind: "payout", month: thisMonth() });
    expect((await reportApi.download(who, queued.body.report.id, fileOfB.id)).status).toBe(404);
  });
});

describe("the monthly job", () => {
  it("makes one report of each monthly kind for the month just ended (a day's report as of its last day), a second run makes none more, and every one comes out valid even for an empty month", async () => {
    const now = new Date();
    const monthly = REPORT_KINDS.filter((k) => k.monthly);
    expect(REPORT_KINDS.filter((k) => !k.monthly).map((k) => k.kind)).toEqual(["ledger_export", "audit_log_export"]);
    const ids = await runMonthlyReports(now);
    expect(ids).toHaveLength(monthly.length);
    expect(await runMonthlyReports(now)).toEqual(ids);
    expect(await prisma.report.count()).toBe(monthly.length);
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    const reports = await prisma.report.findMany({ orderBy: { reference: "asc" } });
    for (const r of reports) {
      expect(r).toMatchObject({ source: "scheduled", requestedBy: null, status: "queued" });
      if (REPORT_KINDS.find((k) => k.kind === r.kind)!.input === "as_of") expect([r.periodStart.toISOString(), r.periodEnd.toISOString()]).toEqual([last.toISOString(), last.toISOString()]);
      else expect([r.periodStart.toISOString(), r.periodEnd.toISOString()]).toEqual([previous.toISOString(), last.toISOString()]);
    }
    expect(await createMonthlyReports(now)).toHaveLength(monthly.length);
    expect(await prisma.report.count()).toBe(monthly.length);
    await runReportsSweep(); // queues them again under the same ids: nothing throws, nothing is duplicated

    for (const id of ids) expect(await generateReport(id)).toBe("ready");
    for (const r of await prisma.report.findMany({ include: { files: true } })) {
      expect(r.status).toBe("ready");
      expect(r.files.length).toBeGreaterThan(0);
      const sheet = await workbookOf(r.id);
      expect(sheet.worksheets.length).toBeGreaterThan(0);
    }
    const aum = await prisma.report.findFirstOrThrow({ where: { kind: "aum" } });
    expect(figure(await workbookOf(aum.id), "Summary", "Capital locked (investors)")).toBe(0);
  });
});

describe("the files", () => {
  it("neutralise text a spreadsheet could take for a formula, in Excel and in CSV", async () => {
    expect(neutralise("=HYPERLINK(\"x\")")).toBe("'=HYPERLINK(\"x\")");
    for (const bad of ["+1", "-2", "@x", "\tx"]) expect(neutralise(bad)).toBe(`'${bad}`);
    expect(neutralise("Amara")).toBe("Amara");
    const files = await buildFiles(
      "test",
      { sheets: [{ name: "S", detail: false, columns: [{ header: "Name", key: "n", kind: "text" }, { header: "Amount", key: "a", kind: "money" }], rows: [{ n: "=cmd()", a: -5.5 }] }] },
      new Date(),
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(files[0].bytes as unknown as ArrayBuffer);
    expect(wb.getWorksheet("S")!.getRow(3).getCell(1).value).toBe("'=cmd()"); // row 2 is the "Data read at" line
    expect(wb.getWorksheet("S")!.getRow(3).getCell(2).value).toBe(-5.5); // a number stays a number
  });

  it("a detail list over the limit is written as CSV (with a note in the Excel), the way the plan says", async () => {
    const rows = Array.from({ length: REPORT_XLSX_MAX_ROWS + 1 }, (_, i) => ({ n: i === 0 ? "=bad()" : `row ${i}`, a: i }));
    const files = await buildFiles("big", { sheets: [{ name: "Detail", detail: true, columns: [{ header: "Name", key: "n", kind: "text" }, { header: "Amount", key: "a", kind: "money" }], rows }] }, new Date());
    expect(files.map((f) => f.format)).toEqual(["xlsx", "csv"]);
    const csv = files[1].bytes.toString("utf8");
    expect(csv.startsWith("﻿Name,Amount\r\n'=bad(),0.00\r\n")).toBe(true);
    expect(files[1].rowCount).toBe(REPORT_XLSX_MAX_ROWS + 1);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(files[0].bytes as unknown as ArrayBuffer);
    expect(String(wb.getWorksheet("Detail")!.getRow(3).getCell(1).value)).toMatch(/too many for Excel/);
  }, 60_000);
});

describe("nothing here reaches an investor", () => {
  it("an investor's own responses never carry a report", async () => {
    const { user } = await createUser();
    const docs = await request(app).get("/documents").set(authHeaderFor(user.id));
    expect(JSON.stringify(docs.body)).not.toMatch(/report/i);
  });
});
