import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createApprovedInvestor, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { AE_ADDRESS, AE_BANK_DETAILS, GB_BANK_DETAILS, gbChangeBody, lastConfirmationCode } from "../factories/bank";

// The payout bank account applies at once when no bank details exist yet; a change to existing details
// becomes a pending change the investor confirms with an emailed code (tests/investors/bank-change.test.ts,
// bank-plain-inputs.test.ts). The identity document and next of kin always apply immediately.

const confirmWith = (headers: Record<string, string>, email: string, changeId: string) =>
  request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(headers).send({ code: lastConfirmationCode(email) });

describe("Invest-flow data — investor agreement profile", () => {
  it("applies identity, next of kin and a first bank account at once, with no code", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const empty = await request(app).get("/investors/me/agreement-profile").set(headers);
    expect(empty.status).toBe(200);
    expect(empty.body.agreementProfile).toEqual({
      identityDocumentType: null,
      identityDocumentNumber: null,
      nextOfKin: null,
      investingAccount: null,
    });
    expect(empty.body.pendingBankChange).toBeNull();
    expect(empty.body.requirements.complete).toBe(false); // see tests/investors/agreement-requirements.test.ts

    const created = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(headers)
      .send({
        identityDocumentType: "passport",
        identityDocumentNumber: "AB1234567",
        nextOfKin: { name: "Jane Doe", relationship: "Spouse", phone: "+971500000000" },
        ...gbChangeBody("John Doe"),
      });
    expect(created.status).toBe(200);
    expect(created.body.agreementProfile.identityDocumentType).toBe("passport");
    expect(created.body.agreementProfile.identityDocumentNumber).toBe("••••4567"); // masked: only the last four characters
    expect(JSON.stringify(created.body)).not.toContain("AB1234567");
    const stored = await prisma.investorProfile.findUniqueOrThrow({ where: { userId: user.id } });
    expect(stored.identityDocumentNumber).toBe("AB1234567"); // the record itself keeps the whole number
    expect(created.body.agreementProfile.nextOfKin).toEqual({
      name: "Jane Doe",
      relationship: "Spouse",
      phone: "+971500000000",
      email: null,
      address: null,
    });
    // The bank details did not exist yet, so the account is saved at once — no code, nothing pending.
    expect(created.body.bankAccountChange).toMatchObject({ status: "applied", change: null });
    expect(created.body.bankAccountChange.bankAccount.validation).toBeUndefined(); // the bank network's answer is for admins only
    expect(created.body.pendingBankChange).toBeNull();
    expect(created.body.agreementProfile.investingAccount).not.toBeNull();
    expect(await prisma.investingAccount.count()).toBe(1);
    expect(await prisma.investingAccountPendingChange.count()).toBe(0);
    expect(created.body.requirements.complete).toBe(true);

    const reRead = await request(app).get("/investors/me/agreement-profile").set(headers);
    expect(reRead.body.agreementProfile.investingAccount).toMatchObject({
      legalName: "John Doe",
      firstName: "John",
      lastName: "Doe",
      currency: "USD", // shown, never stored or asked for
      bankDetails: { bankName: GB_BANK_DETAILS.bankName, country: "GB", accountReference: "••••6819", swiftBic: "NWBKGB2L" },
    });
    expect(JSON.stringify(reRead.body)).not.toContain(GB_BANK_DETAILS.iban); // never the whole number
    expect(reRead.body.requirements.complete).toBe(true);
    expect(reRead.body.pendingBankChange).toBeNull();
  });

  it("a later change replaces only the part that is sent; identity untouched, next of kin cleared", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "AB1234567", nextOfKin: { name: "Jane Doe" } });
    const first = await request(app).patch("/investors/me/agreement-profile").set(headers).send(gbChangeBody("John Doe"));
    expect(first.body.bankAccountChange.status).toBe("applied");

    // Only the bank details are sent: the holder and the address stay as they were.
    const updated = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(headers)
      .send({ nextOfKin: null, bankDetails: { bankName: "Emirates NBD", country: "AE", iban: AE_BANK_DETAILS.iban, swiftBic: AE_BANK_DETAILS.swiftBic } });
    expect(updated.status).toBe(200);
    expect(updated.body.agreementProfile.identityDocumentNumber).toBe("••••4567"); // untouched (shown masked)
    expect(updated.body.agreementProfile.nextOfKin).toBeNull();
    expect(updated.body.bankAccountChange.status).toBe("pending_confirmation");
    // Until the code is confirmed the account still shows the old bank.
    expect(updated.body.agreementProfile.investingAccount.bankDetails.country).toBe("GB");

    await confirmWith(headers, user.email, updated.body.bankAccountChange.change.id);
    const after = await request(app).get("/investors/me/agreement-profile").set(headers);
    expect(after.body.agreementProfile.investingAccount).toMatchObject({
      legalName: "John Doe", // the holder and the address were not sent, so they stay
      address: { city: "London", country: "GB" },
      bankDetails: { bankName: "Emirates NBD", country: "AE", accountReference: "••••3456" },
    });
  });

  it("a company's account is held in the company's KYB name", async () => {
    const { investorProfile } = await createApprovedInvestor();

    await prisma.kycProfile.update({ where: { investorId: investorProfile.id }, data: { kycType: "business" } });
    await prisma.companyKyc.create({
      data: {
        kycProfileId: (await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } })).id,
        companyName: "Acme Holdings Ltd",
      },
    });

    const headers = authHeaderFor(investorProfile.userId, { roles: ["investor"] });
    const res = await request(app).patch("/investors/me/agreement-profile").set(headers).send({ accountAddress: AE_ADDRESS, bankDetails: AE_BANK_DETAILS });
    expect(res.status).toBe(200);
    expect(res.body.bankAccountChange.status).toBe("applied");

    const account = await prisma.investingAccount.findFirstOrThrow({ where: { investorId: investorProfile.id } });
    expect(account.type).toBe("company");
    expect(account.legalName).toBe("Acme Holdings Ltd");
  });

  it("refuses an incomplete bank account at save (each country's required details), with a message per field", async () => {
    const { user } = await createUser();
    const res = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ identityDocumentNumber: "AB1234567", bankDetails: { bankName: "Some Bank", country: "GB" } });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("BANK_DETAILS_INVALID");
    // The identity number in the same request had already been applied (it is not part of the bank change).
    const profile = await request(app).get("/investors/me/agreement-profile").set(authHeaderFor(user.id, { roles: ["investor"] }));
    expect(profile.body.agreementProfile.identityDocumentNumber).toBe("••••4567");
  });

  it("a single legal name is refused — the holder is entered as a first and last name", async () => {
    const { user } = await createUser();
    const res = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ legalName: "John Doe" });
    expect(res.status).toBe(422);
  });

  it("refuses a currency, as before", async () => {
    const { user } = await createUser();
    const res = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({ bankDetails: { ...GB_BANK_DETAILS, currency: "EUR" } });
    expect(res.status).toBe(422);
  });

  it("accepts a variety of real-world identity document numbers without over-validating", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    for (const number of ["AB1234567", "12-345-6789012-3", "1234 567 890", "A/123456"]) {
      const res = await request(app)
        .patch("/investors/me/agreement-profile")
        .set(headers)
        .send({ identityDocumentType: "national_id", identityDocumentNumber: number });
      expect(res.status, `expected ${number} to be accepted`).toBe(200);
      expect(res.body.agreementProfile.identityDocumentNumber).toBe(`••••${number.replace(/\s+/g, "").slice(-4)}`);
      const stored = await prisma.investorProfile.findUniqueOrThrow({ where: { userId: user.id } });
      expect(stored.identityDocumentNumber).toBe(number.trim());
    }
  });

  it("rejects an identity document number that's too short or contains disallowed characters", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const tooShort = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(headers)
      .send({ identityDocumentType: "passport", identityDocumentNumber: "AB" });
    expect(tooShort.status).toBe(422);

    const badChars = await request(app)
      .patch("/investors/me/agreement-profile")
      .set(headers)
      .send({ identityDocumentType: "passport", identityDocumentNumber: "AB#1234567" });
    expect(badChars.status).toBe(422);
  });

  it("ownership — investor A never sees or affects investor B's agreement profile", async () => {
    const { user: userA } = await createUser();
    const { user: userB } = await createUser();

    await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(userA.id, { roles: ["investor"] }))
      .send({ identityDocumentType: "passport", identityDocumentNumber: "AAAAA111" });

    const bView = await request(app)
      .get("/investors/me/agreement-profile")
      .set(authHeaderFor(userB.id, { roles: ["investor"] }));
    expect(bView.body.agreementProfile.identityDocumentNumber).toBeNull();

    await request(app)
      .patch("/investors/me/agreement-profile")
      .set(authHeaderFor(userB.id, { roles: ["investor"] }))
      .send({ identityDocumentType: "national_id", identityDocumentNumber: "BBBBB222" });

    const aView = await request(app)
      .get("/investors/me/agreement-profile")
      .set(authHeaderFor(userA.id, { roles: ["investor"] }));
    expect(aView.body.agreementProfile.identityDocumentNumber).toBe("••••A111"); // untouched by B's write
  });

  it("never writes a passport number or bank details to stdout", async () => {
    const { user } = await createUser();
    const secretPassport = "SECRET-PASSPORT-99887766";
    const secretAccountNumber = "SECRET-ACCOUNT-11223344";

    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    // @ts-expect-error — narrowing process.stdout.write's overloaded signature isn't worth it
    // for a test-only spy; we only care about capturing the string chunks pino writes.
    process.stdout.write = (chunk: unknown, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk?.toString?.() ?? "");
      return originalWrite(chunk as never, ...(rest as []));
    };

    try {
      await request(app)
        .patch("/investors/me/agreement-profile")
        .set(authHeaderFor(user.id, { roles: ["investor"] }))
        .send({
          identityDocumentType: "passport",
          identityDocumentNumber: secretPassport,
          bankDetails: { bankName: "Some Bank", country: "US", accountNumber: secretAccountNumber },
        });
      // And the confirmation flow: a first entry (saved at once), then a change to it, then the code itself.
      await request(app)
        .post("/investors/me/bank-account/changes")
        .set(authHeaderFor(user.id, { roles: ["investor"] }))
        .send(gbChangeBody());
      const submitted = await request(app)
        .post("/investors/me/bank-account/changes")
        .set(authHeaderFor(user.id, { roles: ["investor"] }))
        .send(gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, bankName: "Changed Bank" } }));
      await request(app)
        .post(`/investors/me/bank-account/changes/${submitted.body.outcome.change.id}/confirm`)
        .set(authHeaderFor(user.id, { roles: ["investor"] }))
        .send({ code: lastConfirmationCode(user.email) });
    } finally {
      process.stdout.write = originalWrite;
    }

    const logged = chunks.join("");
    expect(logged).not.toContain(secretPassport);
    expect(logged).not.toContain(secretAccountNumber);
    expect(logged).not.toContain(GB_BANK_DETAILS.iban);
  });
});
