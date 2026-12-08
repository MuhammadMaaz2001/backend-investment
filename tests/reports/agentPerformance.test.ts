import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { extractPdfText } from "../helpers/pdfText";
import { expectNothingSensitive } from "../helpers/reportScan";
import { AGENT_BANK, agentInvestorScenario, createAgent, earlyExit, seedTiers } from "../factories/agents";
import { createUser } from "../factories/users";
import { figure, madeReport, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The agent performance report (Slice 7.6): per agent, investors, capital, commission and capability; the PDF has totals per agent only.

describe("the agent performance report", () => {
  it("per agent: investors linked, pipeline now, capital activated and counting, early exits and commission; investor detail in Excel only; nothing sensitive", async () => {
    await seedTiers();
    const agent = await createAgent({ name: "Ngozi Eze" });
    await prisma.agentProfile.update({ where: { id: agent.agent.id }, data: { licenceNumber: "LIC-44556677", licenceAuthority: "Lagos Securities Board", licenceExpiresOn: new Date("2027-03-31T00:00:00Z"), lapseNote: "Missed the March review" } });
    await prisma.agentNote.create({ data: { agentId: agent.agent.id, body: "Call back about the villa", createdAt: new Date(), updatedAt: new Date() } });
    const s = await agentInvestorScenario(agent, { fullName: "Amara Okafor" });
    const first = await s.activate("250000.00");
    await s.activate("250000.00");
    await earlyExit(first.id); // inside the clawback period: no longer counts toward the total
    const lead = await createUser({ fullName: "Bola Adeyemi" });
    await prisma.investorProfile.update({ where: { id: lead.investorProfile.id }, data: { referredByAgentId: agent.agent.id } });
    await createAgent({ name: "Idle Agent" });

    const { id } = await madeReport({ kind: "agent_performance", month: thisMonth() });
    const files = await prisma.reportFile.findMany({ where: { reportId: id } });
    expect(files.map((f) => f.format).sort()).toEqual(["pdf", "xlsx"]);
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By agent", "Investors"]);
    expect((wb.getWorksheet("By agent")!.getRow(1).values as unknown[]).slice(1)).toEqual([
      "Agent code", "Agent", "Account status now", "Lapsed now", "Lapse reason", "Lapsed since", "Licence authority", "Licence expires on", "Investors linked at period end",
      "Newly linked in the period", "Moved to another agent in the period", "Pipeline now: Lead", "Pipeline now: KYC in progress", "Pipeline now: KYC approved",
      "Pipeline now: Committed", "Pipeline now: Funded", "Pipeline now: Active", "KYC rejected now", "Account closed now", "Investments activated in the period",
      "Capital activated in the period", "Capital counting toward the total at period end", "Reinvestments in the period", "Capital reinvested (earns nothing)",
      "Early exits inside the clawback period", "Commission recorded", "Commission paid", "Commission taken back", "Latest capability review from", "Latest capability review to",
      "Eligible investors", "Cleared capital", "Target investors", "Target cleared capital", "Target met",
    ]);
    const ngozi = sheetRows(wb, "By agent").find((r) => r["Agent code"] === agent.agent.agentCode)!;
    expect(ngozi).toMatchObject({ Agent: "Ngozi Eze", "Licence authority": "Lagos Securities Board", "Investors linked at period end": 2, "Pipeline now: Lead": 1, "Pipeline now: Active": 1, "Investments activated in the period": 2, "Early exits inside the clawback period": 1 });
    expect(Number(ngozi["Capital activated in the period"])).toBe(500000);
    expect(Number(ngozi["Capital counting toward the total at period end"])).toBe(250000);
    expect(Number(ngozi["Commission recorded"])).toBe(13750);
    expect(Number(ngozi["Commission taken back"])).toBe(6250);
    expect(figure(wb, "Summary", "Commission recorded in the period")).toBe(13750);
    expect(figure(wb, "Summary", "Agents", "Count")).toBe(2);

    const investors = sheetRows(wb, "Investors");
    expect(investors.map((r) => r.Investor).sort()).toEqual(["Amara Okafor", "Bola Adeyemi"]);
    expect(investors.find((r) => r.Investor === "Amara Okafor")).toMatchObject({ "Agent code": agent.agent.agentCode, "Stage now": "Active" });
    expect(Number(investors.find((r) => r.Investor === "Amara Okafor")!["Capital activated in the period"])).toBe(500000);

    const pdf = files.find((f) => f.format === "pdf")!;
    const pdfText = (await extractPdfText(await getObjectBytes(pdf.fileKey))).join("\n");
    expect(pdfText).toContain("Agent Performance Report");
    expect(pdfText).toContain("Ngozi Eze");
    expect(pdfText).not.toContain("Amara Okafor"); // totals per agent only
    expect(pdfText).not.toContain("Idle Agent"); // an agent with nothing in the period is left off the PDF

    await expectNothingSensitive(id, ["LIC-44556677", "Missed the March review", "Call back about the villa", AGENT_BANK.iban, agent.user.email, s.investor.user.email, lead.user.email]);
  });
});
