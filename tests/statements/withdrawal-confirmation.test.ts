import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { getStatementsQueue, runStatementsSweep, withdrawalConfirmationJobId } from "../../src/jobs/statements";
import { findWithdrawalConfirmationsMissing, generateWithdrawalConfirmation } from "../../src/statements/investorDocuments";
import { longDate } from "../../src/statements/document";
import { authHeaderFor } from "../helpers/auth";
import { extractPdfText } from "../helpers/pdfText";
import { assertEmbeddedFontsAreIntact } from "../helpers/pdfFontIntegrity";
import { ENGINE_WORDS } from "../helpers/documentScan";
import { createAdminWith } from "../factories/refunds";
import { INVESTOR_BANK } from "../factories/refunds";
import { approvedWithdrawal, payFinalPayout, paymentOfWithdrawal, sendQueued, settledInvestment, withdrawalApi, withdrawalSettlement } from "../factories/maturity";

// The withdrawal confirmation: one per PAYMENT that paid a withdrawal, written by a job after the settlement has committed. The amount, the
// day, why, and the last four characters of the account - never the whole account, never a deduction or what was due. A bank return after
// it was paid hides it from the investor (admins still see it); the withdrawal sent again is a new payment and gets its own.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const todayUtc = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

async function paidWithdrawal(options: { advanceDeduction?: string } = {}) {
  const m = await settledInvestment({ scenario: options.advanceDeduction ? "advance" : "none", ...(options.advanceDeduction ? { settlement: { advanceDeduction: options.advanceDeduction, reason: "private-reason-41414" } } : {}) });
  await payFinalPayout(m);
  const { withdrawal } = await approvedWithdrawal(m);
  await sendQueued();
  await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
  const paid = await prisma.withdrawal.findUniqueOrThrow({ where: { id: withdrawal.id } });
  expect(paid.status).toBe("paid");
  return { ...m, withdrawal: paid, payment: await paymentOfWithdrawal(withdrawal.id) };
}

const confirmationOf = (paymentId: string) => prisma.statement.findUniqueOrThrow({ where: { paymentTransactionId: paymentId } });

describe("when a withdrawal is paid", () => {
  it("the settlement queues the confirmation of that payment once it has committed, and does not write it itself", async () => {
    const w = await paidWithdrawal();
    const job = await getStatementsQueue().getJob(withdrawalConfirmationJobId(w.payment.id));
    expect(job?.name).toBe("withdrawal_confirmation");
    expect(job?.data).toEqual({ paymentId: w.payment.id });
    expect(await prisma.statement.count({ where: { kind: "withdrawal_confirmation" } })).toBe(0);
  });

  it("nothing is written for a payment that has not paid it", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const { withdrawal } = await approvedWithdrawal(m);
    const payment = await paymentOfWithdrawal(withdrawal.id);
    expect(await generateWithdrawalConfirmation(payment.id)).toBe("not_ready");
    expect(await generateWithdrawalConfirmation("00000000-0000-4000-8000-000000000000")).toBe("not_ready");
    expect(await prisma.statement.count({ where: { kind: "withdrawal_confirmation" } })).toBe(0);
  });
});

describe("generateWithdrawalConfirmation", () => {
  it("writes a private, hashed PDF with the amount, the day, the reason and the account's last four characters only", async () => {
    const w = await paidWithdrawal({ advanceDeduction: "123.45" });
    expect(await generateWithdrawalConfirmation(w.payment.id)).toBe("created");
    const row = await confirmationOf(w.payment.id);
    expect(row).toMatchObject({ kind: "withdrawal_confirmation", investorId: w.investorProfile.id, investmentId: w.investment.id, withdrawalId: w.withdrawal.id, paymentTransactionId: w.payment.id });
    expect(row.periodStart!.toISOString()).toBe(todayUtc().toISOString());
    expect(row.periodEnd!.toISOString()).toBe(todayUtc().toISOString());
    expect(row.fileKey).toMatch(/^statements\/[A-Za-z0-9_-]{32}\.pdf$/);
    const bytes = await getObjectBytes(row.fileKey);
    expect(row.contentHash).toBe(sha256(bytes));
    await assertEmbeddedFontsAreIntact(bytes);

    const text = (await extractPdfText(bytes)).join("\n");
    expect(text).toContain("Withdrawal Confirmation");
    expect(text).toContain(w.investment.internalRef);
    expect(text).toContain("USD 99,876.55"); // what was paid: the principal less the deduction, but no deduction is named
    expect(w.withdrawal.amount.toFixed(2)).toBe("99876.55");
    expect(text).toContain(longDate(todayUtc()));
    expect(text).toContain("Maturity");
    expect(text).toContain("Bank account ending in 6819");
    expect(text).toContain("Paid by the company");
    // never more of the account than its last four characters
    const iban = INVESTOR_BANK.iban;
    for (let n = 5; n <= iban.length; n += 1) expect(text.replace(/\s+/g, "")).not.toContain(iban.slice(-n));
    expect(text).not.toContain("123.45");
    expect(text).not.toContain("100,000.00");
    expect(text).not.toContain("private-reason-41414");
    expect(text).not.toMatch(/amount due/i);
    expect(text).not.toMatch(ENGINE_WORDS);
    expect(text).not.toContain(w.user.email);
  });

  it("tells the investor once, in the app only, with a link to the document; two runs at once leave one", async () => {
    const w = await paidWithdrawal();
    const results = await Promise.all([generateWithdrawalConfirmation(w.payment.id), generateWithdrawalConfirmation(w.payment.id)]);
    expect([...results].sort()).toEqual(["created", "exists"]);
    expect(await generateWithdrawalConfirmation(w.payment.id)).toBe("exists");
    const row = await confirmationOf(w.payment.id);
    const rows = await prisma.notification.findMany({ where: { userId: w.user.id, type: "investor.withdrawal_confirmation_ready" } });
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["in_app", "sent"]]);
    expect(rows[0].payload).toMatchObject({ statementId: row.id });
  });
});

describe("who sees it", () => {
  it("is in the investor's documents and downloadable by them alone", async () => {
    const w = await paidWithdrawal();
    await generateWithdrawalConfirmation(w.payment.id);
    const row = await confirmationOf(w.payment.id);
    const mine = authHeaderFor(w.user.id);
    const item = (await request(app).get("/documents").set(mine)).body.documents.find((d: { kind: string }) => d.kind === "withdrawal_confirmation");
    expect(item).toMatchObject({ id: row.id, title: "Withdrawal confirmation", investmentId: w.investment.id, periodStart: row.periodStart!.toISOString().slice(0, 10) });
    const dl = await request(app).get(`/documents/withdrawal_confirmation/${row.id}/download`).set(mine);
    expect(dl.status).toBe(200);
    expect(dl.body.filename).toBe(`Investment-Portal-withdrawal-confirmation-${w.investment.internalRef}-${row.periodEnd!.toISOString().slice(0, 10)}.pdf`);
    expect(sha256(Buffer.from(await (await fetch(dl.body.url)).arrayBuffer()))).toBe(row.contentHash);

    const other = await settledInvestment({ scenario: "none" });
    expect((await request(app).get(`/documents/withdrawal_confirmation/${row.id}/download`).set(authHeaderFor(other.user.id))).status).toBe(404);
  });

  it("a bank return after it was paid hides it from the investor (admins still see it); paid again, the new payment gets its own", async () => {
    const w = await paidWithdrawal();
    await generateWithdrawalConfirmation(w.payment.id);
    const first = await confirmationOf(w.payment.id);
    const mine = authHeaderFor(w.user.id);

    expect((await withdrawalSettlement(w.withdrawal.id, "payout.transfer.failed", "Account closed")).status).toBe(200);
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: w.payment.id } })).status).toBe("failed");
    const kinds = async () => (await request(app).get("/documents").set(mine)).body.documents.map((d: { kind: string; id: string }) => `${d.kind}:${d.id}`);
    expect(await kinds()).not.toContain(`withdrawal_confirmation:${first.id}`);
    expect((await request(app).get(`/documents/withdrawal_confirmation/${first.id}/download`).set(mine)).status).toBe(404);

    const admin = await createAdminWith(["finance_admin"]);
    const adminList = await request(app).get(`/admin/investments/${w.investment.id}/documents`).set(admin.headers);
    expect(adminList.body.documents.find((d: { id: string }) => d.id === first.id)).toMatchObject({ kind: "withdrawal_confirmation", visibleToInvestor: false, returnedByBank: true });

    // Released after a fresh bank check and paid again: a new payment, a new confirmation; the old one stays hidden.
    expect((await withdrawalApi.release(w.maker, w.withdrawal.id)).status).toBe(200);
    await sendQueued();
    await withdrawalSettlement(w.withdrawal.id, "payout.transfer.paid");
    const second = await paymentOfWithdrawal(w.withdrawal.id);
    expect(second.id).not.toBe(w.payment.id);
    expect(await generateWithdrawalConfirmation(w.payment.id)).toBe("exists");
    expect(await generateWithdrawalConfirmation(second.id)).toBe("created");
    const listed = await kinds();
    expect(listed).toContain(`withdrawal_confirmation:${(await confirmationOf(second.id)).id}`);
    expect(listed).not.toContain(`withdrawal_confirmation:${first.id}`);
  });
});

describe("the backstop", () => {
  it("finds a paid withdrawal's payment with no confirmation and queues it again", async () => {
    const w = await paidWithdrawal();
    await getStatementsQueue().obliterate({ force: true });
    expect(await findWithdrawalConfirmationsMissing()).toEqual([{ id: w.payment.id }]);
    await runStatementsSweep();
    expect((await getStatementsQueue().getJob(withdrawalConfirmationJobId(w.payment.id)))?.data).toEqual({ paymentId: w.payment.id });
    await generateWithdrawalConfirmation(w.payment.id);
    expect(await findWithdrawalConfirmationsMissing()).toEqual([]);
  });
});
