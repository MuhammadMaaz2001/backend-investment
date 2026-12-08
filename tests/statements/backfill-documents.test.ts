import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getObjectBytes } from "../../src/lib/s3";
import { extractPdfText } from "../helpers/pdfText";
import { createTestTemplate } from "../factories/esign";
import { backfillInvestorDocuments } from "../../src/statements/backfillDocuments";
import { createActiveFor, createReturnsPackage } from "../factories/returns";
import { approvedWithdrawal, payFinalPayout, paymentOfWithdrawal, sendQueued, settledInvestment, withdrawalSettlement } from "../factories/maturity";

// The one-off backfill (scripts/dev-backfill-investor-documents.ts): the three investor documents for records that existed before them,
// with no bell entry, idempotent, and an investment with no signed return range reported rather than guessed.

const NEW_NOTICE_TYPES = ["investor.investment_certificate_ready", "investor.withdrawal_confirmation_ready"];

describe("backfillInvestorDocuments", () => {
  it("writes each missing document once, rings no bell, reports what cannot be written yet, and a second run writes nothing", async () => {
    // A paid withdrawal on an activated investment, an envelope signed on another, and an active investment with no signed range.
    const m = await settledInvestment({ scenario: "none" });
    await payFinalPayout(m);
    const { withdrawal } = await approvedWithdrawal(m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    const payment = await paymentOfWithdrawal(withdrawal.id);
    const { pkg } = await createReturnsPackage();
    const noRange = await createActiveFor(pkg.id, { start: "2026-01-01", roi: null, fullName: "No Range Investor" });
    // signed by a seed with no IP recorded, as some dev envelopes were
    const template = await createTestTemplate({ name: `Agreement ${randomUUID()}`, activate: false });
    const envelope = await prisma.esignEnvelope.create({ data: { templateId: template.id, investmentId: m.investment.id, status: "completed", finalPdfUrl: "esign/envelopes/x/signed.pdf", documentHash: "a".repeat(64), completedDate: new Date(), createdAt: new Date() } });
    await prisma.esignRecipient.create({ data: { envelopeId: envelope.id, role: "investor", status: "signed", signedDate: new Date(), ipAddress: null, displayName: "Amara Okafor" } });

    const first = await backfillInvestorDocuments();
    expect(first.investmentCertificates).toMatchObject({ created: 1, existed: 0 });
    expect(first.withdrawalConfirmations).toEqual({ created: 1, existed: 0, notReady: 0 });
    expect(first.signingCertificates).toEqual({ created: 1, existed: 0, notReady: 0 });
    const signing = await prisma.statement.findUniqueOrThrow({ where: { envelopeId: envelope.id } });
    expect((await extractPdfText(await getObjectBytes(signing.fileKey))).join("\n")).toMatch(/IP address\s+Not recorded/);
    expect(first.unresolved).toEqual([{ internalRef: noRange.investment.internalRef, reason: expect.stringMatching(/return range/) }]);
    expect(await prisma.statement.count({ where: { kind: "investment_certificate", investmentId: m.investment.id } })).toBe(1);
    expect(await prisma.statement.count({ where: { kind: "withdrawal_confirmation", paymentTransactionId: payment.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { type: { in: NEW_NOTICE_TYPES } } })).toBe(0);

    const second = await backfillInvestorDocuments();
    expect(second.investmentCertificates).toEqual({ created: 0, existed: 0, notReady: 0 });
    expect(second.withdrawalConfirmations).toEqual({ created: 0, existed: 0, notReady: 0 });
    expect(second.signingCertificates).toEqual({ created: 0, existed: 0, notReady: 0 });
    expect(await prisma.statement.count({ where: { kind: { in: ["investment_certificate", "withdrawal_confirmation", "signing_certificate"] } } })).toBe(3);
  });
});
