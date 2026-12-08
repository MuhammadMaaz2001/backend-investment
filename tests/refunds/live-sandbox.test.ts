import { describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { env } from "../../src/config/env";
import { getAccountBalance } from "../../src/ledger/accounts";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { sendOutboundPayment, requestIdFor } from "../../src/payments/outbound";
import { expectLedgerConsistent } from "../helpers/ledger";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { createAdminWith, createFundedInvestment, investmentRefundBody, raiseAndApprove, sendApprovedRefunds } from "../factories/refunds";

// Uses the REAL Airwallex client against the Airwallex SANDBOX (tests/setup.ts replaces it with a
// fake everywhere else). Off by default: it sends a sandbox transfer, so it runs only when asked:
//
//     AIRWALLEX_LIVE_TEST=1 npx vitest run tests/refunds/live-sandbox.test.ts
//
// The database is still the isolated test one (tests/helpers/guard.ts), and it refuses to run
// unless AIRWALLEX_BASE_URL is a sandbox host. Credentials come from .env, as everywhere else.
vi.mock("../../src/lib/airwallex", async () => await vi.importActual("../../src/lib/airwallex"));

const LIVE = process.env.AIRWALLEX_LIVE_TEST === "1";
const SANDBOX_HOSTS = ["api.sandbox.airwallex.com", "api-demo.airwallex.com"];

describe.skipIf(!LIVE)("refunds against the real Airwallex sandbox", () => {
  it("is pointed at a sandbox, never a live account", () => {
    expect(SANDBOX_HOSTS).toContain(new URL(env.AIRWALLEX_BASE_URL!).hostname);
    expect(env.AIRWALLEX_CLIENT_ID).toBeTruthy();
  });

  it("sends a refund for real, reads the fee from the answer, posts the ledger, and never sends a second time", async () => {
    const { investment, investorProfile } = await createFundedInvestment({ principal: "1000.00", amount: 1000 });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));

    expect(await sendApprovedRefunds()).toBe(1);

    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId }, include: { paymentTransaction: true } });
    const payment = refund.paymentTransaction!;
    console.log(`[live] refund ${refund.status}; transfer ${payment.airwallexRef}; status ${payment.status}; fee ${payment.fees?.toFixed(2)}; request_id ${payment.requestId}`);
    expect(refund.status).toBe("sent");
    expect(payment.status).toBe("submitted");
    expect(payment.airwallexRef).toBeTruthy();
    expect(payment.fees!.gt(0)).toBe(true); // the fee is read from Airwallex's own answer

    // Ledger: the investor's deposit cleared by the FULL amount; the fee is the company's expense.
    expect((await getAccountBalance({ ownerType: "investor", ownerId: investorProfile.id, accountType: "principal" })).balance.toFixed(2)).toBe("0.00");
    const fee = await getAccountBalance({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_bank_fee_expense" });
    expect(fee.balance.toFixed(2)).toBe(payment.fees!.toFixed(2));
    await expectLedgerConsistent();

    // Sending again: refused locally, nothing new at Airwallex.
    expect(await sendOutboundPayment(payment.id)).toBe("not_claimed");

    // The lost-answer case, for real: put the payment back to "not yet accepted" (as if the answer
    // to the create had never arrived) and send again. The real lookup by request_id must find the
    // transfer that exists, and the real Airwallex must not be asked to make another.
    await prisma.$transaction([
      prisma.paymentTransaction.update({ where: { id: payment.id }, data: { status: "pending", airwallexRef: null, submittedAt: null, fees: null, sendClaimedAt: null } }),
      prisma.refund.update({ where: { id: refundId }, data: { status: "queued" } }),
    ]);
    // The ledger entries for attempt 1 already exist; the same idempotency keys make re-recording harmless.
    const before = await prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId } });
    expect(await sendOutboundPayment(payment.id)).toBe("submitted");
    const after = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } });
    console.log(`[live] re-send adopted transfer ${after.airwallexRef} (original ${payment.airwallexRef})`);
    expect(after.airwallexRef).toBe(payment.airwallexRef);
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId } })).toBe(before);
    expect(payment.requestId).toBe(requestIdFor(payment.id, 1));
    expect(fakeAirwallex.createCalls).toHaveLength(0); // the fake was never involved
  });

  it("a destination Airwallex refuses shows up as a failed refund with the reason, not a silent hang", async () => {
    // A UK bank account needs an IBAN; give it a plain account number only.
    const { investment } = await createFundedInvestment({ principal: "1000.00", amount: 1000, bank: { bankName: "National Westminster Bank", country: "GB", accountNumber: "12345678", swiftBic: "NWBKGB2L" } });
    const maker = await createAdminWith(["finance_admin"]);
    const checker = await createAdminWith(["admin"]);
    const { refundId } = await raiseAndApprove(maker, checker, investmentRefundBody(investment.id));

    await sendApprovedRefunds();

    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: refundId }, include: { paymentTransaction: true } });
    console.log(`[live] refused destination -> ${refund.status}: ${refund.paymentTransaction?.failureReason}`);
    expect(refund.status).toBe("failed");
    expect(refund.paymentTransaction!.failureReason).toMatch(/IBAN/);
    expect(await prisma.ledgerTransaction.count({ where: { sourceType: "refund", sourceId: refundId } })).toBe(0);
  });
});
