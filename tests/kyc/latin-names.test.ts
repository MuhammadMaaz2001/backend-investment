import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { isLatinName, NAME_NOT_LATIN } from "../../src/lib/latinName";
import { isPrintable } from "../../src/lib/pdfFonts";
import { correctPartyDetailsSchema } from "../../src/investors/schema";
import { createAccountSchema } from "../../src/accounts/schema";
import { generateKycCompliance } from "../../src/reports/generators/kycCompliance";
import { createAdmin, createUser } from "../factories/users";
import { createDirector, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// Every name a person enters is in Latin script, accented Latin allowed (lib/latinName.ts): refused with 422 NAME_NOT_LATIN otherwise. Names
// stored before the rule are never changed: compliance sees them listed (case page, queue flag, the KYC/KYB compliance report).

const LATIN = ["Aisha Rahman", "José Ñúñez", "Zoë O'Brien-Smith", "Đặng Thị Thu", "Łukasz Żółć", "Jean-Luc St. Pierre", "Søren Ågård"];
const NOT_LATIN = ["Иван Петров", "محمد علي", "李雷", "Ἀλέξανδρος", "Aisha 李", "12345", "---"];
const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const expectNotLatin = (res: request.Response) => {
  expect(res.status).toBe(422);
  expect(res.body.error.code).toBe(NAME_NOT_LATIN);
};

describe("The rule", () => {
  it("accepts Latin names, accented ones included, and every one it accepts prints on the agreement", async () => {
    for (const name of LATIN) {
      expect(isLatinName(name), name).toBe(true);
      expect(await isPrintable(name), name).toBe(true);
    }
  });

  it("refuses other scripts, a mix, and text with no letter", () => {
    for (const name of NOT_LATIN) expect(isLatinName(name), name).toBe(false);
  });
});

describe("Every name field refuses a non-Latin name (422 NAME_NOT_LATIN) and takes an accented one", () => {
  it("registration", async () => {
    const body = { email: "latin-reg@example.test", password: "Fresh@Pass123", phone: "+10000000000" };
    expectNotLatin(await request(app).post("/auth/register").send({ ...body, fullName: "Иван Петров" }));
    expect((await request(app).post("/auth/register").send({ ...body, fullName: "José Ñúñez" })).status).toBe(201);
  });

  it("KYC: legal name, father's or husband's name", async () => {
    const { user, investorProfile } = await createUser();
    await ensureKycProfile(investorProfile.id, { kycType: "individual" });
    const basic = { dateOfBirth: "1990-01-01", nationality: "PK", countryOfResidence: "PK", countryOfCitizenship: "PK", expectedInvestmentAmount: "50000", isPep: false };
    expectNotLatin(await request(app).patch("/kyc/me/basic-info").set(headers(user.id)).send({ ...basic, fullLegalName: "محمد علي" }));
    expect((await request(app).patch("/kyc/me/basic-info").set(headers(user.id)).send({ ...basic, fullLegalName: "Muḥammad ʿAlī" })).status).toBe(200);
    expectNotLatin(await request(app).put("/kyc/me/individual-details").set(headers(user.id)).send({ residentialAddress: "1 Road", fatherOrHusbandName: "علي" }));
  });

  it("KYB: company name, directors, UBOs and beneficial owners", async () => {
    const { user, investorProfile } = await createUser();
    await ensureKycProfile(investorProfile.id, { kycType: "business" });
    const company = (o: Record<string, unknown>) => ({ companyName: "Acme Ltd", regNumber: "R1", jurisdiction: "AE", registeredAddress: "1 Bay", directors: [{ fullName: "Dina Director" }], ...o });
    const put = (o: Record<string, unknown>) => request(app).put("/kyc/me/company").set(headers(user.id)).send(company(o));
    expectNotLatin(await put({ companyName: "李氏有限公司" }));
    expectNotLatin(await put({ directors: [{ fullName: "Иван Петров" }] }));
    expectNotLatin(await put({ uboRecords: [{ fullName: "李雷" }] }));
    expectNotLatin(await put({ beneficialOwners: [{ fullName: "محمد" }] }));
    expect((await put({ directors: [{ fullName: "Søren Ågård" }] })).status).toBe(200);
  });

  it("next of kin and the payout account holder", async () => {
    const { user } = await createUser();
    expectNotLatin(await request(app).patch("/investors/me/agreement-profile").set(headers(user.id)).send({ nextOfKin: { name: "Иван" } }));
    expect((await request(app).patch("/investors/me/agreement-profile").set(headers(user.id)).send({ nextOfKin: { name: "Zoë" } })).status).toBe(200);
    expectNotLatin(await request(app).post("/investors/me/bank-account/changes").set(headers(user.id)).send({ accountHolder: { firstName: "李", lastName: "Lei" } }));
  });

  it("a name corrected on the agreement, and an investor account the super admin creates (an admin's or agent's name is not held to it)", () => {
    expect(correctPartyDetailsSchema.safeParse({ fullName: "Иван Петров" }).success).toBe(false);
    expect(correctPartyDetailsSchema.safeParse({ fullName: "Ivan Petrov" }).success).toBe(true);
    const base = { email: "x@example.test", password: "Fresh@Pass123" };
    expect(createAccountSchema.safeParse({ kind: "investor", ...base, phone: "+10000000000", name: "李雷" }).success).toBe(false);
    expect(createAccountSchema.safeParse({ kind: "admin", ...base, roles: ["admin"], name: "李雷" }).success).toBe(true);
  });
});

describe("Names stored before the rule are listed for compliance, never changed", () => {
  it("on the case page (which name, not its value), as a queue flag and as a count in the compliance report", async () => {
    const { investorProfile } = await createUser({ fullName: "Иван Петров" });
    const kyc = await ensureKycProfile(investorProfile.id, { kycType: "business", status: "under_review", submittedAt: new Date() });
    const companyKyc = await prisma.companyKyc.create({ data: { kycProfileId: kyc.id, companyName: "Acme Ltd" } });
    const director = await createDirector(companyKyc.id, "李雷");
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const adminHeaders = authHeaderFor(admin.id, { roles: ["admin"] });

    const page = await request(app).get(`/admin/compliance/${kyc.id}`).set(adminHeaders);
    expect(page.status).toBe(200);
    expect(page.body.nameScriptIssues).toEqual([
      { field: "investor.fullName", label: "Name on the account", subjectId: null },
      { field: "director.fullName", label: "Director's name", subjectId: director.id },
    ]);
    expect(JSON.stringify(page.body.nameScriptIssues)).not.toContain("李雷");

    const queue = await request(app).get("/admin/compliance/queue").set(adminHeaders);
    expect(queue.body.items.find((i: { kycId: string }) => i.kycId === kyc.id).nameNotLatin).toBe(true);

    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    const report = await generateKycCompliance({ start: today, end: today });
    const sheet = report.sheets.find((s) => s.rows.some((r) => (r as Record<string, unknown>).namesNotLatin !== undefined))!;
    const row = sheet.rows.find((r) => (r as Record<string, unknown>).investor === "Иван Петров") as Record<string, unknown>;
    expect(row.namesNotLatin).toBe(2);

    // Nothing was changed.
    expect((await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorProfile.id } })).fullName).toBe("Иван Петров");
  });
});
