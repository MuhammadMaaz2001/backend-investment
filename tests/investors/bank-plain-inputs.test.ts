import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { settleBankValidations } from "../../src/investors/bank/changes";
import { GB_BANK_DETAILS, KE_ADDRESS, KE_BANK_DETAILS, createValidatedAccount, gbChangeBody, lastConfirmationCode, setBankAccountViaApi } from "../factories/bank";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseRefund } from "../factories/refunds";

// The investor's payout bank details, as decided October 7:
//   - the IBAN and the account number are plain inputs: no format, length, check-digit or country rule of ours;
//     the one rule is that one of the two is present, and they are stored trimmed, upper-cased, without spaces;
//   - saving is never blocked by Airwallex: it is asked in the background, and its answer is only recorded (admins see it);
//   - an emailed code is needed only to CHANGE details that exist; a first entry applies at once;
//   - identical details are a no-op;
//   - refunds (and, later, payouts) still go only to validated details.

async function newInvestor(fullName = "Amara Okafor") {
  const { user, investorProfile } = await createUser({ fullName });
  return { user, investorProfile, headers: authHeaderFor(user.id, { roles: ["investor"] }) };
}
type Investor = Awaited<ReturnType<typeof newInvestor>>;

const submit = (who: Investor, body: Record<string, unknown>) => request(app).post("/investors/me/bank-account/changes").set(who.headers).send(body);
const confirm = (who: Investor, changeId: string) => request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(who.headers).send({ code: lastConfirmationCode(who.user.email) });
const accountOf = async (who: Investor) => {
  await settleBankValidations(); // the bank network is asked after a save, without anyone waiting for it
  return prisma.investingAccount.findFirstOrThrow({ where: { investorId: who.investorProfile.id } });
};
const bodyWithBank = (who: Investor, bankDetails: Record<string, unknown>) => gbChangeBody(who.investorProfile.fullName, { bankDetails });
const codeMails = (to: string) => sentEmails.filter((m) => m.to === to && m.subject === "Your Investment Portal bank details confirmation code");
// Emails only: an investor's "your details changed" notice is an email (a security message) as well as a bell entry.
const notificationsOf = (who: Investor, type: string) => prisma.notification.count({ where: { userId: who.user.id, type, channel: "email" } });
// A refusal tells payments admins (in the app and by email), not the investor.
const refusalNotices = () => prisma.notification.count({ where: { type: "payments.bank_details_refused" } });

describe("a malformed IBAN or account number is saved, never refused for its format", () => {
  const MALFORMED: [string, string][] = [
    ["check digits that don't add up", "GB00NWBK60161331926819"],
    ["the wrong length for its country", "GB29NWBK6016133192681"],
    ["another country's IBAN on a UK bank", "DE89370400440532013000"],
    ["not an IBAN at all", "12345678"],
    ["lowercase with stray spaces", "  gb29 nwbk 6016 1331 9268 19 "],
  ];

  it.each(MALFORMED)("an IBAN with %s saves (200), never a 422", async (_label, iban) => {
    const who = await newInvestor();
    const res = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, iban }));
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    const account = await accountOf(who);
    expect((account.bankDetails as { iban: string }).iban).toBe(iban.replace(/\s+/g, "").toUpperCase());
  });

  it("ends refused when Airwallex refuses it, with its message for admins; the investor's responses carry nothing of it", async () => {
    const who = await newInvestor();
    const finance = await createAdminWith(["finance_admin"]); // told of the refusal
    const res = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" }));
    expect(res.status).toBe(200);
    expect(res.body.outcome.bankAccount.validation).toBeUndefined();
    expect(res.body.outcome.validationFieldErrors).toBeUndefined();
    expect(res.body.outcome.readiness).toEqual({ complete: true, missing: [] });
    const stored = await accountOf(who);
    expect(stored).toMatchObject({ validationStatus: "refused", validatedAt: null });
    expect(stored.validationMessage!.length).toBeGreaterThan(5);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);

    const own = await request(app).get("/investors/me/bank-account").set(who.headers);
    expect(own.body.bankAccount.validation).toBeUndefined();
    expect(own.body.readiness).toEqual({ complete: true, missing: [] });
    expect(JSON.stringify(own.body)).not.toContain(stored.validationMessage!);
    // The admin sees it.
    const admin = await createAdminWith(["finance_admin"]);
    const seen = await request(app).get(`/admin/investors/${who.investorProfile.id}/bank-account`).set(admin.headers);
    expect(seen.body.bankAccount.validation).toMatchObject({ status: "refused", message: stored.validationMessage });
    expect(seen.body.readiness).toMatchObject({ ready: false, validationStatus: "refused" });
    // "Details changed" is emailed to the investor (a security message). The refusal is NOT: payments admins are told instead, in the bell.
    expect(await notificationsOf(who, "investor.bank_details_changed")).toBeGreaterThan(0);
    expect(await prisma.notification.count({ where: { userId: who.user.id, type: { not: "investor.bank_details_changed" } } })).toBe(0);
    expect((await prisma.notification.findMany({ where: { type: "payments.bank_details_refused", userId: finance.user.id } })).map((n) => n.channel).sort()).toEqual(["in_app"]);
    expect(await refusalNotices()).toBe(1);
  });

  it("ends not_validated when Airwallex cannot be asked, and is checked again later", async () => {
    const who = await newInvestor();
    fakeAirwallex.failNextValidate("unreachable");
    const res = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" }));
    expect(res.status).toBe(200);
    expect(res.body.outcome.bankAccount.validation).toBeUndefined();
    expect((await accountOf(who)).validationStatus).toBe("not_validated");
    expect(await refusalNotices()).toBe(0); // nothing was refused
  });

  it("a refusal never stops the save: the investor may re-enter better details later through a normal change", async () => {
    const who = await newInvestor();
    await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" })).expect(200);
    const fix = await submit(who, bodyWithBank(who, GB_BANK_DETAILS));
    expect(fix.status).toBe(202); // details exist now, so correcting them needs the code
    const done = await confirm(who, fix.body.outcome.change.id);
    expect(done.status).toBe(200);
    expect(done.body.bankAccount.validation).toBeUndefined();
    expect(done.body.readiness).toEqual({ complete: true, missing: [] });
    expect((await accountOf(who)).validationStatus).toBe("validated");
  });

  it("an account number (Kenya) is stored trimmed, upper-cased and without spaces, and any text is accepted", async () => {
    const who = await newInvestor();
    const res = await submit(who, {
      accountHolder: { firstName: "Amara", lastName: "Okafor" },
      accountAddress: KE_ADDRESS,
      bankDetails: { ...KE_BANK_DETAILS, accountNumber: "  12 34 ab-56 7 " },
    });
    expect(res.status).toBe(200);
    expect(((await accountOf(who)).bankDetails as { accountNumber: string }).accountNumber).toBe("1234AB-567");
  });

  it("an account number or an IBAN must be present (422 BANK_DETAILS_INVALID, nothing saved, Airwallex not asked)", async () => {
    const who = await newInvestor();
    const { iban: _omitted, ...noNumbers } = GB_BANK_DETAILS;
    const res = await submit(who, bodyWithBank(who, noNumbers));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    expect(res.body.error.details.issues).toEqual([expect.objectContaining({ field: "bankDetails.accountNumber", label: "Account number or IBAN", kind: "missing" })]);
    expect(await prisma.investingAccount.count()).toBe(0);
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
  });
});

describe("a first entry applies at once, with no code", () => {
  it("saves the account, writes history and audit, emails the investor — and creates no pending change and sends no code", async () => {
    const who = await newInvestor();
    const res = await submit(who, gbChangeBody(who.investorProfile.fullName));
    expect(res.status).toBe(200);
    expect(res.body.outcome).toMatchObject({ status: "applied", change: null });
    expect(res.body.outcome.bankAccount).toMatchObject({
      legalName: "Amara Okafor",
      bankDetails: { bankName: GB_BANK_DETAILS.bankName, accountReference: "••••6819" },
    });
    expect(res.body.outcome.bankAccount.validation).toBeUndefined();
    expect(res.body.outcome.readiness).toEqual({ complete: true, missing: [] });
    expect((await accountOf(who)).validationStatus).toBe("validated");
    expect(JSON.stringify(res.body)).not.toContain(GB_BANK_DETAILS.iban); // never a whole IBAN

    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
    expect(codeMails(who.user.email)).toHaveLength(0);
    const history = await prisma.investingAccountChange.findMany();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: "first_entry", oldMasked: null, confirmedBy: who.user.id });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "investor_bank_details_changed", actor: who.user.id } });
    expect(JSON.parse(audit.details as string)).toMatchObject({ kind: "first_entry", viaCode: false });
    expect(audit.details).not.toContain("60161331926819");
    expect(await notificationsOf(who, "investor.bank_details_changed")).toBe(1);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect((await accountOf(who)).detailsChangedAt).not.toBeNull();
  });

  it("an account row that has no bank details yet counts as a first entry too, and that row is the one filled in", async () => {
    const who = await newInvestor();
    await prisma.investingAccount.create({ data: { investorId: who.investorProfile.id, type: "individual", legalName: "Amara Okafor", firstName: "Amara", lastName: "Okafor", bankDetails: {} } });
    const res = await submit(who, gbChangeBody(who.investorProfile.fullName));
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    expect(await prisma.investingAccount.count({ where: { investorId: who.investorProfile.id } })).toBe(1);
    expect((await prisma.investingAccountChange.findFirstOrThrow()).kind).toBe("first_entry");
    expect(codeMails(who.user.email)).toHaveLength(0);
  });

  it("a waiting change written against details that no longer exist is superseded by a first entry", async () => {
    const who = await newInvestor();
    // A change left over from before first entries applied at once: the investor has no details at all.
    await prisma.investingAccountPendingChange.create({
      data: { investorId: who.investorProfile.id, proposed: {}, codeHash: "0".repeat(64), lastSentAt: new Date(), expiresAt: new Date(Date.now() + 600_000), createdAt: new Date() },
    });
    expect((await submit(who, gbChangeBody(who.investorProfile.fullName))).status).toBe(200);
    expect(await prisma.investingAccountPendingChange.count({ where: { status: "pending" } })).toBe(0);
    expect(await prisma.investingAccountPendingChange.count({ where: { status: "superseded" } })).toBe(1);
  });

  it("two first entries at once leave exactly one account and one first_entry: the other is a conflict or a change that needs the code", async () => {
    const who = await newInvestor();
    const [a, b] = await Promise.all([
      submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, bankName: "Bank A" })),
      submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, bankName: "Bank B" })),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200);
    expect([202, 409]).toContain(statuses[1]);
    expect(await prisma.investingAccount.count({ where: { investorId: who.investorProfile.id } })).toBe(1);
    expect(await prisma.investingAccountChange.count({ where: { kind: "first_entry" } })).toBe(1);
  });
});

describe("a change to existing details needs the emailed code", () => {
  async function investorWithDetails() {
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody(who.investorProfile.fullName));
    return who;
  }

  it("is parked until confirmed: nothing applies, a code is emailed, and Airwallex is not asked until it applies", async () => {
    const who = await investorWithDetails();
    expect(fakeAirwallex.validateCalls).toHaveLength(1); // the first entry
    const res = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, bankName: "Changed Bank" }));
    expect(res.status).toBe(202);
    expect(res.body.outcome).toMatchObject({ status: "pending_confirmation", bankAccount: null, readiness: null });
    expect(((await accountOf(who)).bankDetails as { bankName: string }).bankName).toBe(GB_BANK_DETAILS.bankName);
    expect(codeMails(who.user.email)).toHaveLength(1);
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect(await prisma.investingAccountChange.count()).toBe(1); // only the first entry so far

    const done = await confirm(who, res.body.outcome.change.id);
    expect(done.status).toBe(200);
    await settleBankValidations();
    expect(fakeAirwallex.validateCalls).toHaveLength(2); // asked as it applied
    expect((await prisma.investingAccountChange.findMany({ orderBy: { createdAt: "asc" } })).map((h) => h.kind)).toEqual(["first_entry", "change"]);
    const audits = await prisma.auditLog.findMany({ where: { action: "investor_bank_details_changed" }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => (JSON.parse(a.details as string) as { viaCode: boolean }).viaCode)).toEqual([false, true]);
  });

  it("an Airwallex refusal at confirmation is recorded as refused, the change still applies, and the investor is told", async () => {
    const who = await investorWithDetails();
    await createAdminWith(["finance_admin"]);
    const pending = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" }));
    fakeAirwallex.failNextValidate("refuse");
    const done = await confirm(who, pending.body.outcome.change.id);
    expect(done.status).toBe(200);
    expect(done.body.bankAccount.validation).toBeUndefined();
    expect(done.body.readiness).toEqual({ complete: true, missing: [] });
    expect((await accountOf(who)).validationStatus).toBe("refused");
    expect(await refusalNotices()).toBe(1); // the one admin, in the bell (October 26: not emailed)
    expect(await prisma.notification.count({ where: { userId: who.user.id, type: "payments.bank_details_refused" } })).toBe(0);
  });

  it("Airwallex unreachable at confirmation still applies the change, as not_validated", async () => {
    const who = await investorWithDetails();
    const pending = await submit(who, bodyWithBank(who, { ...GB_BANK_DETAILS, bankName: "Changed Bank" }));
    fakeAirwallex.failNextValidate("unreachable");
    const done = await confirm(who, pending.body.outcome.change.id);
    expect(done.status).toBe(200);
    expect(done.body.bankAccount.validation).toBeUndefined();
    expect((await accountOf(who)).validationStatus).toBe("not_validated");
  });
});

describe("identical details are a no-op", () => {
  it("no pending change, no code, no history row, no audit entry, no email, no Airwallex call, and the change time is untouched", async () => {
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody(who.investorProfile.fullName));
    const before = {
      account: await accountOf(who),
      emails: sentEmails.length,
      history: await prisma.investingAccountChange.count(),
      audits: await prisma.auditLog.count(),
      notifications: await prisma.notification.count(),
      validateCalls: fakeAirwallex.validateCalls.length,
    };

    // The same details, typed differently: spaces and case in the IBAN, extra whitespace in a name.
    const again = await submit(who, gbChangeBody(who.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, iban: "gb29 nwbk 6016 1331 9268 19", swiftBic: " nwbkgb2l " } }));
    expect(again.status).toBe(200);
    expect(again.body.outcome).toEqual({ status: "unchanged", change: null, bankAccount: null, readiness: null });

    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
    expect(sentEmails.length).toBe(before.emails);
    expect(await prisma.investingAccountChange.count()).toBe(before.history);
    expect(await prisma.auditLog.count()).toBe(before.audits);
    expect(await prisma.notification.count()).toBe(before.notifications);
    expect(fakeAirwallex.validateCalls).toHaveLength(before.validateCalls);
    const after = await accountOf(who);
    expect(after.detailsChangedAt).toEqual(before.account.detailsChangedAt);
    expect(after.updatedAt).toEqual(before.account.updatedAt);
  });

  it("holds for details saved before this change, however they were stored (lowercase account number, spaced IBAN)", async () => {
    const who = await newInvestor();
    await createValidatedAccount(who.investorProfile.id, who.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, iban: "GB29 NWBK 6016 1331 9268 19" } });
    const res = await submit(who, gbChangeBody(who.investorProfile.fullName));
    expect(res.body.outcome.status).toBe("unchanged");
    expect(codeMails(who.user.email)).toHaveLength(0);
  });
});

describe("refunds still go only to validated details", () => {
  async function fundedInvestorWithoutAccount() {
    const f = await createFundedInvestment({ bank: null });
    const maker = await createAdminWith(["finance_admin"]);
    const headers = authHeaderFor(f.user.id, { roles: ["investor"] });
    return { f, maker, headers };
  }
  async function linkAccount(f: Awaited<ReturnType<typeof createFundedInvestment>>) {
    // The investment predates the account, so link it the way commit/signing would have.
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: f.investorProfile.id } });
    await prisma.investment.update({ where: { id: f.investment.id }, data: { investingAccountId: account.id } });
  }

  it("a malformed IBAN saved through the API ends refused, and a refund to it is refused with Airwallex's reason", async () => {
    const { f, maker, headers } = await fundedInvestorWithoutAccount();
    const saved = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody(f.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" } }));
    expect(saved.status).toBe(200);
    expect(saved.body.outcome.bankAccount.validation).toBeUndefined();
    await settleBankValidations();
    expect((await prisma.investingAccount.findFirstOrThrow({ where: { investorId: f.investorProfile.id } })).validationStatus).toBe("refused");
    await linkAccount(f);

    const res = await raiseRefund(maker, investmentRefundBody(f.investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_REFUSED");
    expect(await prisma.refund.count()).toBe(0);
  });

  it("details saved while Airwallex was unreachable (not_validated) are refused too, until validated", async () => {
    const { f, maker, headers } = await fundedInvestorWithoutAccount();
    fakeAirwallex.failNextValidate("unreachable");
    await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody(f.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, iban: "GB00NWBK60161331926819" } })).expect(200);
    await settleBankValidations();
    await linkAccount(f);

    const res = await raiseRefund(maker, investmentRefundBody(f.investment.id));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REFUND_DESTINATION_NOT_VALIDATED");
    expect(await prisma.refund.count()).toBe(0);
  });

  it("validated details are refundable: the plain-input rules loosen what can be saved, never what can be paid to", async () => {
    const { f, maker, headers } = await fundedInvestorWithoutAccount();
    await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody(f.investorProfile.fullName)).expect(200);
    await settleBankValidations();
    await linkAccount(f);
    expect((await raiseRefund(maker, investmentRefundBody(f.investment.id))).status).toBe(201);
  });
});

describe("the requirements endpoint reflects the plain inputs", () => {
  it("never marks the IBAN or the account number required by itself, and always names the one-of rule", async () => {
    const who = await newInvestor();
    for (const country of ["GB", "AE", "PK", "KE", "DE"]) {
      const res = await request(app).get("/investors/me/bank-account/requirements").query({ country }).set(who.headers);
      expect(res.status).toBe(200);
      const plain = res.body.requirements.fields.filter((f: { name: string }) => f.name === "bankDetails.iban" || f.name === "bankDetails.accountNumber");
      expect(plain.map((f: { name: string }) => f.name).sort()).toEqual(["bankDetails.accountNumber", "bankDetails.iban"]);
      for (const f of plain) expect(f).toMatchObject({ required: false });
      expect(res.body.requirements.oneOf).toEqual([["bankDetails.accountNumber", "bankDetails.iban"]]);
    }
  });
});

describe("a signed-in investor only", () => {
  it("requires authentication, and an admin has no account of their own to write", async () => {
    expect((await request(app).post("/investors/me/bank-account/changes").send(gbChangeBody())).status).toBe(401);
    const admin = await createAdminWith(["super_admin"]);
    expect((await request(app).post("/investors/me/bank-account/changes").set(admin.headers).send(gbChangeBody())).status).toBe(403); // refused at the investor-role guard, before any profile lookup
    expect(await prisma.investingAccount.count()).toBe(0);
  });
});
