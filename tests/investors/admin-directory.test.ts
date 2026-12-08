import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor, createUser } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createAdminWith, createInvestorWithPayoutAccount, type TestAdmin } from "../factories/refunds";
import { createActiveInvestment, createInvestorWithKyc } from "../factories/dashboard";

// The investor directory and one investor's summary: search, filters, sort, paging, the ledger as the
// source of capital, and no whole account number anywhere.

const IBAN = "GB29NWBK60161331926819";
const list = (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/investors").query(query).set(admin.headers);
const names = (res: { body: { investors: { fullName: string }[] } }) => res.body.investors.map((i) => i.fullName);

/** Four investors with known capital: Amara 50k, Bilal 75k, Chidi 25k, Dana none. */
async function seedDirectory() {
  const amara = await createActiveInvestment({ principal: "50000.00", fullName: "Amara Okafor" });
  const bilal = await createActiveInvestment({ principal: "75000.00", fullName: "Bilal Hussain" });
  const chidi = await createActiveInvestment({ principal: "25000.00", fullName: "Chidi Eze" });
  const dana = await createInvestorWithKyc("submitted", { fullName: "Dana Whitfield" });
  // Joined in a known order, oldest first.
  const joined = [amara, bilal, chidi, dana].map((x, i) => ({ id: x.investorProfile.id, at: new Date(Date.UTC(2026, 0, 1 + i)) }));
  for (const j of joined) await prisma.investorProfile.update({ where: { id: j.id }, data: { createdAt: j.at } });
  return { amara, bilal, chidi, dana };
}

describe("GET /admin/investors: what each row says", () => {
  it("counts the investments that stand, totals them, and reads active capital from the ledger", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const active = await createActiveInvestment({ principal: "50000.00", fullName: "Amara Okafor" });
    const investorId = active.investorProfile.id;
    await prisma.investment.update({ where: { id: active.investment.id }, data: { payoutFrequency: "quarterly" } });

    // A second package, signed and waiting for funds; a cancelled one and a draft, which do not stand.
    const category = await createCategory();
    const other = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const waiting = await createTestInvestment({ investorId, packageId: other.package.id, principal: "20000.00", status: "pending_funding" });
    await prisma.investment.update({ where: { id: waiting.id }, data: { payoutFrequency: "yearly" } });
    await createTestInvestment({ investorId, packageId: other.package.id, principal: "9000.00", status: "cancelled" });
    await createTestInvestment({ investorId, packageId: other.package.id, principal: "8000.00", status: "draft" });

    const res = await list(admin);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    const row = res.body.investors[0];
    expect(row).toMatchObject({
      id: investorId,
      fullName: "Amara Okafor",
      email: active.user.email,
      kycStatus: "approved",
      isPremium: false,
      investmentCount: 2,
      activeInvestmentCount: 1,
      committedTotal: "70000.00",
      activeCapital: "50000.00",
      bankStatus: "validated",
    });
    expect(row.rfid).toMatch(/^BX-RFID-\d{6}$/);
    expect(row.payoutFrequencies).toEqual(["quarterly", "yearly"]);
    expect(row.packages.map((p: { id: string }) => p.id).sort()).toEqual([active.investment.packageId, other.package.id].sort());
    expect(typeof row.joinedAt).toBe("string");

    // Capital is the ledger's: changing the investment row's principal moves nothing.
    await prisma.investment.update({ where: { id: active.investment.id }, data: { principal: "1.00" } });
    expect((await list(admin)).body.investors[0].activeCapital).toBe("50000.00");
  });

  it("an investor with nothing yet reads as zeros, no RFID, no KYC case and no bank account", async () => {
    const admin = await createAdminWith(["admin"]);
    const { investorProfile } = await createUser({ fullName: "New Person" });
    const row = (await list(admin)).body.investors.find((i: { id: string }) => i.id === investorProfile.id);
    expect(row).toMatchObject({ rfid: null, kycStatus: "not_started", investmentCount: 0, committedTotal: "0.00", activeCapital: "0.00", packages: [], payoutFrequencies: [], bankStatus: "none" });
  });
});

describe("GET /admin/investors: search, filters, sort and paging", () => {
  it("finds an investor by name, by email and by RFID, in any case and in part", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const { amara, bilal } = await seedDirectory();

    expect(names(await list(admin, { search: "okafor" }))).toEqual(["Amara Okafor"]);
    expect(names(await list(admin, { search: "AMARA OK" }))).toEqual(["Amara Okafor"]);
    expect(names(await list(admin, { search: bilal.user.email }))).toEqual(["Bilal Hussain"]);
    expect(names(await list(admin, { search: bilal.user.email.toUpperCase() }))).toEqual(["Bilal Hussain"]);

    const rfid = (await prisma.investorProfile.findUniqueOrThrow({ where: { id: amara.investorProfile.id } })).investorRfid!;
    expect(names(await list(admin, { search: rfid }))).toEqual(["Amara Okafor"]);
    expect(names(await list(admin, { search: rfid.slice("BX-RFID-".length) }))).toEqual(["Amara Okafor"]);
    expect(names(await list(admin, { search: rfid.toLowerCase() }))).toEqual(["Amara Okafor"]);

    const none = await list(admin, { search: "nobody-by-this-name" });
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ investors: [], total: 0 });
    // A wildcard typed into the box is just text.
    expect((await list(admin, { search: "%" })).body.total).toBe(0);
    expect((await list(admin, { search: "_" })).body.total).toBe(0);
  });

  it("filters by KYC status, premium flag and bank status, and the filters narrow one another", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const { amara, bilal, chidi, dana } = await seedDirectory();
    await prisma.investorProfile.update({ where: { id: bilal.investorProfile.id }, data: { isPremium: true } });
    await prisma.investingAccount.updateMany({ where: { investorId: chidi.investorProfile.id }, data: { validationStatus: "refused" } });
    const eve = await createInvestorWithKyc("rejected", { fullName: "Eve Nwosu" });
    await createUser({ fullName: "Frank Tan" }); // no KYC case at all

    expect(names(await list(admin, { kycStatus: "approved", sort: "joined", order: "asc" }))).toEqual(["Amara Okafor", "Bilal Hussain", "Chidi Eze"]);
    expect(names(await list(admin, { kycStatus: "pending" }))).toEqual(["Dana Whitfield"]);
    expect(names(await list(admin, { kycStatus: "rejected" }))).toEqual(["Eve Nwosu"]);
    expect(names(await list(admin, { kycStatus: "not_started" }))).toEqual(["Frank Tan"]);
    expect((await list(admin, { kycStatus: "under_review" })).body.total).toBe(0);

    expect(names(await list(admin, { premium: "true" }))).toEqual(["Bilal Hussain"]);
    expect((await list(admin, { premium: "false" })).body.total).toBe(5);

    expect(names(await list(admin, { bankStatus: "refused" }))).toEqual(["Chidi Eze"]);
    expect(names(await list(admin, { bankStatus: "validated", sort: "capital", order: "desc" }))).toEqual(["Bilal Hussain", "Amara Okafor"]);
    expect((await list(admin, { bankStatus: "none" })).body.investors.map((i: { fullName: string }) => i.fullName).sort()).toEqual(["Dana Whitfield", "Eve Nwosu", "Frank Tan"]);
    expect((await list(admin, { bankStatus: "not_validated" })).body.total).toBe(0);

    // Combined: approved AND premium AND validated.
    expect(names(await list(admin, { kycStatus: "approved", premium: "true", bankStatus: "validated" }))).toEqual(["Bilal Hussain"]);
    expect((await list(admin, { kycStatus: "rejected", premium: "true" })).body.total).toBe(0);
    // …and with a search on top.
    expect(names(await list(admin, { kycStatus: "approved", search: "chidi" }))).toEqual(["Chidi Eze"]);
    expect(amara.investorProfile.id).not.toBe(eve.investorProfile.id);
  });

  it("sorts by capital (from the ledger) and by joined date, either way, and pages with a stable total", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    await seedDirectory();

    expect(names(await list(admin, { sort: "capital", order: "desc" }))).toEqual(["Bilal Hussain", "Amara Okafor", "Chidi Eze", "Dana Whitfield"]);
    expect(names(await list(admin, { sort: "capital", order: "asc" }))).toEqual(["Dana Whitfield", "Chidi Eze", "Amara Okafor", "Bilal Hussain"]);
    expect(names(await list(admin, { sort: "joined", order: "asc" }))).toEqual(["Amara Okafor", "Bilal Hussain", "Chidi Eze", "Dana Whitfield"]);
    // Newest first is the default.
    expect(names(await list(admin))).toEqual(["Dana Whitfield", "Chidi Eze", "Bilal Hussain", "Amara Okafor"]);

    const page1 = await list(admin, { sort: "capital", order: "desc", page: "1", pageSize: "2" });
    const page2 = await list(admin, { sort: "capital", order: "desc", page: "2", pageSize: "2" });
    const page3 = await list(admin, { sort: "capital", order: "desc", page: "3", pageSize: "2" });
    expect(names(page1)).toEqual(["Bilal Hussain", "Amara Okafor"]);
    expect(names(page2)).toEqual(["Chidi Eze", "Dana Whitfield"]);
    expect(names(page3)).toEqual([]);
    for (const page of [page1, page2, page3]) expect(page.body).toMatchObject({ total: 4, pageSize: 2 });
    expect(page2.body.page).toBe(2);

    // The sort is on the ledger figure: a changed investment row does not reorder anyone.
    await prisma.investment.updateMany({ where: { status: "active" }, data: { principal: "1.00" } });
    expect(names(await list(admin, { sort: "capital", order: "desc" }))).toEqual(["Bilal Hussain", "Amara Okafor", "Chidi Eze", "Dana Whitfield"]);
  });

  it("refuses a bad filter value", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    expect((await list(admin, { kycStatus: "bogus" })).status).toBe(422);
    expect((await list(admin, { sort: "name" })).status).toBe(422);
    expect((await list(admin, { pageSize: "500" })).status).toBe(422);
  });
});

describe("GET /admin/investors/:id", () => {
  it("is the profile, KYC, the bank account's masked view and every investment past draft, with links", async () => {
    const admin = await createAdminWith(["admin"]);
    const active = await createActiveInvestment({ principal: "50000.00", fullName: "Amara Okafor" });
    const investorId = active.investorProfile.id;
    const category = await createCategory();
    const other = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const cancelled = await createTestInvestment({ investorId, packageId: other.package.id, principal: "9000.00", status: "cancelled" });
    await createTestInvestment({ investorId, packageId: other.package.id, principal: "8000.00", status: "draft" });

    const res = await request(app).get(`/admin/investors/${investorId}`).set(admin.headers);
    expect(res.status).toBe(200);
    const body = res.body;

    expect(body.investor).toMatchObject({ id: investorId, fullName: "Amara Okafor", email: active.user.email, isPremium: false, accountStatus: "active" });
    expect(body.investor.rfid).toMatch(/^BX-RFID-\d{6}$/);
    expect(body.kyc).toMatchObject({ status: "approved", kycId: active.kycProfile.id, link: { method: "GET", path: `/admin/compliance/${active.kycProfile.id}` } });

    expect(body.bank.status).toBe("validated");
    expect(body.bank.readiness).toMatchObject({ complete: true, ready: true });
    expect(body.bank.bankAccount.bankDetails.accountReference).toBe("••••6819");
    expect(body.bank.history).toEqual({ method: "GET", path: `/admin/investors/${investorId}/bank-account` });

    expect(body.totals).toMatchObject({ investmentCount: 1, activeInvestmentCount: 1, committedTotal: "50000.00", activeCapital: "50000.00" });

    // The cancelled investment is listed (history) but not in the totals; the draft is not shown.
    expect(body.investments.map((i: { id: string; status: string }) => [i.id, i.status]).sort()).toEqual([[active.investment.id, "active"], [cancelled.id, "cancelled"]].sort());
    const row = body.investments.find((i: { id: string }) => i.id === active.investment.id);
    expect(row).toMatchObject({ internalRef: active.investment.internalRef, principal: "50000.00", amountReceived: "50000.00", links: { detail: { path: `/admin/investments/${active.investment.id}` } } });
    expect(row.links.ledger).toEqual({ method: "GET", path: "/admin/ledger/transactions", query: { sourceType: "investment", sourceId: active.investment.id } });

    // The links work for the same admin.
    expect((await request(app).get(row.links.detail.path).set(admin.headers)).status).toBe(200);
    expect((await request(app).get(row.links.ledger.path).query(row.links.ledger.query).set(admin.headers)).status).toBe(200);
  });

  it("each investment row says how it ended, the way the investor's and the admin investment payloads do: null while running, maturity, or early_exit", async () => {
    const admin = await createAdminWith(["admin"]);
    const running = await createActiveInvestment({ principal: "50000.00" });
    const investorId = running.investorProfile.id;
    const category = await createCategory();
    const other = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const matured = await createTestInvestment({ investorId, packageId: other.package.id, principal: "20000.00", status: "matured" });
    const withdrawn = await createTestInvestment({ investorId, packageId: other.package.id, principal: "21000.00", status: "withdrawn" });
    const exited = await createTestInvestment({ investorId, packageId: other.package.id, principal: "22000.00", status: "matured" });
    await prisma.investment.update({ where: { id: exited.id }, data: { originalMaturityDate: new Date("2029-01-01T00:00:00Z") } });
    const pending = await createTestInvestment({ investorId, packageId: other.package.id, principal: "23000.00", status: "pending_funding" });

    const res = await request(app).get(`/admin/investors/${investorId}`).set(admin.headers);
    expect(res.status).toBe(200);
    const kindOf = (id: string) => res.body.investments.find((i: { id: string }) => i.id === id).maturityKind;
    expect(kindOf(running.investment.id)).toBeNull();
    expect(kindOf(pending.id)).toBeNull();
    expect(kindOf(matured.id)).toBe("maturity");
    expect(kindOf(withdrawn.id)).toBe("maturity");
    expect(kindOf(exited.id)).toBe("early_exit");
    // The same word the admin investment payload uses for the same row.
    const detail = await request(app).get(`/admin/investments/${exited.id}`).set(admin.headers);
    expect(detail.body.investment.maturityKind).toBe("early_exit");
  });

  it("an investor with no KYC case, no account and no investments is still a summary, not an error", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const { investorProfile } = await createUser({ fullName: "Empty Person" });
    const res = await request(app).get(`/admin/investors/${investorProfile.id}`).set(admin.headers);
    expect(res.status).toBe(200);
    expect(res.body.kyc).toMatchObject({ status: "not_started", kycId: null, link: null });
    expect(res.body.bank).toMatchObject({ status: "none", bankAccount: null, pendingChange: null });
    expect(res.body.bank.readiness.ready).toBe(false);
    expect(res.body.investments).toEqual([]);
    expect(res.body.totals).toMatchObject({ investmentCount: 0, committedTotal: "0.00", activeCapital: "0.00" });
  });

  it("shows the KYC country of residence, falling back to the sign-up country only while KYC has none", async () => {
    const admin = await createAdminWith(["admin"]);
    const { investorProfile } = await createApprovedInvestor();
    const country = async (signUp: string, kycResidence: string | null) => {
      await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { country: signUp } });
      await prisma.kycProfile.update({ where: { investorId: investorProfile.id }, data: { countryOfResidence: kycResidence } });
      return (await request(app).get(`/admin/investors/${investorProfile.id}`).set(admin.headers)).body.investor.country;
    };

    expect(await country("", "GB")).toBe("GB");
    expect(await country("US", "AE")).toBe("AE");
    expect(await country("PK", null)).toBe("PK");
    expect(await country("PK", "United Kingdom")).toBe("PK"); // saved before countries were ISO codes
    expect(await country("", null)).toBe("");
  });

  it("an unknown id is a 404 and a malformed one a 422", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    expect((await request(app).get("/admin/investors/00000000-0000-4000-8000-000000000000").set(admin.headers)).status).toBe(404);
    expect((await request(app).get("/admin/investors/not-a-uuid").set(admin.headers)).status).toBe(422);
  });
});

describe("who may read the directory", () => {
  it("finance admin, admin and super admin may; compliance admin, investors, agents and the signed-out may not", async () => {
    const { investorProfile, user } = await createUser({ fullName: "Someone" });
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const who = await createAdminWith(roles);
      expect((await list(who)).status, roles.join()).toBe(200);
      expect((await request(app).get(`/admin/investors/${investorProfile.id}`).set(who.headers)).status).toBe(200);
    }

    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await list(compliance)).status).toBe(403);
    expect((await request(app).get(`/admin/investors/${investorProfile.id}`).set(compliance.headers)).status).toBe(403);
    // Reading the masked bank account stays open to every admin, as before.
    expect((await request(app).get(`/admin/investors/${investorProfile.id}/bank-account`).set(compliance.headers)).status).toBe(200);

    // An investor cannot read the directory, their own entry in it, or anyone else's.
    const other = await createUser({ fullName: "Another Investor" });
    const asInvestor = { headers: authHeaderFor(user.id, { roles: ["investor"] }) };
    expect((await request(app).get("/admin/investors").set(asInvestor.headers)).status).toBe(403);
    expect((await request(app).get(`/admin/investors/${investorProfile.id}`).set(asInvestor.headers)).status).toBe(403);
    expect((await request(app).get(`/admin/investors/${other.investorProfile.id}`).set(asInvestor.headers)).status).toBe(403);
    expect((await request(app).get("/admin/investors").set(authHeaderFor(user.id, { roles: ["agent"] }))).status).toBe(403);
    expect((await request(app).get("/admin/investors")).status).toBe(401);
    expect((await request(app).get(`/admin/investors/${investorProfile.id}`)).status).toBe(401);
  });
});

describe("no whole account number anywhere", () => {
  it("neither the directory nor the summary nor the bank view returns an account number or IBAN", async () => {
    const admin = await createAdminWith(["super_admin"]);
    const { investorProfile } = await createInvestorWithPayoutAccount({ fullName: "Amara Okafor" });
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: investorProfile.id } });
    expect(JSON.stringify(account.bankDetails)).toContain(IBAN); // it is stored whole…

    const responses = [
      await list(admin),
      await list(admin, { search: "amara" }),
      await request(app).get(`/admin/investors/${investorProfile.id}`).set(admin.headers),
      await request(app).get(`/admin/investors/${investorProfile.id}/bank-account`).set(admin.headers),
    ];
    for (const res of responses) {
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(IBAN);
      expect(text).not.toContain("NWBK60161331926819");
      expect(text).not.toContain("60161331926819");
    }
    expect(JSON.stringify(responses[2].body)).toContain("••••6819");
  });
});
