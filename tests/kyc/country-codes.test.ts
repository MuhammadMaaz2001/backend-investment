import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { displayCountry } from "../../src/lib/country";
import { createUser } from "../factories/users";
import { createBusinessKycWithCompany, createSubmittableIndividualKyc, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// Every country a person gives is an ISO 3166-1 alpha-2 code: registration, KYC residence / citizenship / nationality, KYB incorporation and the
// directors', owners' and beneficial owners' nationalities, and a nationality corrected on the agreement. Free text is refused with a 422.

const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const basicInfo = (overrides: Record<string, unknown> = {}) => ({
  fullLegalName: "Jane Doe",
  dateOfBirth: "1990-01-01",
  nationality: "PK",
  countryOfResidence: "GB",
  countryOfCitizenship: "PK",
  expectedInvestmentAmount: "50000",
  isPep: false,
  ...overrides,
});
const FREE_TEXT = ["Pakistan", "Pakistani", "United Kingdom", "UK", "G B", "GBR", "12", "XA", "EU", "ZZ", "Narnia"];

describe("KYC basic information", () => {
  it("accepts codes, stores them upper case, and does so for all three fields", async () => {
    const { user, investorProfile } = await createUser();
    const res = await request(app).patch("/kyc/me/basic-info").set(headers(user.id)).send(basicInfo({ nationality: "pk", countryOfResidence: " gb ", countryOfCitizenship: "AE" }));
    expect(res.status).toBe(200);
    expect(res.body.kycProfile).toMatchObject({ nationality: "PK", countryOfResidence: "GB", countryOfCitizenship: "AE" });
    expect(await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } })).toMatchObject({ nationality: "PK", countryOfResidence: "GB", countryOfCitizenship: "AE" });
  });

  it.each(["nationality", "countryOfResidence", "countryOfCitizenship"])("refuses free text, aliases and non-countries in %s, with the field named, and saves nothing", async (field) => {
    const { user, investorProfile } = await createUser();
    await request(app).patch("/kyc/me/basic-info").set(headers(user.id)).send(basicInfo()).expect(200);
    for (const bad of [...FREE_TEXT, "", " "]) {
      const res = await request(app).patch("/kyc/me/basic-info").set(headers(user.id)).send(basicInfo({ [field]: bad }));
      expect(res.status, `${field}=${JSON.stringify(bad)}`).toBe(422);
      expect(JSON.stringify(res.body)).toContain(field);
    }
    expect(await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } })).toMatchObject({ nationality: "PK", countryOfResidence: "GB", countryOfCitizenship: "PK" });
  });
});

describe("KYB company details", () => {
  const company = (overrides: Record<string, unknown> = {}, director: Record<string, unknown> = {}) => ({
    companyName: "Acme Holdings Ltd",
    regNumber: "REG-1",
    jurisdiction: "ae",
    registeredAddress: "1 Business Bay, Dubai",
    directors: [{ fullName: "Dina Director", ...director }],
    ...overrides,
  });
  const put = async (body: Record<string, unknown>) => {
    const { user, investorProfile } = await createUser();
    await ensureKycProfile(investorProfile.id, { kycType: "business" });
    return { user, investorProfile, res: await request(app).put("/kyc/me/company").set(headers(user.id)).send(body) };
  };

  it("takes the country of incorporation as a code, and an optional nationality for each director, owner and beneficial owner as a code", async () => {
    const { res, investorProfile } = await put(company({ uboRecords: [{ fullName: "Uma Owner", nationality: "gb" }], beneficialOwners: [{ fullName: "Ben Owner", nationality: "KE" }] }, { nationality: "pk" }));
    expect(res.status).toBe(200);
    const stored = await prisma.companyKyc.findFirstOrThrow({ where: { kycProfile: { investorId: investorProfile.id } }, include: { directors: true, uboRecords: true } });
    expect(stored.jurisdiction).toBe("AE");
    expect(stored.directors[0].nationality).toBe("PK");
    expect(stored.uboRecords[0].nationality).toBe("GB");
  });

  it("a blank optional nationality is simply left out", async () => {
    expect((await put(company({}, { nationality: "" }))).res.status).toBe(200);
  });

  it.each(FREE_TEXT)("refuses %s as a jurisdiction and as any person's nationality", async (bad) => {
    expect((await put(company({ jurisdiction: bad }))).res.status).toBe(422);
    expect((await put(company({}, { nationality: bad }))).res.status).toBe(422);
    expect((await put(company({ uboRecords: [{ fullName: "Uma Owner", nationality: bad }] }))).res.status).toBe(422);
    expect((await put(company({ beneficialOwners: [{ fullName: "Ben Owner", nationality: bad }] }))).res.status).toBe(422);
  });
});

describe("a case saved before countries were codes", () => {
  it("goes back to the form at submit, naming the step, and submits once the codes are in", async () => {
    const { user, investorProfile } = await createUser();
    const profile = await createSubmittableIndividualKyc(investorProfile.id);
    for (const field of ["nationality", "countryOfResidence", "countryOfCitizenship"] as const) {
      await prisma.kycProfile.update({ where: { id: profile.id }, data: { [field]: "Pakistan" } });
      const refused = await request(app).post("/kyc/me/submit").set(headers(user.id)).send({ declarationAccepted: true });
      expect(refused.status, field).toBe(422);
      expect(refused.body.error.details.missing).toEqual(["basic_info"]);
      await prisma.kycProfile.update({ where: { id: profile.id }, data: { [field]: "PK" } });
    }
    expect((await request(app).post("/kyc/me/submit").set(headers(user.id)).send({ declarationAccepted: true })).status).toBe(200);
  });

  it("a business whose country of incorporation was saved as text is sent back to the company step; as a code it is not", async () => {
    const { user, investorProfile } = await createUser();
    const { companyKyc } = await createBusinessKycWithCompany(investorProfile.id);
    const missing = async () => (await request(app).post("/kyc/me/submit").set(headers(user.id)).send({ declarationAccepted: true })).body.error.details.missing as string[];
    await prisma.companyKyc.update({ where: { id: companyKyc.id }, data: { jurisdiction: "United Arab Emirates" } });
    expect(await missing()).toContain("company_details");
    await prisma.companyKyc.update({ where: { id: companyKyc.id }, data: { jurisdiction: "AE" } });
    expect(await missing()).not.toContain("company_details");
  });
});

describe("registration", () => {
  const register = (extra: Record<string, unknown>, email = `reg-${Date.now()}-${Math.random().toString(36).slice(2)}@test.example.local`) =>
    request(app).post("/auth/register").send({ fullName: "Fresh Person", email, phone: "+14155550123", password: "Str0ng!Passw0rd#1", ...extra });

  it("takes an optional country as a code; left out, the account has none yet", async () => {
    const withCountry = `reg-a-${Date.now()}@test.example.local`;
    expect((await register({ country: "gb" }, withCountry)).status).toBe(201);
    expect((await prisma.investorProfile.findFirstOrThrow({ where: { user: { email: withCountry } } })).country).toBe("GB");
    const without = `reg-b-${Date.now()}@test.example.local`;
    expect((await register({}, without)).status).toBe(201);
    expect((await prisma.investorProfile.findFirstOrThrow({ where: { user: { email: without } } })).country).toBe("");
    expect((await register({ country: "" })).status).toBe(201); // an untouched form field
  });

  it.each(["United Kingdom", "UK", "Narnia", "GBR"])("refuses %s, and creates no account", async (bad) => {
    const email = `reg-c-${Date.now()}@test.example.local`;
    expect((await register({ country: bad }, email)).status).toBe(422);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });
});

describe("the agreement prints the country's name", () => {
  it("shows a code as its name and leaves anything else as it is", () => {
    expect(displayCountry("PK")).toBe("Pakistan");
    expect(displayCountry("gb")).toBe("United Kingdom");
    expect(displayCountry("AE")).toBe("United Arab Emirates");
    expect(displayCountry("Pakistani")).toBe("Pakistani"); // an older free-text value
    expect(displayCountry("United Arab Emirates")).toBe("United Arab Emirates");
    expect(displayCountry("")).toBeNull();
    expect(displayCountry(null)).toBeNull();
  });
});
