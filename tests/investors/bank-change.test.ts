import { describe, expect, it } from "vitest";
import request from "supertest";
import type { Worker } from "bullmq";
import { vi } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { expireStalePendingChanges, runBankValidationRetry, settleBankValidations } from "../../src/investors/bank/changes";
import { createAdmin, createApprovedBusinessInvestor, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { DE_ADDRESS, DE_BANK_DETAILS, GB_ADDRESS, GB_BANK_DETAILS, createValidatedAccount, gbChangeBody, lastConfirmationCode, setBankAccountViaApi } from "../factories/bank";

// An investor's payout bank details are changed only by the investor. A first entry applies at once; a CHANGE
// to details that exist needs a 6-digit code emailed to them (investors/bank/changes.ts). These tests drive the
// real HTTP routes. The first-entry, plain-input and "Airwallex never blocks" rules are in bank-plain-inputs.test.ts.

async function newInvestor(fullName = "Amara Okafor") {
  const { user, investorProfile } = await createUser({ fullName });
  return { user, investorProfile, headers: authHeaderFor(user.id, { roles: ["investor"] }) };
}
type Investor = Awaited<ReturnType<typeof newInvestor>>;

/** An investor who already has saved details, so anything they submit that differs is a CHANGE and needs the code. */
async function investorWithAccount(fullName = "Amara Okafor") {
  const who = await newInvestor(fullName);
  await createValidatedAccount(who.investorProfile.id, who.investorProfile.fullName);
  return who;
}
/** A change to the saved account: the same details under another bank name. */
const changeBody = (who: Investor, bankName = "Changed Bank") => gbChangeBody(who.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, bankName } });

const submit = (who: Investor, body: Record<string, unknown> = gbChangeBody(who.investorProfile.fullName)) => request(app).post("/investors/me/bank-account/changes").set(who.headers).send(body);
const confirm = (who: Investor, changeId: string, code: string) => request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(who.headers).send({ code });
const resend = (who: Investor, changeId: string) => request(app).post(`/investors/me/bank-account/changes/${changeId}/resend`).set(who.headers);
const accountOf = (who: Investor) => prisma.investingAccount.findFirst({ where: { investorId: who.investorProfile.id } });
const savedBankName = async (who: Investor) => ((await accountOf(who))?.bankDetails as { bankName?: string } | null)?.bankName;
const codeMails = (to: string) => sentEmails.filter((m) => m.to === to && m.subject === "Your Investment Portal bank details confirmation code");
const aWrongCode = (right: string) => (right === "000000" ? "111111" : "000000");

describe("submitting a bank-details change", () => {
  it("a CHANGE to saved details emails a code and applies NOTHING until it is confirmed", async () => {
    const who = await investorWithAccount();
    const res = await submit(who, changeBody(who));
    expect(res.status).toBe(202);
    expect(res.body.outcome).toMatchObject({ status: "pending_confirmation", bankAccount: null, readiness: null });
    expect(res.body.outcome.change).toMatchObject({ resendsLeft: 3, attemptsLeft: env.OTP_MAX_ATTEMPTS });

    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);
    expect(await prisma.investingAccountChange.count()).toBe(0);
    expect(codeMails(who.user.email)).toHaveLength(1);
    expect(codeMails(who.user.email)[0].body).toMatch(/\b\d{6}\b/);
    // The email names no account detail.
    expect(codeMails(who.user.email)[0].body).not.toContain(GB_BANK_DETAILS.iban);

    const own = await request(app).get("/investors/me/bank-account").set(who.headers);
    expect(own.body.bankAccount.bankDetails.bankName).toBe(GB_BANK_DETAILS.bankName);
    expect(own.body.pendingChange.id).toBe(res.body.outcome.change.id);
  });

  it("stores only an HMAC of the code, never the code", async () => {
    const who = await investorWithAccount();
    await submit(who, changeBody(who));
    const code = lastConfirmationCode(who.user.email);
    const row = await prisma.investingAccountPendingChange.findFirstOrThrow({ where: { investorId: who.investorProfile.id } });
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.codeHash).not.toContain(code);
    expect(JSON.stringify(row)).not.toContain(`"${code}"`);
  });

  it("still refuses what is missing: an account number or an IBAN must be present, with a message, and nothing is saved or sent", async () => {
    const who = await newInvestor();
    const { iban: _omitted, ...withoutNumbers } = GB_BANK_DETAILS;
    const bad = await submit(who, gbChangeBody("Amara Okafor", { bankDetails: withoutNumbers }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("BANK_DETAILS_INVALID");
    expect(bad.body.error.details.issues).toEqual([expect.objectContaining({ field: "bankDetails.accountNumber", label: "Account number or IBAN", kind: "missing" })]);

    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
    expect(await accountOf(who)).toBeNull();
    expect(codeMails(who.user.email)).toHaveLength(0);
    expect(fakeAirwallex.validateCalls).toHaveLength(0); // our own completeness rules run first
  });

  it("refuses an incomplete account: the holder's names are required (an account number is enough, no IBAN needed); the postcode and the rest of the address are not", async () => {
    const who = await newInvestor();
    const res = await submit(who, { accountAddress: { street: "1 Test Street", city: "London", country: "GB" }, bankDetails: { bankName: "NatWest", country: "GB", accountNumber: "31926819", swiftBic: "NWBKGB2L" } });
    expect(res.status).toBe(422);
    const fields = res.body.error.details.issues.map((i: { field: string }) => i.field).sort();
    expect(fields).toEqual(["accountHolder.firstName", "accountHolder.lastName"]);
    expect(Object.keys(res.body.error.details.fieldErrors).sort()).toEqual(fields);
  });

  it("a country outside the four launch countries is validated by Airwallex too", async () => {
    const who = await newInvestor();
    const res = await submit(who, { accountHolder: { firstName: "Amara", lastName: "Okafor" }, accountAddress: DE_ADDRESS, bankDetails: DE_BANK_DETAILS });
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    await settleBankValidations();
    expect(fakeAirwallex.validateCalls).toHaveLength(1);
    expect(fakeAirwallex.validateCalls[0]).toMatchObject({ bankCountry: "DE", firstName: "Amara", lastName: "Okafor", address: { country: "DE", city: "Berlin" } });
    expect((await accountOf(who))?.validationStatus).toBe("validated");
  });

  it("saves a country Airwallex cannot send to: the investor is told nothing, the account ends refused for an admin to follow up", async () => {
    const who = await newInvestor();
    const res = await submit(who, gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, country: "KP", iban: undefined, accountNumber: "123456789" } }));
    expect(res.status).toBe(200);
    expect(res.body.outcome.status).toBe("applied");
    expect(res.body.outcome.readiness).toEqual({ complete: true, missing: [] });
    expect(res.body.outcome.bankAccount.validation).toBeUndefined();
    await settleBankValidations();
    expect(await accountOf(who)).toMatchObject({ validationStatus: "refused" });
  });

  it("a company's account is held in its registered name: no first/last name is accepted, and its KYB name is used", async () => {
    const { user, investorProfile } = await createApprovedBusinessInvestor({ fullName: "Sam Signatory" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const refused = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Sam Signatory"));
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("BANK_HOLDER_NOT_EDITABLE");

    const ok = await request(app).post("/investors/me/bank-account/changes").set(headers).send({ accountAddress: GB_ADDRESS, bankDetails: GB_BANK_DETAILS });
    expect(ok.status).toBe(200); // a first entry: saved at once, no code
    expect(ok.body.outcome.status).toBe("applied");
    await settleBankValidations();
    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: investorProfile.id } });
    expect(account).toMatchObject({ type: "company", legalName: "Acme Holdings Ltd", firstName: null, lastName: null });
    expect(fakeAirwallex.validateCalls[0]).toMatchObject({ entityType: "company", accountHolderName: "Acme Holdings Ltd" });
  });

  it("derives an individual's legal name from the first and last name", async () => {
    const who = await newInvestor("Someone Else");
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody("Amara Okafor"));
    expect(await accountOf(who)).toMatchObject({ legalName: "Amara Okafor", firstName: "Amara", lastName: "Okafor" });
  });

  it("an identical resubmission changes nothing and sends no code", async () => {
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    const before = sentEmails.length;
    const again = await submit(who);
    expect(again.status).toBe(200);
    expect(again.body.outcome).toEqual({ status: "unchanged", change: null, bankAccount: null, readiness: null });
    expect(sentEmails.length).toBe(before);
  });

  it("a new submission replaces the earlier pending change: its code stops working", async () => {
    const who = await investorWithAccount();
    const first = await submit(who, changeBody(who, "First Bank"));
    const firstCode = lastConfirmationCode(who.user.email);
    const second = await submit(who, changeBody(who, "A Different Bank"));
    expect(second.status).toBe(202);
    expect((await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: first.body.outcome.change.id } })).status).toBe("superseded");

    const stale = await confirm(who, first.body.outcome.change.id, firstCode);
    expect(stale.status).toBe(409);
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);

    const live = await confirm(who, second.body.outcome.change.id, lastConfirmationCode(who.user.email));
    expect(live.status).toBe(200);
    expect(live.body.bankAccount.bankDetails.bankName).toBe("A Different Bank");
  });

  it("allows at most 5 change requests per investor per hour", async () => {
    const who = await investorWithAccount();
    for (let i = 0; i < 5; i += 1) {
      const res = await submit(who, changeBody(who, `Bank number ${i}`));
      expect(res.status).toBe(202);
    }
    const sixth = await submit(who, changeBody(who, "Bank number 6"));
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.message).toMatch(/too many times in the last hour/);
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThan(3500); // the rest of the hour, as the counter has it
    expect(Number(sixth.headers["retry-after"])).toBeLessThanOrEqual(3600);
    // Another investor is not affected.
    const other = await investorWithAccount("Other Person");
    expect((await submit(other, changeBody(other))).status).toBe(202);
  });

  it("requires a signed-in investor", async () => {
    expect((await request(app).post("/investors/me/bank-account/changes").send(gbChangeBody())).status).toBe(401);
  });
});

describe("confirming a change", () => {
  it("applies it on the right code: account saved, change time set, validated, history and audit written", async () => {
    const who = await investorWithAccount();
    const before = await accountOf(who);
    const submitted = await submit(who, changeBody(who));
    const res = await confirm(who, submitted.body.outcome.change.id, lastConfirmationCode(who.user.email));
    expect(res.status).toBe(200);
    expect(res.body.bankAccount).toMatchObject({
      entityType: "individual",
      legalName: "Amara Okafor",
      address: { street: "1 Test Street", city: "London", postcode: "E1 1AA", country: "GB" },
      bankDetails: { bankName: "Changed Bank", country: "GB", accountReference: "••••6819", swiftBic: "NWBKGB2L" },
    });
    expect(res.body.bankAccount.validation).toBeUndefined(); // the bank network's answer is for admins only
    expect(res.body.bankAccount.detailsChangedAt).toEqual(expect.any(String));
    expect(res.body.readiness).toEqual({ complete: true, missing: [] });
    expect(JSON.stringify(res.body)).not.toContain(GB_BANK_DETAILS.iban);

    await settleBankValidations();
    const account = await accountOf(who);
    expect(account?.detailsChangedAt).not.toBeNull();
    expect(account?.validationStatus).toBe("validated");
    expect(account?.validatedAt).not.toBeNull();
    const history = await prisma.investingAccountChange.findMany();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: "change", changedFields: ["bankDetails.bankName"], oldMasked: expect.objectContaining({ bankName: GB_BANK_DETAILS.bankName }), confirmedBy: who.user.id });
    expect(account?.detailsChangedAt?.getTime()).toBeGreaterThan(before!.detailsChangedAt!.getTime());
    expect(await prisma.auditLog.count({ where: { action: "investor_bank_details_changed", actor: who.user.id } })).toBe(1);
    expect((await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: submitted.body.outcome.change.id } })).status).toBe("confirmed");
  });

  it("emails the investor the moment it takes effect", async () => {
    let worker: Worker | undefined;
    try {
      worker = createNotificationWorker();
      const who = await newInvestor();
      await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
      await vi.waitFor(() => expect(sentEmails.some((e) => e.to === who.user.email && /bank details for your Investment Portal payouts were changed/.test(e.subject))).toBe(true), { timeout: 8000 });
      const mail = sentEmails.find((e) => e.to === who.user.email && /were changed/.test(e.subject))!;
      expect(mail.body).not.toContain(GB_BANK_DETAILS.iban); // says it changed, never what it changed to
      expect(mail.body).toMatch(/contact our support team/);
    } finally {
      await worker?.close();
    }
  });

  it("tells the payments admins which investor's details took effect, and nothing about the account", async () => {
    const finance = await createAdmin({ roles: ["finance_admin"] });
    const compliance = await createAdmin({ roles: ["compliance_admin"] });
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { userId: who.user.id } });

    const told = await prisma.notification.findMany({ where: { type: "investors.bank_details_changed", userId: finance.user.id }, orderBy: { channel: "asc" } });
    expect(told.map((n) => n.channel)).toEqual(["email", "in_app"]);
    expect(told[0].payload).toEqual({ investorProfileId: profile.id });
    expect(await prisma.notification.count({ where: { type: "investors.bank_details_changed", userId: { in: [compliance.user.id, who.user.id] } } })).toBe(0);
  });

  it("a wrong code never applies it, and the tries run out after the limit even for the right code", async () => {
    const who = await investorWithAccount();
    const submitted = await submit(who, changeBody(who));
    const id = submitted.body.outcome.change.id;
    const right = lastConfirmationCode(who.user.email);

    const first = await confirm(who, id, aWrongCode(right));
    expect(first.status).toBe(400);
    expect(first.body.error.code).toBe("BANK_CHANGE_CODE_INVALID");
    expect(first.body.error.details.attemptsLeft).toBe(env.OTP_MAX_ATTEMPTS - 1);
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);

    for (let i = 1; i < env.OTP_MAX_ATTEMPTS; i += 1) await confirm(who, id, aWrongCode(right));
    const locked = await confirm(who, id, right);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThanOrEqual(1); // until a new code may be asked for
    expect(Number(locked.headers["retry-after"])).toBeLessThanOrEqual(env.OTP_RESEND_COOLDOWN_SECONDS);
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);
    expect(await prisma.investingAccountChange.count()).toBe(0);
  });

  it("counts simultaneous guesses atomically — a burst cannot get more tries than the limit", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    const right = lastConfirmationCode(who.user.email);
    const burst = await Promise.all(Array.from({ length: env.OTP_MAX_ATTEMPTS + 5 }, () => confirm(who, id, aWrongCode(right))));
    expect(burst.filter((r) => r.status === 400)).toHaveLength(env.OTP_MAX_ATTEMPTS);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(5);
    expect((await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id } })).attempts).toBe(env.OTP_MAX_ATTEMPTS);
  });

  it("an expired change is refused even with the right code, and nothing is applied", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    const code = lastConfirmationCode(who.user.email);
    await prisma.investingAccountPendingChange.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await confirm(who, id, code);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("BANK_CHANGE_EXPIRED");
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);
    const row = await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("expired");
    expect(row.proposed).toEqual({}); // the proposed details are dropped
  });

  it("closes stale unconfirmed changes (and drops what they held) when the upkeep job runs", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    await prisma.investingAccountPendingChange.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await expireStalePendingChanges()).toBe(1);
    expect(await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "expired", proposed: {} });
    const own = await request(app).get("/investors/me/bank-account").set(who.headers);
    expect(own.body.pendingChange).toBeNull();
  });

  it("another investor's change is a 404, never a 403 — and their code can't be used", async () => {
    const owner = await investorWithAccount();
    const stranger = await newInvestor("Other Person");
    const id = (await submit(owner, changeBody(owner))).body.outcome.change.id;
    const code = lastConfirmationCode(owner.user.email);
    expect((await confirm(stranger, id, code)).status).toBe(404);
    expect((await resend(stranger, id)).status).toBe(404);
    expect(await savedBankName(owner)).toBe(GB_BANK_DETAILS.bankName);
  });

  it("a code works once: the same change cannot be confirmed twice, even simultaneously", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    const code = lastConfirmationCode(who.user.email);
    const both = await Promise.all([confirm(who, id, code), confirm(who, id, code)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.investingAccountChange.count()).toBe(1);
    expect((await confirm(who, id, code)).status).toBe(409);
  });

  it("a code is bound to its own change", async () => {
    const who = await investorWithAccount();
    const a = (await submit(who, changeBody(who, "First Bank"))).body.outcome.change.id;
    const codeA = lastConfirmationCode(who.user.email);
    const b = (await submit(who, changeBody(who, "Second Bank"))).body.outcome.change.id;
    // The first change is superseded, so its code can't confirm the second either.
    const res = await confirm(who, b, codeA);
    expect(res.status).toBe(400);
    expect(a).not.toBe(b);
  });

  it("the history keeps masked values only — never a whole account number, IBAN or name", async () => {
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, iban: "GB82WEST12345698765432", swiftBic: "WESTGB2L" } }));

    const rows = await prisma.investingAccountChange.findMany({ orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => r.kind)).toEqual(["first_entry", "change"]);
    expect(rows[1].changedFields).toEqual(["bankDetails.iban", "bankDetails.swiftBic"]);
    expect(rows[1].oldMasked).toMatchObject({ accountReference: "••••6819", swift: "NWBK•••", holder: "A••• O•••" });
    expect(rows[1].newMasked).toMatchObject({ accountReference: "••••5432", swift: "WEST•••" });

    const everything = JSON.stringify(rows) + JSON.stringify(await prisma.auditLog.findMany());
    for (const secret of ["GB29NWBK60161331926819", "GB82WEST12345698765432", "60161331926819", "98765432", "NWBKGB2L", "WESTGB2L", "Amara Okafor", "Okafor"]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("the history cannot be rewritten or deleted, even directly in the database", async () => {
    const who = await newInvestor();
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    await expect(prisma.$executeRawUnsafe(`UPDATE investing_account_changes SET kind = 'change'`)).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRawUnsafe(`DELETE FROM investing_account_changes`)).rejects.toThrow(/append-only/);
    expect(await prisma.investingAccountChange.count()).toBe(1);
  });
});

describe("asking for the code again", () => {
  it("waits for the cooldown, then a new code replaces the old one", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    const oldCode = lastConfirmationCode(who.user.email);

    const tooSoon = await resend(who, id);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error.message).toMatch(/Please wait \d+ seconds/);
    expect(tooSoon.headers["retry-after"]).toBe(tooSoon.body.error.message.match(/Please wait (\d+) seconds/)![1]); // the very number the message gives
    expect(codeMails(who.user.email)).toHaveLength(1);

    await prisma.investingAccountPendingChange.update({ where: { id }, data: { lastSentAt: new Date(Date.now() - (env.OTP_RESEND_COOLDOWN_SECONDS + 5) * 1000) } });
    const again = await resend(who, id);
    expect(again.status).toBe(200);
    expect(again.body.change.resendsLeft).toBe(2);
    expect(codeMails(who.user.email)).toHaveLength(2);

    const newCode = lastConfirmationCode(who.user.email);
    if (newCode !== oldCode) expect((await confirm(who, id, oldCode)).status).toBe(400);
    expect((await confirm(who, id, newCode)).status).toBe(200);
  });

  it("allows at most 3 resends", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    const longAgo = () => prisma.investingAccountPendingChange.update({ where: { id }, data: { lastSentAt: new Date(Date.now() - 3600 * 1000) } });
    for (let i = 0; i < 3; i += 1) {
      await longAgo();
      expect((await resend(who, id)).status).toBe(200);
    }
    await longAgo();
    const fourth = await resend(who, id);
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.message).toMatch(/as many times as allowed/);
    expect(Number(fourth.headers["retry-after"])).toBeGreaterThanOrEqual(1); // until this change lapses
    expect(Number(fourth.headers["retry-after"])).toBeLessThanOrEqual(env.OTP_TTL_MINUTES * 60);
    expect(codeMails(who.user.email)).toHaveLength(4); // the original and three resends
  });

  it("a resend gives the tries back, and refuses once the change has expired", async () => {
    const who = await investorWithAccount();
    const id = (await submit(who, changeBody(who))).body.outcome.change.id;
    await confirm(who, id, aWrongCode(lastConfirmationCode(who.user.email)));
    await prisma.investingAccountPendingChange.update({ where: { id }, data: { lastSentAt: new Date(Date.now() - 3600 * 1000) } });
    await resend(who, id);
    expect((await prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id } })).attempts).toBe(0);

    await prisma.investingAccountPendingChange.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000), lastSentAt: new Date(Date.now() - 3600 * 1000) } });
    const expired = await resend(who, id);
    expect(expired.status).toBe(400);
    expect(expired.body.error.code).toBe("BANK_CHANGE_EXPIRED");
  });
});

describe("when Airwallex cannot be asked", () => {
  it("accepts and saves the details as not yet validated; a retry job validates them later", async () => {
    const who = await newInvestor();
    fakeAirwallex.failNextValidate("unreachable");
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());

    let account = await accountOf(who);
    expect(account).toMatchObject({ validationStatus: "not_validated", validatedAt: null });
    const own = await request(app).get("/investors/me/bank-account").set(who.headers);
    expect(own.body.readiness).toEqual({ complete: true, missing: [] }); // nothing of the bank network's state

    expect(await runBankValidationRetry()).toMatchObject({ validated: 1, refused: 0, unavailable: false });
    account = await accountOf(who);
    expect(account?.validationStatus).toBe("validated");
    expect(account?.validatedAt).not.toBeNull();
    expect((await request(app).get("/investors/me/bank-account").set(who.headers)).body.readiness).toEqual({ complete: true, missing: [] });
  });

  it("the retry job stops at the first 'could not be asked' and tries again next time", async () => {
    const who = await newInvestor();
    fakeAirwallex.failNextValidate("unreachable");
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    fakeAirwallex.failNextValidate("unreachable");
    expect(await runBankValidationRetry()).toMatchObject({ validated: 0, unavailable: true });
    expect((await accountOf(who))?.validationStatus).toBe("not_validated");
    expect(await runBankValidationRetry()).toMatchObject({ validated: 1 });
  });

  it("marks details refused when Airwallex refuses them on the retry, and tells payments admins in the bell, not the investor", async () => {
    let worker: Worker | undefined;
    try {
      worker = createNotificationWorker();
      const who = await newInvestor();
      const finance = await createAdmin({ roles: ["finance_admin"] }); // told of the refusal
      fakeAirwallex.failNextValidate("unreachable");
      await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
      fakeAirwallex.failNextValidate("refuse");
      expect(await runBankValidationRetry()).toMatchObject({ validated: 0, refused: 1 });

      const account = await accountOf(who);
      expect(account?.validationStatus).toBe("refused");
      expect(account?.validationMessage).toMatch(/required/i);
      const own = await request(app).get("/investors/me/bank-account").set(who.headers);
      expect(own.body.bankAccount.validation).toBeUndefined();
      expect(JSON.stringify(own.body)).not.toMatch(/required/i);
      expect(await prisma.notification.count({ where: { userId: finance.user.id, type: "payments.bank_details_refused", channel: "in_app" } })).toBe(1);
      // The bell alone (October 26): no email is written for it, and the investor is told nothing.
      expect(await prisma.notification.count({ where: { type: "payments.bank_details_refused", channel: "email" } })).toBe(0);
      expect(sentEmails.some((e) => e.to === who.user.email && /need attention|not accepted/.test(e.subject))).toBe(false);
    } finally {
      await worker?.close();
    }
  });

  it("leaves an incomplete account alone — there is nothing yet to validate", async () => {
    const who = await newInvestor();
    await prisma.investingAccount.create({ data: { investorId: who.investorProfile.id, type: "individual", legalName: "Amara Okafor", bankDetails: { bankName: "NatWest", country: "GB" } } });
    expect(await runBankValidationRetry()).toMatchObject({ validated: 0, refused: 0, skipped: 1 });
    expect(fakeAirwallex.validateCalls).toHaveLength(0);
  });
});

describe("requirements for any country", () => {
  it("serves the same fixed list for every country and asks Airwallex nothing", async () => {
    const who = await newInvestor();
    const get = (country: string) => request(app).get("/investors/me/bank-account/requirements").query({ country }).set(who.headers);

    const gb = await get("GB");
    expect(gb.status).toBe(200);
    expect(gb.body.requirements).toMatchObject({ country: "GB", entityType: "individual", currency: "USD" });
    expect(gb.body.requirements.source).toBeUndefined();
    const required = gb.body.requirements.fields.filter((f: { required: boolean }) => f.required).map((f: { name: string }) => f.name);
    expect(required).toEqual(["accountHolder.firstName", "accountHolder.lastName", "bankDetails.country", "bankDetails.bankName", "bankDetails.swiftBic"]);
    // The IBAN / account number are one-of, never required alone; the address is optional.
    expect(gb.body.requirements.oneOf).toEqual([["bankDetails.accountNumber", "bankDetails.iban"]]);
    expect(gb.body.requirements.fields.find((f: { name: string }) => f.name === "accountAddress.postcode")).toEqual({ name: "accountAddress.postcode", label: "Postcode", required: false });

    for (const country of ["DE", "KE", "KP"]) {
      const other = await get(country); // even a country Airwallex cannot send to: it is saved, then followed up by an admin
      expect(other.status, country).toBe(200);
      expect(other.body.requirements.fields).toEqual(gb.body.requirements.fields);
    }
    expect(fakeAirwallex.schemaCalls).toHaveLength(0);
  });

  it("a company is asked for no first or last name", async () => {
    const { user } = await createApprovedBusinessInvestor();
    const res = await request(app).get("/investors/me/bank-account/requirements").query({ country: "GB" }).set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(res.body.requirements.entityType).toBe("company");
    expect(res.body.requirements.fields.map((f: { name: string }) => f.name)).not.toContain("accountHolder.firstName");
  });

  it("refuses something that is not a country code", async () => {
    const who = await newInvestor();
    expect((await request(app).get("/investors/me/bank-account/requirements").query({ country: "UK" }).set(who.headers)).status).toBe(422);
  });
});

describe("what an admin sees, and cannot do", () => {
  async function adminHeaders(roles: string[] = ["compliance_admin"]) {
    const { user } = await createAdmin({ roles });
    return authHeaderFor(user.id, { roles });
  }

  it("shows the masked details, validation status, last-changed time and masked history", async () => {
    const who = await newInvestor();
    fakeAirwallex.failNextValidate("unreachable");
    await setBankAccountViaApi(who.headers, who.user.email, gbChangeBody());
    const res = await request(app).get(`/admin/investors/${who.investorProfile.id}/bank-account`).set(await adminHeaders());
    expect(res.status).toBe(200);
    expect(res.body.investor).toMatchObject({ id: who.investorProfile.id, name: "Amara Okafor" });
    expect(res.body.bankAccount).toMatchObject({
      legalName: "Amara Okafor",
      bankDetails: { accountReference: "••••6819", bankName: "National Westminster Bank" },
      validation: { status: "not_validated", validatedAt: null },
    });
    expect(res.body.bankAccount.detailsChangedAt).toEqual(expect.any(String));
    expect(res.body.readiness).toMatchObject({ complete: true, ready: false, validationStatus: "not_validated" });
    expect(res.body.history).toEqual([expect.objectContaining({ kind: "first_entry", before: null, after: expect.objectContaining({ accountReference: "••••6819" }) })]);
    expect(JSON.stringify(res.body)).not.toContain(GB_BANK_DETAILS.iban);
    expect(res.body.pendingChange).toBeNull();
  });

  it("shows only that a change is waiting — nothing of what it proposes", async () => {
    const who = await investorWithAccount();
    await submit(who, gbChangeBody(who.investorProfile.fullName, { accountAddress: { ...GB_ADDRESS, street: "9 Secret Lane" }, bankDetails: { ...GB_BANK_DETAILS, bankName: "Proposed Bank" } }));
    const res = await request(app).get(`/admin/investors/${who.investorProfile.id}/bank-account`).set(await adminHeaders(["finance_admin"]));
    expect(res.body.pendingChange).toEqual({ expiresAt: expect.any(String) });
    expect(res.body.bankAccount.bankDetails.bankName).toBe(GB_BANK_DETAILS.bankName); // what is saved, not what is proposed
    expect(JSON.stringify(res.body)).not.toContain("Secret Lane");
    expect(JSON.stringify(res.body)).not.toContain("Proposed Bank");
  });

  it("cannot edit them: no admin route writes bank details", async () => {
    const who = await newInvestor();
    const headers = await adminHeaders(["super_admin"]);
    const url = `/admin/investors/${who.investorProfile.id}/bank-account`;
    for (const method of ["post", "put", "patch", "delete"] as const) {
      expect((await request(app)[method](url).set(headers).send(gbChangeBody())).status).toBe(404);
    }
    expect((await request(app).post(`/admin/investors/${who.investorProfile.id}/bank-account/changes`).set(headers).send(gbChangeBody())).status).toBe(404);
    expect(await accountOf(who)).toBeNull();
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
  });

  it("an admin's own session cannot submit a change for an investor either (it is the caller's own account only)", async () => {
    const who = await newInvestor();
    const headers = await adminHeaders(["super_admin"]);
    const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody());
    expect(res.status).toBe(403); // the investor routes are for investor roles only (an admin has no investor profile either)
    expect(await accountOf(who)).toBeNull();
  });

  it("is for admins only, and unknown investors are 404", async () => {
    const who = await newInvestor();
    const url = `/admin/investors/${who.investorProfile.id}/bank-account`;
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get(url).set(who.headers)).status).toBe(403);
    expect((await request(app).get("/admin/investors/00000000-0000-4000-8000-000000000000/bank-account").set(await adminHeaders())).status).toBe(404);
  });
});
