import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { computeAum } from "../../src/dashboard/aum";
import { expectNothingSensitive } from "../helpers/reportScan";
import { createUser } from "../factories/users";
import { ensureKycProfile } from "../factories/kyc";
import { createAgent, agentInvestorScenario, seedTiers } from "../factories/agents";
import { activeInvestor } from "../factories/statements";
import { figure, madeReport, sheetRows, today, workbookOf } from "../factories/reports";

// The investor report (Slice 7.6): every investor as they stood at the end of a day; "now" columns say so; nothing personal beyond name and country.

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

describe("the investor report", () => {
  it("one row per investor with the ledger's balances on the day, the agent on the day and the 'now' columns; no risk level, nothing sensitive", async () => {
    const a = await activeInvestor({ fullName: "Amara Okafor", principal: "250000.00" });
    const idNumber = "P98765432";
    const taxId = "TX-55-4433-21";
    await prisma.investorProfile.update({
      where: { id: a.investorProfile.id },
      data: { phone: "+447700900123", address: "12 Hidden Lane, Leeds", nextOfKinName: "Chidi Okafor", nextOfKinEmail: "chidi@example.org", identityDocumentType: "passport", identityDocumentNumber: idNumber, taxId },
    });
    await ensureKycProfile(a.investorProfile.id, { riskLevel: "high", suggestedRiskLevel: "high", isPep: true, pepDetails: "Minister of something" });
    const fresh = await createUser({ fullName: "Bola Adeyemi" }); // registered, nothing else
    await seedTiers();
    const agent = await createAgent({ name: "Ngozi Eze" });
    const s = await agentInvestorScenario(agent, { fullName: "Chika Obi" });
    await s.activate("300000.00");

    const { id } = await madeReport({ kind: "investor", asOf: today() });
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "Investors"]);
    expect((wb.getWorksheet("Investors")!.getRow(1).values as unknown[]).slice(1)).toEqual([
      "Investor", "RFID", "Type", "Company name", "Country", "Nationality", "Registered on", "Account status now", "KYC status now", "KYC approved on", "Premium now",
      "Agent on the day", "First activated on", "Investments standing on the day", "Capital committed", "Capital locked", "Profit accrued", "Profit payable", "Withdrawable",
      "Pending withdrawal", "Payouts paid to date (net)", "Bank account on file now", "Bank check now",
    ]);
    const rows = sheetRows(wb, "Investors");
    const amara = rows.find((r) => r.Investor === "Amara Okafor")!;
    expect(amara).toMatchObject({ "Investments standing on the day": 1, "Agent on the day": "", "Bank account on file now": "Yes" });
    expect(Number(amara["Capital locked"])).toBe(250000);
    expect(amara.RFID).toMatch(/^BX-RFID-\d{6}$/);
    expect(rows.find((r) => r.Investor === "Bola Adeyemi")).toMatchObject({ "KYC status now": "Not started", "Investments standing on the day": 0, "Bank account on file now": "No" });
    expect(rows.find((r) => r.Investor === "Chika Obi")).toMatchObject({ "Agent on the day": agent.agent.agentCode });
    expect(figure(wb, "Summary", "Capital locked on the day, per the ledger")).toBe(Number((await computeAum()).capitalLocked.amount));
    expect(figure(wb, "Summary", "Investors registered", "Count")).toBe(rows.length);

    const text = await expectNothingSensitive(id, [idNumber, taxId, "12 Hidden Lane", "Chidi Okafor", "Minister of something", a.user.email, fresh.user.email, agent.user.email]);
    expect(text).not.toMatch(/risk/i);
    expect(text).not.toMatch(/\bPEP\b/);
  });

  it("is as of the day asked for: an investment activated today is not standing, nor its capital locked, on yesterday's report", async () => {
    await activeInvestor({ fullName: "Amara Okafor", principal: "100000.00" });
    const before = await madeReport({ kind: "investor", asOf: yesterday() });
    const wb = await workbookOf(before.id);
    // Registered today too, so not on yesterday's report at all.
    expect(sheetRows(wb, "Investors")).toHaveLength(0);
    expect(figure(wb, "Summary", "Capital locked on the day, per the ledger")).toBe(0);
    await prisma.investorProfile.updateMany({ data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
    const again = await madeReport({ kind: "investor", asOf: yesterday() });
    const row = sheetRows(await workbookOf(again.id), "Investors")[0];
    expect(row).toMatchObject({ Investor: "Amara Okafor", "Investments standing on the day": 0 });
    expect(Number(row["Capital locked"])).toBe(0);
  });

  it("is asked for as of a day, not a period", async () => {
    const { reportApi } = await import("../factories/reports");
    const { createAdminWith } = await import("../factories/refunds");
    const who = await createAdminWith(["finance_admin"]);
    expect((await reportApi.request(who, { kind: "investor", from: "2026-01-01", to: "2026-01-31" })).status).toBe(422);
  });
});
