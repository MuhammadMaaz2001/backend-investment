import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { validateAndDeriveTerms, termsComplete, DYNAMIC_TENURE_YEARS } from "../../src/returns/terms";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createDraftPackage, createPublishedPackageWithAllocations, TEST_ROI_TIERS } from "../factories/catalog";
import { createField, createSignableTemplate } from "../factories/esign";
import { createValidatedAccount } from "../factories/bank";
import { createAdminWith } from "../factories/refunds";
import { authHeaderFor } from "../helpers/auth";
import * as termsModule from "../../src/returns/terms";

// Package terms (the investor's ROI range after the company's share, the default share, a range per tenure), who may
// set them, how a change is made visible, and the range an investment freezes at signing.

vi.mock("../../src/returns/terms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/returns/terms")>();
  return { ...actual, resolveRoiRange: vi.fn(actual.resolveRoiRange) };
});

const adminHeaders = async (roles = ["admin"]) => authHeaderFor((await createAdmin({ roles })).user.id, { roles });
const createPkg = async (body: Record<string, unknown>, headers?: Record<string, string>) =>
  request(app).post("/admin/packages").set(headers ?? (await adminHeaders())).send({ name: "Terms Package", minInvestment: "50000.00", ...body });
const patchPkg = async (id: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
  request(app).patch(`/admin/packages/${id}`).set(headers ?? (await adminHeaders())).send(body);

describe("validating terms", () => {
  it("a minimum above the maximum, only one end, tiers on a fixed package, bad or repeated tenures and a range beside tiers are all refused in plain words", () => {
    const refuse = (input: Partial<Parameters<typeof validateAndDeriveTerms>[0]>) =>
      () => validateAndDeriveTerms({ isDynamic: false, roiMin: null, roiMax: null, tiers: null, sentOwnRange: false, ...input });
    expect(refuse({ roiMin: "18", roiMax: "17" })).toThrow();
    expect(refuse({ roiMin: "10", roiMax: null })).toThrow();
    expect(refuse({ tiers: [{ tenureYears: 1, roiMin: "1", roiMax: "2" }] })).toThrow();
    expect(refuse({ isDynamic: true, tiers: [{ tenureYears: 6, roiMin: "1", roiMax: "2" }] })).toThrow();
    expect(refuse({ isDynamic: true, tiers: [{ tenureYears: 1, roiMin: "1", roiMax: "2" }, { tenureYears: 1, roiMin: "1", roiMax: "2" }] })).toThrow();
    expect(refuse({ isDynamic: true, tiers: [{ tenureYears: 1, roiMin: "5", roiMax: "2" }] })).toThrow();
    expect(refuse({ isDynamic: true, tiers: [{ tenureYears: 1, roiMin: "1", roiMax: "2" }], sentOwnRange: true })).toThrow();
  });

  it("a dynamic package's range is the envelope of its tiers; terms are complete only with every tenure offered", () => {
    expect(DYNAMIC_TENURE_YEARS).toEqual([1, 2, 3, 4, 5]);
    const out = validateAndDeriveTerms({ isDynamic: true, roiMin: null, roiMax: null, tiers: TEST_ROI_TIERS, sentOwnRange: false });
    expect([out.roiMin?.toFixed(2), out.roiMax?.toFixed(2)]).toEqual(["18.00", "26.00"]);
    expect(termsComplete({ isDynamic: true, roiMin: null, roiMax: null, tiers: TEST_ROI_TIERS })).toBe(true);
    expect(termsComplete({ isDynamic: true, roiMin: "18", roiMax: "26", tiers: TEST_ROI_TIERS.slice(0, 4) })).toBe(false);
    expect(termsComplete({ isDynamic: false, roiMin: "14", roiMax: "17", tiers: [] })).toBe(true);
    expect(termsComplete({ isDynamic: false, roiMin: null, roiMax: null, tiers: [] })).toBe(false);
  });
});

describe("setting terms on a package (admin and super admin only)", () => {
  it("saves a fixed package's range and the default share, and reads them back to an admin", async () => {
    const created = await createPkg({ isDynamic: false, tenureYears: 3, roiMin: "14", roiMax: "17", defaultInvestorSharePct: "62.5" });
    expect(created.status).toBe(201);
    expect(Number(created.body.package.defaultInvestorSharePct)).toBe(62.5);
    expect(created.body.package.roiTiers).toEqual([]);
    const read = await request(app).get(`/admin/packages/${created.body.package.id}`).set(await adminHeaders());
    expect([Number(read.body.package.roiMin), Number(read.body.package.roiMax), Number(read.body.package.defaultInvestorSharePct)]).toEqual([14, 17, 62.5]);
  });

  it("a package starts with a 70% default share", async () => {
    const created = await createPkg({ isDynamic: false, tenureYears: 3 });
    expect(Number(created.body.package.defaultInvestorSharePct)).toBe(70);
  });

  it("holds the range to the STORED value on every edit: a lone minimum above the stored maximum is refused", async () => {
    const created = await createPkg({ isDynamic: false, tenureYears: 3, roiMin: "10", roiMax: "20" });
    const id = created.body.package.id;
    const bad = await patchPkg(id, { roiMin: "30" });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toMatch(/cannot be above the maximum/);
    const badMax = await patchPkg(id, { roiMax: "5" });
    expect(badMax.status).toBe(422);
    expect((await prisma.package.findUniqueOrThrow({ where: { id } })).roiMax?.toString()).toBe("20");
    expect((await patchPkg(id, { roiMin: "12" })).status).toBe(200);
  });

  it("refuses a range with only one end, and a share outside 0-100", async () => {
    expect((await createPkg({ isDynamic: false, tenureYears: 3, roiMin: "10" })).status).toBe(422);
    const id = (await createPkg({ isDynamic: false, tenureYears: 3 })).body.package.id;
    expect((await patchPkg(id, { roiMax: "10" })).status).toBe(422);
    for (const bad of ["100.01", "-1", "abc", "70.123"]) expect((await patchPkg(id, { defaultInvestorSharePct: bad })).status, bad).toBe(422);
    expect((await patchPkg(id, { defaultInvestorSharePct: "0" })).status).toBe(200);
    expect((await patchPkg(id, { defaultInvestorSharePct: "100" })).status).toBe(200);
  });

  it("tiers: only on a package whose tenure the investor chooses, one per tenure 1-5, replacing the whole set, the range derived from them", async () => {
    const fixed = await createPkg({ isDynamic: false, tenureYears: 3, roiTiers: [{ tenureYears: 1, roiMin: "1", roiMax: "2" }] });
    expect(fixed.status).toBe(422);

    const dyn = await createPkg({ isDynamic: true, roiTiers: TEST_ROI_TIERS });
    expect(dyn.status).toBe(201);
    const id = dyn.body.package.id;
    expect(dyn.body.package.roiTiers).toHaveLength(5);
    expect([Number(dyn.body.package.roiMin), Number(dyn.body.package.roiMax)]).toEqual([18, 26]); // the envelope

    // a tenure that is not offered, a repeat, a reversed range, and a range of its own beside the tiers
    expect((await patchPkg(id, { roiTiers: [{ tenureYears: 6, roiMin: "1", roiMax: "2" }] })).status).toBe(422);
    expect((await patchPkg(id, { roiTiers: [{ tenureYears: 2, roiMin: "1", roiMax: "2" }, { tenureYears: 2, roiMin: "1", roiMax: "2" }] })).status).toBe(422);
    expect((await patchPkg(id, { roiTiers: [{ tenureYears: 2, roiMin: "9", roiMax: "2" }] })).status).toBe(422);
    expect((await patchPkg(id, { roiMin: "5", roiMax: "9" })).status).toBe(422);
    expect(await prisma.packageRoiTier.count({ where: { packageId: id } })).toBe(5); // nothing was half-saved

    // replaced whole; an empty list clears them
    const replaced = await patchPkg(id, { roiTiers: TEST_ROI_TIERS.map((t) => ({ ...t, roiMax: String(Number(t.roiMax) + 1) })) });
    expect(replaced.status).toBe(200);
    expect([Number(replaced.body.package.roiMin), Number(replaced.body.package.roiMax)]).toEqual([18, 27]);
    const cleared = await patchPkg(id, { roiTiers: [] });
    expect(cleared.body.package.roiTiers).toEqual([]);
  });

  it("a package that becomes fixed loses its tiers", async () => {
    const id = (await createPkg({ isDynamic: true, roiTiers: TEST_ROI_TIERS })).body.package.id;
    const res = await patchPkg(id, { isDynamic: false, tenureYears: 2, roiMin: "10", roiMax: "12" });
    expect(res.status).toBe(200);
    expect(await prisma.packageRoiTier.count({ where: { packageId: id } })).toBe(0);
  });

  it("only admin and super_admin may set terms: finance and compliance admins and investors are refused, and nothing is saved", async () => {
    const id = (await createPkg({ isDynamic: false, tenureYears: 3, roiMin: "10", roiMax: "20" })).body.package.id;
    for (const roles of [["finance_admin"], ["compliance_admin"], ["investor"]]) {
      const res = await patchPkg(id, { roiMin: "11" }, await adminHeaders(roles));
      expect(res.status, roles.join()).toBe(403);
    }
    expect((await patchPkg(id, { roiMin: "11" }, await adminHeaders(["super_admin"]))).status).toBe(200);
    expect((await request(app).patch(`/admin/packages/${id}`).send({ roiMin: "12" })).status).toBe(401);
  });
});

describe("a change of terms is visible, not approved", () => {
  it("writes an audit entry and emails every payments admin which package changed and by whom — and a save that changes nothing is silent", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const other = await createAdmin({ roles: ["admin"] });
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const actor = await createAdmin({ roles: ["admin"] });
    const headers = authHeaderFor(actor.user.id, { roles: ["admin"] });
    const id = (await createPkg({ isDynamic: false, tenureYears: 3, roiMin: "10", roiMax: "20" }, headers)).body.package.id;
    await prisma.notification.deleteMany();
    // The audit log cannot be edited, so count what the creation already wrote and look only at what the save adds.
    const writtenAtCreation = await prisma.auditLog.count({ where: { action: "package_terms_changed", entityId: id } });

    expect((await patchPkg(id, { roiMin: "12", defaultInvestorSharePct: "65" }, headers)).status).toBe(200);
    const all = await prisma.auditLog.findMany({ where: { action: "package_terms_changed", entityId: id }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(writtenAtCreation + 1);
    const audit = all.slice(writtenAtCreation);
    expect(audit[0].actor).toBe(actor.user.id);
    const details = JSON.parse(audit[0].details as string);
    expect(details.from).toMatchObject({ roiMin: "10.00", roiMax: "20.00", defaultInvestorSharePct: "70.00" });
    expect(details.to).toMatchObject({ roiMin: "12.00", roiMax: "20.00", defaultInvestorSharePct: "65.00" });

    const recipients = (await prisma.notification.findMany({ where: { channel: "email", type: "package.terms_changed" } })).map((n) => n.userId).sort();
    expect(recipients).toEqual([finance.user.id, other.user.id, actor.user.id].sort());
    expect(recipients).not.toContain(compliance.user.id);

    // the same values again: nothing recorded, nobody told
    await prisma.notification.deleteMany();
    expect((await patchPkg(id, { roiMin: "12", defaultInvestorSharePct: "65" }, headers)).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "package_terms_changed", entityId: id } })).toBe(writtenAtCreation + 1);
    expect(await prisma.notification.count({ where: { channel: "email", type: "package.terms_changed" } })).toBe(0);
  });

  it("the email names the package and who, and never a figure", async () => {
    const { renderNotificationEmail } = await import("../../src/notifications/templates");
    const mail = renderNotificationEmail("package.terms_changed", { changedByEmail: "ops@x.co", packageName: "Gold Fund", roiMin: "99", defaultInvestorSharePct: "88" });
    expect(mail.text).toContain("Gold Fund");
    expect(mail.text).toContain("ops@x.co");
    expect(mail.text).not.toMatch(/99|88/);
  });
});

describe("publishing needs terms", () => {
  async function readyDraft(over: Parameters<typeof createDraftPackage>[0] = {}) {
    const pkg = await createDraftPackage(over);
    const category = await createCategory();
    const { setAllocations, upsertContent, updatePackage } = await import("../../src/packages/service");
    const { saveTestBankDetails } = await import("../factories/catalog");
    await setAllocations(pkg.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
    await upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>x</p>" }] });
    await updatePackage(pkg.id, { disclaimerText: "Accept." });
    await saveTestBankDetails(pkg.id);
    return pkg;
  }
  const publish = async (id: string) => request(app).post(`/admin/packages/${id}/publish`).set(await adminHeaders()).send({});

  it("a fixed package with no range is missing roi_terms; with one it publishes", async () => {
    const pkg = await readyDraft({ roi: null });
    const refused = await publish(pkg.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.missing).toEqual(["roi_terms"]);
    await patchPkg(pkg.id, { roiMin: "10", roiMax: "12" });
    expect((await publish(pkg.id)).status).toBe(200);
  });

  it("a dynamic package needs a range for every tenure offered: four of five is still missing roi_terms", async () => {
    const pkg = await readyDraft({ isDynamic: true, roiTiers: TEST_ROI_TIERS.slice(0, 4) });
    expect((await publish(pkg.id)).body.error.details.missing).toEqual(["roi_terms"]);
    await patchPkg(pkg.id, { roiTiers: TEST_ROI_TIERS });
    expect((await publish(pkg.id)).status).toBe(200);
  });

  it("the same check holds when status published is sent through the package edit, with the terms in the same request", async () => {
    const pkg = await readyDraft({ roi: null });
    const refused = await patchPkg(pkg.id, { status: "published" });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.missing).toEqual(["roi_terms"]);
    expect((await patchPkg(pkg.id, { status: "published", roiMin: "10", roiMax: "12" })).status).toBe(200);
  });
});

describe("nothing of the terms reaches an investor-facing package response", () => {
  it("the published package list and detail carry no default share and no tiers", async () => {
    const pkg = await createPublishedPackageWithAllocations({ isDynamic: true, defaultInvestorSharePct: "61.5" });
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const list = await request(app).get("/packages").set(headers);
    const detail = await request(app).get(`/packages/${pkg.package.id}`).set(headers);
    expect(detail.status).toBe(200);
    for (const body of [list.body, detail.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/defaultInvestorSharePct|roiTiers|61\.5/);
    }
  });
});

describe("resolving the range an investment gets", () => {
  it("a fixed package gives its range; a dynamic one gives the tier for the tenure chosen, and nothing for a missing tier or tenure", async () => {
    const fixed = await createPublishedPackageWithAllocations();
    const dyn = await createPublishedPackageWithAllocations({ isDynamic: true });
    const f = await prisma.package.findUniqueOrThrow({ where: { id: fixed.package.id } });
    const d = await prisma.package.findUniqueOrThrow({ where: { id: dyn.package.id } });
    const actual = await vi.importActual<typeof import("../../src/returns/terms")>("../../src/returns/terms");
    const two = (r: { min: Prisma.Decimal; max: Prisma.Decimal } | null) => (r ? [r.min.toFixed(2), r.max.toFixed(2)] : null);
    expect(two(await actual.resolveRoiRange(prisma, f, null))).toEqual(["14.00", "17.00"]);
    expect(two(await actual.resolveRoiRange(prisma, d, 3))).toEqual(["20.00", "22.00"]);
    expect(two(await actual.resolveRoiRange(prisma, d, 5))).toEqual(["22.00", "26.00"]);
    expect(await actual.resolveRoiRange(prisma, d, null)).toBeNull();
    await prisma.packageRoiTier.delete({ where: { packageId_tenureYears: { packageId: d.id, tenureYears: 2 } } });
    expect(await actual.resolveRoiRange(prisma, d, 2)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Commit and signing
// ---------------------------------------------------------------------------------------------

const headersFor = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });
const commitBody = (packageId: string, extra: Record<string, unknown> = {}) => ({ packageId, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true, ...extra });

describe("commit and draft edits refuse a package without terms", () => {
  it("commit to a package with no range is a 409 in plain words, and creates nothing", async () => {
    const pkg = await createPublishedPackageWithAllocations();
    await prisma.package.update({ where: { id: pkg.package.id }, data: { roiMin: null, roiMax: null } });
    const { user } = await createApprovedInvestor();
    const res = await request(app).post("/investments").set(headersFor(user.id)).send(commitBody(pkg.package.id));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("The return terms for this package have not been set up yet, so it cannot be invested in just now. Please contact us.");
    expect(await prisma.investment.count()).toBe(0);
  });

  it("a dynamic package: a tenure with no tier is refused at commit, and at a later change of tenure on the draft", async () => {
    const pkg = await createPublishedPackageWithAllocations({ isDynamic: true });
    await prisma.packageRoiTier.delete({ where: { packageId_tenureYears: { packageId: pkg.package.id, tenureYears: 4 } } });
    const { user } = await createApprovedInvestor();
    expect((await request(app).post("/investments").set(headersFor(user.id)).send(commitBody(pkg.package.id, { chosenTenureYears: 4 }))).status).toBe(409);
    const ok = await request(app).post("/investments").set(headersFor(user.id)).send(commitBody(pkg.package.id, { chosenTenureYears: 3 }));
    expect(ok.status).toBe(201);
    const change = await request(app).patch(`/investments/${ok.body.investment.id}`).set(headersFor(user.id)).send({ chosenTenureYears: 4 });
    expect(change.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: ok.body.investment.id } })).chosenTenureYears).toBe(3);
  });
});

async function draftReadyToSign(opts: { isDynamic?: boolean; chosenTenureYears?: number } = {}) {
  const pkg = await createPublishedPackageWithAllocations({ isDynamic: opts.isDynamic });
  const investor = await createApprovedInvestor({ fullName: "Aisha Rahman" });
  await createValidatedAccount(investor.investorProfile.id, "Aisha Rahman");
  await request(app).patch("/investors/me/agreement-profile").set(headersFor(investor.user.id)).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" }).expect(200);
  const commit = await request(app).post("/investments").set(headersFor(investor.user.id)).send(commitBody(pkg.package.id, opts.chosenTenureYears ? { chosenTenureYears: opts.chosenTenureYears } : {})).expect(201);
  const investmentId = commit.body.investment.id as string;
  const signable = await createSignableTemplate();
  // A field that prints the package's ROI range, as the real agreement does.
  const roiField = await createField(signable.template.id, { templateRoleId: signable.investorRole.id, dataBinding: "package.roiRange", label: "Target ROI Range", required: false });
  const start = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(headersFor(investor.user.id)).expect(200);
  const body = {
    witnessPresent: false,
    values: [
      { fieldId: signable.fields.confirm.id, value: "true" },
      { fieldId: signable.fields.choice.id, value: "email" },
      { fieldId: signable.fields.investorSignature.id, signature: { method: "typed", text: "Aisha Rahman" } },
    ],
  };
  return { pkg, investor, investmentId, envelopeId: start.body.envelope.id as string, body, roiField };
}
const sign = (userId: string, envelopeId: string, body: unknown) => request(app).post(`/esign/envelopes/${envelopeId}/sign`).set(headersFor(userId)).send(body);

describe("signing freezes the range the agreement printed", () => {
  it("a fixed package: the investment holds the package's range, and it is exactly what the document printed", async () => {
    const t = await draftReadyToSign();
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } })).roiMinAnnual).toBeNull(); // not frozen before signing
    expect((await sign(t.investor.user.id, t.envelopeId, t.body)).status).toBe(200);
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } });
    expect([inv.roiMinAnnual?.toFixed(2), inv.roiMaxAnnual?.toFixed(2)]).toEqual(["14.00", "17.00"]);
    const printed = await prisma.esignFieldValue.findFirstOrThrow({ where: { envelopeId: t.envelopeId, fieldId: t.roiField.id } });
    expect(printed.value).toBe("14.00% – 17.00%");
  });

  it("a dynamic package prints and freezes the tier for the chosen tenure", async () => {
    const t = await draftReadyToSign({ isDynamic: true, chosenTenureYears: 2 });
    expect((await sign(t.investor.user.id, t.envelopeId, t.body)).status).toBe(200);
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } });
    expect([inv.roiMinAnnual?.toFixed(2), inv.roiMaxAnnual?.toFixed(2)]).toEqual(["19.00", "22.00"]);
    expect((await prisma.esignFieldValue.findFirstOrThrow({ where: { envelopeId: t.envelopeId, fieldId: t.roiField.id } })).value).toBe("19.00% – 22.00%");
  });

  it("an edit of the package's terms after signing never touches the investment, and a new investment gets the new terms", async () => {
    const t = await draftReadyToSign();
    await sign(t.investor.user.id, t.envelopeId, t.body).expect(200);
    await patchPkg(t.pkg.package.id, { roiMin: "15", roiMax: "19" });
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } });
    expect([inv.roiMinAnnual?.toFixed(2), inv.roiMaxAnnual?.toFixed(2)]).toEqual(["14.00", "17.00"]);
    const next = await request(app).post("/investments").set(headersFor(t.investor.user.id)).send(commitBody(t.pkg.package.id)).expect(201);
    expect(next.body.investment.id).not.toBe(t.investmentId);
  });

  it("signing a package without terms is refused in plain words and signs nothing", async () => {
    const t = await draftReadyToSign();
    await prisma.package.update({ where: { id: t.pkg.package.id }, data: { roiMin: null, roiMax: null } });
    const res = await sign(t.investor.user.id, t.envelopeId, t.body);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/return terms for this package have not been set up/);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } })).status).toBe("draft");
  });

  it("if the package's terms change between the document being made and the signing transaction, nothing is signed", async () => {
    const t = await draftReadyToSign();
    const actual = await vi.importActual<typeof import("../../src/returns/terms")>("../../src/returns/terms");
    const spy = vi.mocked(termsModule.resolveRoiRange);
    // 1st call: the document is merged with 14-17. 2nd call (inside the signing transaction): the package now says 15-19.
    spy.mockImplementationOnce(actual.resolveRoiRange).mockImplementationOnce(async () => ({ min: new Prisma.Decimal("15"), max: new Prisma.Decimal("19") }));
    const res = await sign(t.investor.user.id, t.envelopeId, t.body);
    spy.mockImplementation(actual.resolveRoiRange);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/return terms of this package changed while your agreement was being prepared/);
    const inv = await prisma.investment.findUniqueOrThrow({ where: { id: t.investmentId } });
    expect(inv.status).toBe("draft");
    expect(inv.roiMinAnnual).toBeNull();
    expect(await prisma.esignFieldValue.count({ where: { envelopeId: t.envelopeId } })).toBe(0);
    // and signing again, with the terms unchanged, works
    expect((await sign(t.investor.user.id, t.envelopeId, t.body)).status).toBe(200);
  });
});

describe("a frozen range is never changed", () => {
  it("the database refuses to change it, and allows setting it from empty", async () => {
    const t = await draftReadyToSign();
    await sign(t.investor.user.id, t.envelopeId, t.body).expect(200);
    await expect(prisma.$executeRaw`UPDATE investments SET roi_min_annual = 1 WHERE id = ${t.investmentId}::uuid`).rejects.toThrow(/frozen once set/);
    await expect(prisma.$executeRaw`UPDATE investments SET roi_max_annual = 99 WHERE id = ${t.investmentId}::uuid`).rejects.toThrow(/frozen once set/);
    // an unrelated update still works
    await prisma.investment.update({ where: { id: t.investmentId }, data: { currentValue: "1.00" } });
  });
});
