import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { addDaysUtc, todayUtc } from "../../src/commissions/dates";
import { expectNothingSensitive } from "../helpers/reportScan";
import { createUser } from "../factories/users";
import { createAdminWith } from "../factories/refunds";
import { createBeneficialOwner, createBusinessKycWithCompany, createDirector, createKycDocument, createKycEvent, createKycReview, createScreeningResult, createSubmittableIndividualKyc, createUboRecord } from "../factories/kyc";
import { figure, madeReport, reportApi, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The KYC/KYB compliance report (Slice 7.6): compliance admin and super admin only; outcomes as values, never a number, an address, a note or a reason.

const DAY = 86_400_000;
const headersOf = (wb: Awaited<ReturnType<typeof workbookOf>>, name: string) => (wb.getWorksheet(name)!.getRow(1).values as unknown[]).slice(1);

describe("the KYC/KYB compliance report", () => {
  it("only the compliance roles (compliance admin, admin, super admin) may ask for, list, open or download it; a finance admin gets 403", async () => {
    const compliance = await createAdminWith(["compliance_admin"]);
    const sa = await createAdminWith(["super_admin"]);
    const { id } = await madeReport({ kind: "kyc_compliance", month: thisMonth() }, compliance);
    const file = await prisma.reportFile.findFirstOrThrow({ where: { reportId: id } });
    expect((await reportApi.get(sa, id)).status).toBe(200);
    expect((await reportApi.download(sa, id, file.id)).status).toBe(200);
    expect((await reportApi.list(compliance)).body.total).toBe(1);
    const admin = await createAdminWith(["admin"]);
    expect((await reportApi.get(admin, id)).status).toBe(200);
    expect((await reportApi.download(admin, id, file.id)).status).toBe(200);
    for (const role of ["finance_admin"]) {
      const who = await createAdminWith([role]);
      expect((await reportApi.request(who, { kind: "kyc_compliance", month: thisMonth() })).status, role).toBe(403);
      expect((await reportApi.list(who, { kind: "kyc_compliance" })).status, role).toBe(403);
      expect((await reportApi.get(who, id)).status, role).toBe(403);
      expect((await reportApi.download(who, id, file.id)).status, role).toBe(403);
      expect((await reportApi.list(who)).body.reports.map((r: { kind: string }) => r.kind), role).not.toContain("kyc_compliance");
    }
  });

  it("counts the period's submissions and decisions, ages the open cases, shows screening outcomes and expiring documents; nothing sensitive", async () => {
    const reviewer = await createAdminWith(["compliance_admin"]);
    // An individual, submitted 40 days ago, still under review, with a potential sanctions match and a high-risk level.
    const a = await createUser({ fullName: "Amara Okafor", phone: "+447700900555" });
    const p = await createSubmittableIndividualKyc(a.investorProfile.id);
    await prisma.kycProfile.update({
      where: { id: p.id },
      data: { status: "under_review", submittedAt: new Date(Date.now() - 40 * DAY), riskLevel: "high", suggestedRiskLevel: "medium", riskLevelOverridden: true, isPep: true, pepDetails: "Deputy minister of transport", taxId: "TAX-77-112233", expectedInvestmentAmount: "987654321" },
    });
    await prisma.kycIndividualDetails.update({ where: { kycProfileId: p.id }, data: { residentialAddress: "7 Secret Road, Lagos", fatherOrHusbandName: "Emeka Okafor", occupation: "Surgeon", employerName: "Lagos General" } });
    await prisma.kycEvent.create({ data: { kycProfileId: p.id, type: "submitted", createdAt: new Date(Date.now() - 40 * DAY) } });
    const match = await createScreeningResult(p.id, { result: "potential_match", reviewedBy: reviewer.user.id });
    await prisma.screeningResult.update({ where: { id: match.id }, data: { matchDetails: { name: "Ivan Matchedperson", list: "OFAC" } } });
    await prisma.screeningResultChange.create({ data: { screeningResultId: match.id, previousResult: "clear", newResult: "potential_match", reason: "New list entry looks like our applicant", changedBy: reviewer.user.id, changedAt: new Date() } });
    await prisma.riskLevelOverride.create({ data: { kycProfileId: p.id, suggestedLevel: "medium", previousLevel: "medium", newLevel: "high", reason: "Gut feeling about the source", overriddenBy: reviewer.user.id, createdAt: new Date() } });
    const doc = await createKycDocument(a.investorProfile.id, { notes: "Blurry corner, accepted anyway" });
    await prisma.kycDocument.update({ where: { id: doc.id }, data: { expiryDate: new Date(Date.now() + 20 * DAY), rejectionReason: "Too dark" } });

    // A company, submitted and approved as high risk this month; its director is screened, its UBO is not.
    const b = await createUser({ fullName: "Chika Obi" });
    const { profile: bp, companyKyc } = await createBusinessKycWithCompany(b.investorProfile.id, { actingOnBehalf: true });
    await prisma.companyKyc.update({ where: { id: companyKyc.id }, data: { companyName: "Obi Holdings Ltd", regNumber: "REG-99887766", registeredAddress: "1 Marina, Lagos", bankDetails: { iban: "GB82WEST12345698765432" } } });
    const director = await createDirector(companyKyc.id, "Dayo Director");
    await createUboRecord(companyKyc.id, "Uche Owner");
    await createBeneficialOwner(bp.id, "Bimpe Beneficiary");
    await createScreeningResult(bp.id, { subjectType: "director", subjectId: director.id, screeningType: "pep", result: "clear" });
    await createScreeningResult(bp.id, { result: "clear" });
    await prisma.kycProfile.update({ where: { id: bp.id }, data: { status: "approved", submittedAt: new Date(), approvedAt: new Date() } });
    await createKycEvent(bp.id, "submitted");
    await createKycReview(bp.id, { reviewer: reviewer.user.id, decision: "approve", notes: "Approved after a long call", highRiskJustification: "The board vouched for them" });

    const { id } = await madeReport({ kind: "kyc_compliance", month: thisMonth() }, reviewer);
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "Cases", "Decisions", "Screening", "Risk overrides", "Documents expiring"]);
    expect(headersOf(wb, "Cases")).toEqual([
      "Investor", "RFID", "Type", "Company name", "Country of residence", "Nationality", "Status now", "Step now", "First submitted", "Last submitted", "Approved on", "Last reviewed",
      "Days open", "Review rounds", "More information asked for", "Risk level now", "Suggested risk level", "Risk level overridden", "Politically exposed", "Acting for someone else",
      "Sanctions screening", "PEP screening", "Adverse media screening", "People not screened", "Documents pending", "Documents verified", "Documents rejected",
      "Earliest document expiry", "Main source of funds", "Must be screened again", "Names not in Latin script",
    ]);
    expect(headersOf(wb, "Decisions")).toEqual(["Decided on", "Investor", "RFID", "Decision", "Reviewer", "High-risk approval"]);
    expect(headersOf(wb, "Screening")).toEqual(["Investor", "RFID", "Person screened", "Name", "Screening", "Provider", "Result now", "Result before a change in the period", "Changed by", "Screened on", "Reviewed on", "Reviewed by"]);
    expect(headersOf(wb, "Risk overrides")).toEqual(["Overridden on", "Investor", "RFID", "Suggested", "Before", "After", "By"]);
    expect(headersOf(wb, "Documents expiring")).toEqual(["Investor", "RFID", "Document", "Belongs to", "Expires on", "Status now"]);

    const cases = sheetRows(wb, "Cases");
    const amara = cases.find((r) => r.Investor === "Amara Okafor")!;
    expect(amara).toMatchObject({ "Status now": "Under review", "Days open": 40, "Risk level now": "High", "Suggested risk level": "Medium", "Risk level overridden": "Yes", "Politically exposed": "Yes", "Sanctions screening": "Potential match", "PEP screening": "Not screened", "Main source of funds": "Salary" });
    const chika = cases.find((r) => r.Investor === "Chika Obi")!;
    expect(chika).toMatchObject({ Type: "Business", "Company name": "Obi Holdings Ltd", "Status now": "Approved", "People not screened": 2, "Acting for someone else": "Yes" });
    expect(chika["Days open"]).toBeNull();

    expect(figure(wb, "Summary", "Approved in the period", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Of those, high-risk approvals", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Cases submitted in the period", "Count")).toBe(1); // Amara's was 40 days ago
    expect(figure(wb, "Summary", "Open when this report was read: under review", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Open cases waiting 31 to 90 days", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Potential matches in force (not cleared or confirmed)", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Documents expiring within 30 days", "Count")).toBe(1);

    expect(sheetRows(wb, "Decisions")).toEqual([expect.objectContaining({ Investor: "Chika Obi", Decision: "Approve", "High-risk approval": "Yes" })]);
    const screening = sheetRows(wb, "Screening");
    expect(screening.find((r) => r["Result now"] === "Potential match")).toMatchObject({ Investor: "Amara Okafor", Name: "Amara Okafor", "Result before a change in the period": "Clear" });
    expect(screening.find((r) => r["Person screened"] === "Director")).toMatchObject({ Name: "Dayo Director", Screening: "PEP" });
    expect(sheetRows(wb, "Risk overrides")).toEqual([expect.objectContaining({ Investor: "Amara Okafor", Suggested: "Medium", After: "High" })]);
    expect(sheetRows(wb, "Documents expiring")).toEqual([expect.objectContaining({ Investor: "Amara Okafor", Document: "Passport", "Belongs to": "Applicant" })]);

    await expectNothingSensitive(id, [
      "TAX-77-112233", "1990", "7 Secret Road", "Emeka Okafor", "Surgeon", "Lagos General", "Deputy minister", "Ivan Matchedperson", "OFAC", "New list entry", "Gut feeling",
      "Blurry corner", "Too dark", "REG-99887766", "1 Marina", "GB82WEST", "Approved after a long call", "The board vouched", a.user.email, b.user.email, reviewer.user.email, "kyc/",
    ]);
  });

  it("\"Documents expiring\" uses the alerts' window: expired from the expiry day itself, expiring when at most 30 days away", async () => {
    const reviewer = await createAdminWith(["compliance_admin"]);
    const a = await createUser({ fullName: "Window Tester" });
    const p = await createSubmittableIndividualKyc(a.investorProfile.id);
    await prisma.kycProfile.update({ where: { id: p.id }, data: { status: "under_review", submittedAt: new Date() } });
    const today = todayUtc();
    for (const days of [-1, 0, 30, 31, 45]) {
      const doc = await createKycDocument(a.investorProfile.id);
      await prisma.kycDocument.update({ where: { id: doc.id }, data: { status: "verified", expiryDate: addDaysUtc(today, days) } });
    }

    const { id } = await madeReport({ kind: "kyc_compliance", month: thisMonth() }, reviewer);
    const wb = await workbookOf(id);
    expect(figure(wb, "Summary", "Documents already expired when this report was read", "Count")).toBe(2);
    expect(figure(wb, "Summary", "Documents expiring within 30 days", "Count")).toBe(1);
    expect(sheetRows(wb, "Documents expiring")).toHaveLength(3);
  });
});
