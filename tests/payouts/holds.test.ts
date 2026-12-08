import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createNotificationWorker } from "../../src/jobs/notificationWorker";
import { sendOutboundPayment } from "../../src/payments/outbound";
import { getAccountBalance } from "../../src/ledger/accounts";
import { fakeAirwallex } from "../helpers/fakeAirwallex";
import { sentEmails } from "../helpers/mailer";
import { createAdminWith } from "../factories/refunds";
import { Q1, createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { AFTER_Q1, activeInvestor, approvedBatch, buildAsOf, changeBankDetails, dueQuarterScenario, payoutAdmins, payoutApi, paymentOf, sendApproved, settlement } from "../factories/payouts";
import { approveRequest } from "../factories/refunds";

// Lines that are held are never sent. The reasons the system works out for itself clear themselves; a hold a person
// places is lifted by a person. A line whose bank details change after it was approved is held and re-approved.

let worker: ReturnType<typeof createNotificationWorker>;
beforeAll(() => {
  worker = createNotificationWorker();
});
afterAll(async () => {
  await worker.close();
});

const payable = (investorId: string) => getAccountBalance({ ownerType: "investor", ownerId: investorId, accountType: "profit_payable" }).then((b) => b.balance.toFixed(2));
const emailsTo = (to: string) => sentEmails.filter((e) => e.to === to);
// An investor is told of a hold in the app (never by email).
const heldNotices = (userId: string) => prisma.notification.count({ where: { userId, type: "investor.payout_held", channel: "in_app" } });
const heldLine = (investmentId: string) => prisma.payout.findFirstOrThrow({ where: { investmentId }, orderBy: { createdAt: "desc" } });

/** Two investors on one package with Q1 published; `bankB: null` leaves the second without a payout account. */
async function twoInvestors(options: { bankB?: Record<string, unknown> | null } = {}) {
  const people = await payoutAdmins();
  const { pkg } = await createReturnsPackage();
  const a = await activeInvestor(pkg.id, { fullName: "Amara Okafor" });
  const b = await activeInvestor(pkg.id, { fullName: "Bola Adeyemi", bank: options.bankB });
  await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "22");
  return { ...people, pkg, a, b };
}

describe("lines that cannot be sent are built held, with the reason, and never sent", () => {
  it("no bank account: held, the investor is told what to do, the payments team is told, and it cannot be raised alone", async () => {
    const s = await dueQuarterScenario({ bank: null });
    const built = await buildAsOf(AFTER_Q1);
    expect(built).toMatchObject({ linesCreated: 1, newlyHeld: 1 });
    const line = await heldLine(s.investor.investment.id);
    expect(line).toMatchObject({ status: "held", heldReason: "no_bank_account" });
    expect(line.heldNote).toBeNull();

    await vi.waitFor(async () => expect(await heldNotices(s.investor.user.id)).toBe(1));
    expect(emailsTo(s.investor.user.email)).toHaveLength(0);
    const bell = await request(app).get("/notifications").set(authHeaderFor(s.investor.user.id));
    expect(JSON.stringify(bell.body.items.map((i: { title: string; text: string }) => `${i.title} ${i.text}`))).not.toMatch(/\d+\.\d{2}|USD|\$/);
    // The payments team: the bell alone (October 26: not on the list of work emailed to admins).
    expect(await prisma.notification.count({ where: { userId: s.maker.user.id, type: "payments.payouts_held", channel: "in_app" } })).toBe(1);
    expect(await prisma.notification.count({ where: { type: "payments.payouts_held", channel: "email" } })).toBe(0);

    expect((await payoutApi.raise(s.maker, built.batchId!)).status).toBe(409);
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await payable(s.investor.investorProfile.id)).toBe("0.00"); // a held line posts nothing

    // running the build again neither re-notifies nor changes it
    await buildAsOf(AFTER_Q1);
    await new Promise((r) => setTimeout(r, 300));
    expect(await heldNotices(s.investor.user.id)).toBe(1);
  });

  it.each([
    ["not yet validated by the bank network", { validationStatus: "not_validated" as const }, "bank_not_validated"],
    ["refused by the bank network", { validationStatus: "refused" as const, validationMessage: "Beneficiary not recognised" }, "bank_details_refused"],
    ["missing a SWIFT code", { bankDetails: { bankName: "National Westminster Bank", country: "GB", iban: "GB29NWBK60161331926819" } }, "bank_details_incomplete"],
  ])("details %s block the line (%s)", async (_label, change, reason) => {
    const s = await dueQuarterScenario();
    await prisma.investingAccount.update({ where: { id: s.investor.account!.id }, data: change as never });
    await buildAsOf(AFTER_Q1);
    expect(await heldLine(s.investor.investment.id)).toMatchObject({ status: "held", heldReason: reason });
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
  });

  it("a held line is never sent while its batch-mate is", async () => {
    const s = await twoInvestors({ bankB: null });
    const { batchId, lines } = await approvedBatch(s);
    expect(lines).toHaveLength(2);
    expect(lines.filter((l) => l.status === "approved")).toHaveLength(1);
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(1);
    const heldOne = await heldLine(s.b.investment.id);
    expect(heldOne).toMatchObject({ status: "held", batchId, paymentTransactionId: null });
    expect(await payable(s.b.investorProfile.id)).toBe("0.00");
    expect(await payable(s.a.investorProfile.id)).not.toBe("0.00");
  });

  it("clears itself once the cause is put right: the next build moves it into the new draft, ready to be approved and paid", async () => {
    const s = await twoInvestors({ bankB: null });
    const first = await approvedBatch(s);
    await sendApproved();
    const heldBefore = await heldLine(s.b.investment.id);
    expect(heldBefore.batchId).toBe(first.batchId);

    const { createValidatedAccount } = await import("../factories/bank");
    const account = await createValidatedAccount(s.b.investorProfile.id, "Bola Adeyemi");
    await prisma.investment.update({ where: { id: s.b.investment.id }, data: { investingAccountId: account.id } });

    const rebuilt = await buildAsOf(AFTER_Q1);
    expect(rebuilt.linesUpdated).toBe(1);
    const moved = await heldLine(s.b.investment.id);
    expect(moved).toMatchObject({ status: "scheduled", heldReason: null });
    expect(moved.batchId).not.toBe(first.batchId);

    const raised = await payoutApi.raise(s.maker, rebuilt.batchId!);
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(2);
    await settlement(moved.id, "payout.transfer.paid");
    expect((await heldLine(s.b.investment.id)).status).toBe("paid");
    expect(await payable(s.b.investorProfile.id)).toBe("0.00");
  });

  it("an investor whose account is not active, or whose KYC is not approved, is held for compliance (derived; the investor is not told)", async () => {
    const s = await dueQuarterScenario();
    await prisma.user.update({ where: { id: s.investor.user.id }, data: { status: "suspended" } });
    await buildAsOf(AFTER_Q1);
    expect(await heldLine(s.investor.investment.id)).toMatchObject({ status: "held", heldReason: "compliance" });
    await new Promise((r) => setTimeout(r, 400));
    expect(emailsTo(s.investor.user.email)).toHaveLength(0);
    expect(await heldNotices(s.investor.user.id)).toBe(0);

    await prisma.user.update({ where: { id: s.investor.user.id }, data: { status: "active" } });
    await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { kycStatus: "under_review" } });
    await buildAsOf(AFTER_Q1); // still compliance: KYC not approved
    expect(await heldLine(s.investor.investment.id)).toMatchObject({ status: "held", heldReason: "compliance" });
    await prisma.investorProfile.update({ where: { id: s.investor.investorProfile.id }, data: { kycStatus: "approved" } });
    await buildAsOf(AFTER_Q1);
    expect((await heldLine(s.investor.investment.id)).status).toBe("scheduled");
  });

  it("a total larger than the sum of its credits' caps is held for checking when the batch is raised", async () => {
    const s = await twoInvestors();
    const built = await buildAsOf(AFTER_Q1);
    const target = await heldLine(s.b.investment.id);
    await prisma.$executeRaw`UPDATE payouts SET gross_amount = 999999999, net_amount = 999999999 WHERE id = ${target.id}::uuid`;
    expect((await payoutApi.raise(s.maker, built.batchId!)).status).toBe(201); // the other line is still payable
    expect(await heldLine(s.b.investment.id)).toMatchObject({ status: "held", heldReason: "amount_over_cap" });
    expect((await heldLine(s.a.investment.id)).status).toBe("pending_approval");
  });
});

describe("holding and releasing by hand", () => {
  it("holds a line while its batch waits: the approver's hold does not make the request stale, and the line is never sent", async () => {
    const s = await twoInvestors();
    const built = await buildAsOf(AFTER_Q1);
    const raised = await payoutApi.raise(s.maker, built.batchId!);
    const target = await heldLine(s.b.investment.id);
    const held = await payoutApi.hold(s.checker, target.id, "The investor told us the account is closed");
    expect(held.status).toBe(200);
    expect(held.body.payout).toMatchObject({ status: "held", heldReason: "admin_hold", heldNote: "The investor told us the account is closed", canRelease: true });
    expect(held.body.payout.heldBy.id).toBe(s.checker.user.id);

    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(await payable(s.b.investorProfile.id)).toBe("0.00");

    // it is released only after the batch is decided, and then waits, unattached, for the next one
    const released = await payoutApi.release(s.maker, target.id);
    expect(released.status).toBe(200);
    expect(released.body.payout).toMatchObject({ status: "scheduled", batch: null, heldReason: null });
    const next = await buildAsOf(AFTER_Q1);
    const again = await payoutApi.raise(s.maker, next.batchId!);
    expect((await approveRequest(s.checker, again.body.approvalRequest.id)).status).toBe(200);
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(2);
  });

  it("cannot be released into a batch that is waiting for its decision", async () => {
    const s = await twoInvestors();
    const built = await buildAsOf(AFTER_Q1);
    const target = await heldLine(s.b.investment.id);
    await payoutApi.hold(s.maker, target.id);
    await payoutApi.raise(s.maker, built.batchId!);
    const res = await payoutApi.release(s.maker, target.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/waiting for approval/);
  });

  it("holding an approved line cancels its queued transfer: nothing is sent, and what is owed stays owed", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const paymentId = (await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } })).paymentTransactionId!;
    const res = await payoutApi.hold(s.checker, lines[0].id);
    expect(res.status).toBe(200);
    expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe("cancelled");
    expect(await sendApproved()).toBe(0);
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await payable(s.investor.investorProfile.id)).not.toBe("0.00");
    expect((await payoutApi.hold(s.checker, lines[0].id)).status).toBe(409); // already held
  });

  it("a payout already sent cannot be held; a hold being placed while it is sent refuses rather than racing", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    await sendApproved();
    expect((await payoutApi.hold(s.checker, lines[0].id)).status).toBe(409);

    const s2 = await dueQuarterScenario();
    const second = await approvedBatch(s2);
    const paymentId = (await prisma.payout.findUniqueOrThrow({ where: { id: second.lines[0].id } })).paymentTransactionId!;
    await prisma.paymentTransaction.update({ where: { id: paymentId }, data: { sendClaimedAt: new Date() } }); // someone is sending it this moment
    expect((await payoutApi.hold(s2.checker, second.lines[0].id)).status).toBe(409);
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: second.lines[0].id } })).status).toBe("approved");
  });

  it("the roles: the payments roles and the compliance admin hold and release; an investor, an agent and a stranger cannot", async () => {
    const s = await twoInvestors();
    await buildAsOf(AFTER_Q1);
    const target = await heldLine(s.b.investment.id);
    for (const role of ["compliance_admin", "finance_admin", "admin", "super_admin"]) {
      const actor = await createAdminWith([role]);
      expect((await payoutApi.hold(actor, target.id)).status, role).toBe(200);
      expect((await payoutApi.release(actor, target.id)).status, role).toBe(200);
    }
    for (const role of ["investor", "agent"]) {
      const outsider = await createAdminWith([role]);
      expect((await payoutApi.hold(outsider, target.id)).status).toBe(403);
      expect((await payoutApi.release(outsider, target.id)).status).toBe(403);
      expect((await payoutApi.line(outsider, target.id)).status).toBe(403);
    }
    expect((await payoutApi.hold({ headers: {} } as never, target.id)).status).toBe(401);
  });

  it("needs a note, rejects extra fields, and every hold and release is audited with who and why", async () => {
    const s = await twoInvestors();
    await buildAsOf(AFTER_Q1);
    const target = await heldLine(s.b.investment.id);
    const bare = await (await import("supertest")).default((await import("../../src/app")).app).post(`/admin/payouts/${target.id}/hold`).set(s.maker.headers).send({});
    expect(bare.status).toBe(422);
    const extra = await (await import("supertest")).default((await import("../../src/app")).app).post(`/admin/payouts/${target.id}/hold`).set(s.maker.headers).send({ note: "Checking something", status: "paid" });
    expect(extra.status).toBe(422);
    await payoutApi.hold(s.maker, target.id, "Checking the investor's account");
    await payoutApi.release(s.checker, target.id, "Checked and fine");
    const trail = await prisma.auditLog.findMany({ where: { entityId: target.id, action: { in: ["payout_line_held_by_admin", "payout_line_released"] } }, orderBy: { createdAt: "asc" } });
    expect(trail.map((t) => [t.action, t.actor])).toEqual([
      ["payout_line_held_by_admin", s.maker.user.id],
      ["payout_line_released", s.checker.user.id],
    ]);
    expect(JSON.parse(trail[0].details!).note).toBe("Checking the investor's account");
  });

  it("a hold that clears itself cannot be released by hand", async () => {
    const s = await dueQuarterScenario({ bank: null });
    await buildAsOf(AFTER_Q1);
    const line = await heldLine(s.investor.investment.id);
    const res = await payoutApi.release(s.maker, line.id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/clears by itself/);
    expect(res.status).toBe(409);
    expect((await payoutApi.release(s.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });
});

describe("bank details that change after the approver saw them", () => {
  it("changed between raising and approving: that line is held, the rest of the batch goes ahead", async () => {
    const s = await twoInvestors();
    const built = await buildAsOf(AFTER_Q1);
    const raised = await payoutApi.raise(s.maker, built.batchId!);
    await changeBankDetails(s.b.investorProfile.id, { bankName: "National Westminster Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "NWBKGB2L" });
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(await heldLine(s.b.investment.id)).toMatchObject({ status: "held", heldReason: "bank_details_changed" });
    expect((await heldLine(s.a.investment.id)).status).toBe("approved");
    await sendApproved();
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(await payable(s.b.investorProfile.id)).toBe("0.00"); // held at approval: never made payable
  });

  it("changed after approval and before sending: nothing is sent to either account; the line is held and its payment cancelled", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    await changeBankDetails(s.investor.investorProfile.id, { bankName: "National Westminster Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "NWBKGB2L" });
    await sendApproved();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    const line = await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } });
    expect(line).toMatchObject({ status: "held", heldReason: "bank_details_changed" });
    expect((await paymentOf(line.id)).status).toBe("cancelled");
    expect(await payable(s.investor.investorProfile.id)).toBe(line.grossAmount.toFixed(2)); // still owed

    // the next batch's approver sees the NEW details, and the money goes there
    const next = await buildAsOf(AFTER_Q1);
    expect(next.linesUpdated).toBe(1);
    const view = await payoutApi.line(s.checker, line.id);
    expect(view.body.payout.destination).toMatchObject({ accountReference: "••••5432", changedSinceShown: false });
    const raised = await payoutApi.raise(s.maker, next.batchId!);
    await approveRequest(s.checker, raised.body.approvalRequest.id);
    expect(await sendApproved()).toBe(1);
    expect(fakeAirwallex.createCalls[0].beneficiary.iban).toBe("GB82WEST12345698765432");
    expect(await payable(s.investor.investorProfile.id)).toBe(line.grossAmount.toFixed(2)); // not made payable twice
    await settlement(line.id, "payout.transfer.paid");
    expect(await payable(s.investor.investorProfile.id)).toBe("0.00");
  });

  it("details that stop being valid after approval are held at sending, and the investor is told what to do", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    await prisma.investingAccount.update({ where: { id: s.investor.account!.id }, data: { validationStatus: "refused", validationMessage: "Beneficiary not recognised" } });
    await sendApproved();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({ status: "held", heldReason: "bank_details_refused" });
    await vi.waitFor(async () => expect(await heldNotices(s.investor.user.id)).toBe(1));
  });

  it("an investment that is no longer active is held at sending", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    await prisma.$executeRaw`UPDATE investments SET status = 'withdrawn' WHERE id = ${s.investor.investment.id}::uuid`;
    await sendApproved();
    expect(fakeAirwallex.createCalls).toHaveLength(0);
    expect(await prisma.payout.findUniqueOrThrow({ where: { id: lines[0].id } })).toMatchObject({ status: "held", heldReason: "investment_not_payable" });
  });

  it("a transfer that already exists at the bank is adopted whatever changed since, and one that does not exist is not created for changed details", async () => {
    const s = await dueQuarterScenario();
    const { lines } = await approvedBatch(s);
    const payment = await paymentOf(lines[0].id);
    fakeAirwallex.failNext("ambiguous_created");
    expect(await sendOutboundPayment(payment.id)).toBe("retry_later");
    await changeBankDetails(s.investor.investorProfile.id, { bankName: "National Westminster Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "NWBKGB2L" });
    expect(await sendOutboundPayment(payment.id)).toBe("submitted"); // it was made, to the details approved: adopted, not re-decided
    expect(fakeAirwallex.transfers).toHaveLength(1);
    expect(fakeAirwallex.transfers[0].input.beneficiary.iban).toBe("GB29NWBK60161331926819");

    const t = await dueQuarterScenario();
    const second = await approvedBatch(t);
    const p2 = await paymentOf(second.lines[0].id);
    fakeAirwallex.failNext("ambiguous"); // never created
    expect(await sendOutboundPayment(p2.id)).toBe("retry_later");
    expect(((await paymentOf(second.lines[0].id)).destination as { destinationHash: string }).destinationHash).toBeTruthy(); // decided once
    await changeBankDetails(t.investor.investorProfile.id, { bankName: "National Westminster Bank", country: "GB", iban: "GB82WEST12345698765432", swiftBic: "NWBKGB2L" });
    expect(await sendOutboundPayment(p2.id)).toBe("held");
    expect(fakeAirwallex.transfers).toHaveLength(1); // only the first
  });
});
