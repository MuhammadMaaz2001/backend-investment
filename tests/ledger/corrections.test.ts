import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { LedgerAccountType, LedgerOwnerType } from "../../src/generated/prisma/client";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { computeAum } from "../../src/dashboard/aum";
import { expectLedgerConsistent } from "../helpers/ledger";
import { authHeaderFor } from "../helpers/auth";
import { createAgent } from "../factories/agents";
import { createApprovedInvestor } from "../factories/users";
import { madeReport, sheetRows, today, workbookOf } from "../factories/reports";
import {
  CORRECTIONS,
  approvalRequestFor,
  approveRequest,
  balanceOf,
  categoryBalance,
  categoryLeg,
  correctionBody,
  createAdminWith,
  deployedCategory,
  previewCorrection,
  raiseCorrection,
  scenario,
  shareBalance,
  shareLeg,
  uploadedDocument,
} from "../factories/ledgerCorrections";

// Manual ledger correction, phase 1: two legs between the company's share and category allocations, approved by a second administrator and posted as one
// balanced ledger transaction. It sends no money, touches no investor, and leaves the AUM reconciliation difference where it was.

const NIL = PLATFORM_LEDGER_OWNER_ID;
const corrections = () => prisma.ledgerCorrection.findMany({ orderBy: { createdAt: "asc" } });
const postedTransactions = () => prisma.ledgerTransaction.findMany({ where: { type: "ledger_correction" }, include: { postings: { include: { account: true } } } });

describe("who may use it", () => {
  it("is for finance admin, admin and super admin; a compliance admin, an agent, an investor and a stranger are refused on every route", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect(raised.status).toBe(201);
    const id = raised.body.correction.id as string;
    const { user } = await createApprovedInvestor();
    const agent = await createAgent();
    const outsiders = [
      { who: "compliance admin", headers: (await createAdminWith(["compliance_admin"])).headers },
      { who: "agent", headers: agent.headers },
      { who: "investor", headers: authHeaderFor(user.id) },
    ];
    const calls = (headers: object) => [
      request(app).post(`${CORRECTIONS}/document/presign`).set(headers as never).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 }),
      request(app).post(`${CORRECTIONS}/preview`).set(headers as never).send({ debit: shareLeg, credit: categoryLeg(s.from.id), amount: "1.00" }),
      request(app).post(CORRECTIONS).set(headers as never).send({}),
      request(app).get(CORRECTIONS).set(headers as never),
      request(app).get(`${CORRECTIONS}/${id}`).set(headers as never),
      request(app).get(`${CORRECTIONS}/${id}/document`).set(headers as never),
    ];
    for (const o of outsiders) for (const res of await Promise.all(calls(o.headers))) expect({ who: o.who, status: res.status }).toEqual({ who: o.who, status: 403 });
    for (const res of await Promise.all(calls({}))) expect(res.status).toBe(401);

    for (const role of ["admin", "super_admin", "finance_admin"]) {
      const admin = await createAdminWith([role]);
      expect((await request(app).get(CORRECTIONS).set(admin.headers)).status).toBe(200);
      expect((await request(app).get(`${CORRECTIONS}/${id}`).set(admin.headers)).status).toBe(200);
    }
  });

  it("a finance admin can raise but never decide; the maker can never decide their own, whatever their role", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const requestId = raised.body.approvalRequest.id as string;
    const own = await approveRequest(s.maker, requestId);
    expect(own.status).toBe(403);

    const adminMaker = await createAdminWith(["admin"]);
    const byAdmin = await raiseCorrection(adminMaker, await s.body({ document: await uploadedDocument(adminMaker) }));
    expect(byAdmin.status).toBe(201);
    const ownByAdmin = await approveRequest(adminMaker, byAdmin.body.approvalRequest.id);
    expect(ownByAdmin.status).toBe(403);
    expect(ownByAdmin.body.error.message).toMatch(/maker/);

    const anotherFinance = await createAdminWith(["finance_admin"]);
    expect((await approveRequest(anotherFinance, requestId)).status).toBe(403);
    expect(await postedTransactions()).toHaveLength(0);
    expect((await approveRequest(s.checker, requestId)).status).toBe(200);
    expect(await postedTransactions()).toHaveLength(1);
  });
});

describe("the accounts a correction may touch", () => {
  const allowed = (ownerType: string, accountType: string) => (ownerType === "platform" && accountType === "bricketx_share") || (ownerType === "category" && accountType === "category_allocation");
  const everyOther = () =>
    Object.values(LedgerOwnerType).flatMap((ownerType) =>
      Object.values(LedgerAccountType)
        .filter((accountType) => !allowed(ownerType, accountType))
        .map((accountType) => ({ ownerType, accountType })),
    );
  const legOf = ({ ownerType, accountType }: { ownerType: string; accountType: string }) => (ownerType === "platform" ? { ownerType, accountType } : { ownerType, ownerId: randomUUID(), accountType });

  it("refuses every other account as the debit or the credit, an investor's included: 422, nothing recorded", async () => {
    const s = await scenario();
    const refused = everyOther();
    expect(refused.length).toBeGreaterThan(80);
    // The accounts the brief names, spelled out, so a new account type added later is refused rather than quietly allowed.
    for (const name of ["pending_deposit", "suspense", "pending_withdrawal", "profit_payable", "principal", "locked_principal", "profit_accrued", "profit_buffer", "payout_advance", "bricketx_funding", "commission_payable", "bricketx_bank_fee_expense", "profit_paid", "package_capital", "manual_adjustment", "withdrawable"]) {
      expect(Object.values(LedgerAccountType)).toContain(name);
    }
    for (const leg of refused) {
      const asDebit = await previewCorrection(s.maker, { debit: legOf(leg), credit: categoryLeg(s.from.id), amount: "10.00" });
      expect({ leg, status: asDebit.status, code: asDebit.body.error?.code }).toEqual({ leg, status: 422, code: "LEDGER_CORRECTION_ACCOUNT_NOT_ALLOWED" });
    }
    for (const leg of refused.filter((_, i) => i % 7 === 0)) {
      const asCredit = await previewCorrection(s.maker, { debit: shareLeg, credit: legOf(leg), amount: "10.00" });
      expect({ leg, status: asCredit.status, code: asCredit.body.error?.code }).toEqual({ leg, status: 422, code: "LEDGER_CORRECTION_ACCOUNT_NOT_ALLOWED" });
    }
    // An investor's account by name, through the real raise: refused before anything is read or written.
    const investor = await createApprovedInvestor();
    const doc = await uploadedDocument(s.maker);
    const res = await raiseCorrection(s.maker, correctionBody({ debit: { ownerType: "investor", ownerId: investor.investorProfile.id, accountType: "withdrawable" }, credit: shareLeg, document: doc }));
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/investor/);
    expect(res.body.error.message).not.toMatch(/LEDGER_CORRECTION|_/);
    expect(await corrections()).toHaveLength(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await postedTransactions()).toHaveLength(0);
    // The file is still there to use on the next try.
    expect((await raiseCorrection(s.maker, correctionBody({ debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), document: doc }))).status).toBe(201);
  });

  it("the database refuses the same accounts on its own, however a row is written (a CHECK on each leg)", async () => {
    const admin = await createAdminWith(["admin"]);
    const category = await deployedCategory("100.00");
    const row = async (extra: Record<string, unknown>) =>
      prisma.ledgerCorrection.create({
        data: {
          amount: "10.00",
          debitOwnerType: "category",
          debitOwnerId: category.id,
          debitAccountType: "category_allocation",
          creditOwnerType: "platform",
          creditOwnerId: NIL,
          creditAccountType: "bricketx_share",
          reason: "A reason that is long enough",
          documentKey: `ledger-correction-documents/${admin.user.id}/${randomUUID()}-x.pdf`,
          documentName: "x.pdf",
          documentType: "application/pdf",
          documentSize: 10,
          requestedBy: admin.user.id,
          approvalRequestId: (await approvalRequestFor(admin.user.id)).id,
          createdAt: new Date(),
          ...extra,
        } as never,
      });
    // The good row writes; each other account kind, on either side, does not.
    const good = await row({ reference: "LC-A2B3C4D5" });
    // Each correction points to exactly one real approval request (a foreign key checked at commit, and a unique index).
    await expect(row({ reference: "LC-99999999", approvalRequestId: randomUUID() })).rejects.toThrow();
    await expect(row({ reference: "LC-99999998", approvalRequestId: good.approvalRequestId })).rejects.toThrow();
    await expect(prisma.approvalRequest.delete({ where: { id: good.approvalRequestId } })).rejects.toThrow();
    let n = 0;
    for (const leg of everyOther()) {
      n += 1;
      const ref = `LC-${String(n).padStart(8, "0")}`;
      await expect(row({ reference: ref, debitOwnerType: leg.ownerType, debitOwnerId: leg.ownerType === "platform" ? NIL : randomUUID(), debitAccountType: leg.accountType }), JSON.stringify(leg)).rejects.toThrow();
      await expect(row({ reference: ref, creditOwnerType: leg.ownerType, creditOwnerId: leg.ownerType === "platform" ? NIL : randomUUID(), creditAccountType: leg.accountType }), JSON.stringify(leg)).rejects.toThrow();
    }
    // the company's share belongs to the platform's one owner id; a category's allocation cannot be filed under the platform.
    await expect(row({ reference: "LC-11111111", creditOwnerId: randomUUID() })).rejects.toThrow();
    // The same account twice, a non-positive amount, a short reason, a missing-type document, a reference that is not LC-.
    await expect(row({ reference: "LC-22222222", creditOwnerType: "category", creditOwnerId: category.id, creditAccountType: "category_allocation" })).rejects.toThrow();
    await expect(row({ reference: "LC-33333333", amount: "0.00" })).rejects.toThrow();
    await expect(row({ reference: "LC-44444444", amount: "-5.00" })).rejects.toThrow();
    await expect(row({ reference: "LC-55555555", reason: "too short" })).rejects.toThrow();
    await expect(row({ reference: "LC-66666666", documentType: "text/html" })).rejects.toThrow();
    await expect(row({ reference: "LC-77777777", documentKey: "kyc/elsewhere/x.pdf" })).rejects.toThrow();
    await expect(row({ reference: "not-a-reference" })).rejects.toThrow();
    await expect(row({ reference: "LC-88888888", status: "posted" })).rejects.toThrow(); // posted needs its ledger transaction
  });

  it("the same account twice is refused", async () => {
    const s = await scenario();
    for (const leg of [shareLeg, categoryLeg(s.from.id)]) {
      const res = await previewCorrection(s.maker, { debit: leg, credit: leg, amount: "5.00" });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("LEDGER_CORRECTION_SAME_ACCOUNT");
    }
  });

  it("a category that does not exist is a 404, and a category leg without its id is refused by the request check", async () => {
    const s = await scenario();
    expect((await previewCorrection(s.maker, { debit: categoryLeg(randomUUID()), credit: shareLeg, amount: "5.00" })).status).toBe(404);
    expect((await previewCorrection(s.maker, { debit: { ownerType: "category", accountType: "category_allocation" }, credit: shareLeg, amount: "5.00" })).status).toBe(422);
    expect((await previewCorrection(s.maker, { debit: { ownerType: "nobody", accountType: "category_allocation" }, credit: shareLeg, amount: "5.00" })).status).toBe(422);
    expect((await previewCorrection(s.maker, { debit: { ...shareLeg, extra: true }, credit: categoryLeg(s.from.id), amount: "5.00" })).status).toBe(422);
  });
});

describe("the amount, the reason and the document", () => {
  it("refuses a bad amount: zero, negative, more than cents, text, empty, huge", async () => {
    const s = await scenario();
    for (const amount of ["0", "0.00", "-5.00", "1.234", "abc", "", " 5", "1e3", "99999999999999999999"]) {
      const res = await previewCorrection(s.maker, { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), amount });
      expect({ amount, status: res.status }).toEqual({ amount, status: 422 });
    }
    expect((await previewCorrection(s.maker, { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), amount: 5 })).status).toBe(422);
    expect((await previewCorrection(s.maker, { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id) })).status).toBe(422);
  });

  it("requires a reason of a few words and a document", async () => {
    const s = await scenario();
    const base = await s.body();
    const { reason: _reason, ...noReason } = base;
    expect((await raiseCorrection(s.maker, noReason)).status).toBe(422);
    for (const reason of ["", "   ", "short", "too short"]) expect((await raiseCorrection(s.maker, { ...base, reason })).status).toBe(422);
    const { document: _document, ...noDocument } = base;
    expect((await raiseCorrection(s.maker, noDocument)).status).toBe(422);
    expect((await raiseCorrection(s.maker, { ...base, relatesTo: "next week" })).status).toBe(422);
    expect((await raiseCorrection(s.maker, { ...base, relatesTo: "2999-01-01" })).status).toBe(422);
    expect((await raiseCorrection(s.maker, { ...base, extra: 1 })).status).toBe(422);
    expect(await corrections()).toHaveLength(0);
    expect((await raiseCorrection(s.maker, base)).status).toBe(201);
  });
});

describe("the dry run", () => {
  it("shows each leg in words with its balance now and after and an AUM effect of nothing, and writes nothing", async () => {
    const s = await scenario({ first: "1000.00", second: "400.00" });
    const before = { from: await categoryBalance(s.from.id), to: await categoryBalance(s.to.id), share: await shareBalance() };
    const res = await previewCorrection(s.maker, { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), amount: "250.00" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      amount: "250.00",
      currency: "USD",
      debit: { side: "debit", ownerName: "Agriculture", accountName: "Agriculture capital allocation", balanceNow: "400.00", balanceAfter: "650.00", words: "Increase the capital deployed in Agriculture by 250.00" },
      credit: { side: "credit", ownerName: "Real Estate", balanceNow: "1000.00", balanceAfter: "750.00", words: "Reduce the capital deployed in Real Estate by 250.00" },
      aum: { differenceNow: "0.00", differenceAfter: "0.00", effect: "0.00" },
    });
    const share = await previewCorrection(s.maker, { debit: shareLeg, credit: categoryLeg(s.to.id), amount: "100.00" });
    expect(share.body.debit).toMatchObject({ ownerName: "Company", accountName: "Company's share", balanceNow: "1400.00", balanceAfter: "1300.00", words: "Reduce the company's share by 100.00" });
    expect(share.body.credit).toMatchObject({ balanceNow: "400.00", balanceAfter: "300.00" });
    expect({ from: await categoryBalance(s.from.id), to: await categoryBalance(s.to.id), share: await shareBalance() }).toEqual(before);
    expect(await corrections()).toHaveLength(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: { startsWith: "ledger_correction" } } })).toBe(0);
  });

  it("makes the same checks as a raise: an overdraw is refused in both", async () => {
    const s = await scenario({ first: "100.00", second: "400.00" });
    const legs = { debit: categoryLeg(s.to.id), credit: categoryLeg(s.from.id), amount: "100.01" };
    const dry = await previewCorrection(s.maker, legs);
    const real = await raiseCorrection(s.maker, correctionBody({ ...legs, document: await uploadedDocument(s.maker) }));
    expect([dry.status, real.status]).toEqual([422, 422]);
    expect([dry.body.error.code, real.body.error.code]).toEqual(["LEDGER_CORRECTION_OVERDRAWS", "LEDGER_CORRECTION_OVERDRAWS"]);
  });
});

describe("refusing a correction that overdraws an account", () => {
  it("a category cannot be reduced below zero, nor the company's share; raising a leg that goes up is fine", async () => {
    const s = await scenario({ first: "100.00", second: "50.00" }); // share holds 150
    const over = await raiseCorrection(s.maker, await s.body({ amount: "100.01" }));
    expect(over.status).toBe(422);
    expect(over.body.error.message).toMatch(/Real Estate capital allocation holds 100\.00/);
    // Take the company's share below zero: DR share 150.01 / CR a category that has it... the category would go up, the share down.
    const share = await raiseCorrection(s.maker, correctionBody({ debit: shareLeg, credit: categoryLeg(s.to.id), amount: "150.01", document: await uploadedDocument(s.maker) }));
    expect(share.status).toBe(422);
    expect(share.body.error.code).toBe("LEDGER_CORRECTION_OVERDRAWS");
    // The exact balance is fine.
    expect((await raiseCorrection(s.maker, await s.body({ amount: "100.00" }))).status).toBe(201);
    expect(await postedTransactions()).toHaveLength(0);
  });

  it("is checked again at approval: two waiting corrections that each fit but not together - the second approval is refused and posts nothing", async () => {
    const s = await scenario({ first: "1000.00", second: "10.00" });
    const a = await raiseCorrection(s.maker, await s.body({ amount: "800.00" }));
    const b = await raiseCorrection(s.maker, await s.body({ amount: "800.00" }));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await approveRequest(s.checker, a.body.approvalRequest.id)).status).toBe(200);

    const second = await approveRequest(s.checker, b.body.approvalRequest.id);
    expect(second.status).toBe(409);
    expect(second.body.error.message).toMatch(/Real Estate capital allocation holds 200\.00/);
    expect(await postedTransactions()).toHaveLength(1);
    expect(await categoryBalance(s.from.id)).toBe("200");
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: b.body.approvalRequest.id } })).status).toBe("pending");
    expect((await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: b.body.correction.id } })).status).toBe("pending_approval");
    await expectLedgerConsistent();
    // The approver is told why in the review (the books have moved) and can reject it.
    const detail = await request(app).get(`${CORRECTIONS}/${b.body.correction.id}`).set(s.checker.headers);
    expect(detail.body.review.problem).toMatch(/holds 200\.00/);
  });
});

describe("posting", () => {
  it("posts exactly one balanced ledger transaction at approval: the legs, the key, the maker and the checker, dated the approval day", async () => {
    const s = await scenario({ first: "1000.00", second: "400.00" });
    const raised = await raiseCorrection(s.maker, await s.body({ amount: "250.00", relatesTo: "2026-01-15" }));
    expect(raised.status).toBe(201);
    const { correction, approvalRequest } = raised.body;
    expect(correction).toMatchObject({ status: "pending_approval", amount: "250.00", currency: "USD", relatesTo: "2026-01-15", ledgerTransactionId: null, postedAt: null });
    expect(correction.reference).toMatch(/^LC-[0-9A-Z]{8}$/);
    expect(approvalRequest).toMatchObject({ status: "pending", directBySuperAdmin: false });
    // Nothing is posted by raising.
    expect(await postedTransactions()).toHaveLength(0);
    expect(await categoryBalance(s.from.id)).toBe("1000");

    const approved = await approveRequest(s.checker, approvalRequest.id);
    expect(approved.status).toBe(200);

    const [tx] = await postedTransactions();
    expect(tx).toMatchObject({
      type: "ledger_correction",
      sourceType: "manual",
      sourceId: correction.id,
      idempotencyKey: `ledger_correction:${correction.id}`,
      reference: correction.reference,
      remarks: `Manual ledger correction ${correction.reference}`,
      maker: s.maker.user.id,
      checker: s.checker.user.id,
    });
    expect(tx.remarks).not.toContain("wrong category"); // the reason is never in the ledger's remarks
    // Dated the approval day, never backdated to the date it relates to.
    expect(tx.transactionDate.toISOString().slice(0, 10)).toBe(today());
    expect(tx.postings).toHaveLength(2);
    const debit = tx.postings.find((p) => p.direction === "debit")!;
    const credit = tx.postings.find((p) => p.direction === "credit")!;
    expect(debit).toMatchObject({ amount: expect.anything() });
    expect(debit.amount.toFixed(2)).toBe("250.00");
    expect(credit.amount.toFixed(2)).toBe("250.00");
    expect(debit.account).toMatchObject({ ownerType: "category", ownerId: s.to.id, accountType: "category_allocation" });
    expect(credit.account).toMatchObject({ ownerType: "category", ownerId: s.from.id, accountType: "category_allocation" });

    expect(await categoryBalance(s.from.id)).toBe("750");
    expect(await categoryBalance(s.to.id)).toBe("650");
    expect(await shareBalance()).toBe("1400"); // between two categories, the company's share is untouched
    const row = await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: correction.id } });
    expect(row).toMatchObject({ status: "posted", ledgerTransactionId: tx.id });
    expect(row.postedAt).not.toBeNull();
    expect(row.decidedAt).not.toBeNull();

    const aum = await computeAum();
    expect(aum.reconciled).toBe(true);
    expect(aum.difference).toBe("0.00");
    await expectLedgerConsistent();

    // The audit trail: raised (with the reason) and posted, ids and amounts only.
    const raisedEntry = await prisma.auditLog.findFirstOrThrow({ where: { action: "ledger_correction_raised", entityId: correction.id } });
    expect(raisedEntry.actor).toBe(s.maker.user.id);
    expect(JSON.parse(raisedEntry.details!)).toMatchObject({ reference: correction.reference, amount: "250.00", reason: "The allocation was booked to the wrong category", relatesTo: "2026-01-15" });
    const postedEntry = await prisma.auditLog.findFirstOrThrow({ where: { action: "ledger_correction_posted", entityId: correction.id } });
    expect(postedEntry.actor).toBe(s.checker.user.id);
    expect(JSON.parse(postedEntry.details!)).toMatchObject({ amount: "250.00", ledgerTransactionId: tx.id });
    const everything = JSON.stringify(await prisma.auditLog.findMany());
    expect(everything).not.toContain("Instruction.pdf");
    expect(everything).not.toContain("ledger-correction-documents");
  });

  it("the correction row and its audit entry exist before the approval request does", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const row = await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: raised.body.correction.id } });
    const request = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: raised.body.approvalRequest.id } });
    expect(row.approvalRequestId).toBe(request.id);
    expect(request).toMatchObject({ entityType: "ledger_adjustment", action: "post", entityId: row.id, maker: s.maker.user.id });
    expect(request.requestedAmount!.toFixed(2)).toBe("250.00");
    const raisedAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "ledger_correction_raised", entityId: row.id } });
    const requestedAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "approval_requested", entityId: row.id } });
    expect(raisedAudit.createdAt.getTime()).toBeLessThanOrEqual(requestedAudit.createdAt.getTime());
  });

  it("approving twice posts once", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const id = raised.body.approvalRequest.id;
    const other = await createAdminWith(["admin"]);
    const results = await Promise.all([approveRequest(s.checker, id), approveRequest(other, id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await approveRequest(s.checker, id)).status).toBe(409);
    expect(await postedTransactions()).toHaveLength(1);
    expect(await prisma.ledgerTransaction.count({ where: { idempotencyKey: `ledger_correction:${raised.body.correction.id}` } })).toBe(1);
    expect(await categoryBalance(s.from.id)).toBe("750");
    await expectLedgerConsistent();
  });

  it("a rejected correction posts nothing and reads as rejected; so does a withdrawn one, and neither can be approved afterwards", async () => {
    const s = await scenario();
    const rejected = await raiseCorrection(s.maker, await s.body());
    expect((await request(app).post(`/admin/approvals/${rejected.body.approvalRequest.id}/reject`).set(s.checker.headers).send({ remarks: "Not supported by the document" })).status).toBe(200);
    const withdrawn = await raiseCorrection(s.maker, await s.body());
    expect((await request(app).post(`/admin/approvals/${withdrawn.body.approvalRequest.id}/withdraw`).set(s.maker.headers).send({})).status).toBe(200);

    expect(await postedTransactions()).toHaveLength(0);
    expect(await categoryBalance(s.from.id)).toBe("1000");
    const list = await request(app).get(CORRECTIONS).query({ status: "rejected" }).set(s.maker.headers);
    expect(list.body.corrections.map((c: { id: string }) => c.id)).toEqual([rejected.body.correction.id]);
    const gone = await request(app).get(CORRECTIONS).query({ status: "withdrawn" }).set(s.maker.headers);
    expect(gone.body.corrections.map((c: { id: string }) => c.id)).toEqual([withdrawn.body.correction.id]);
    expect((await request(app).get(`${CORRECTIONS}/${rejected.body.correction.id}`).set(s.maker.headers)).body).toMatchObject({ correction: { status: "rejected" }, review: null });
    expect((await approveRequest(s.checker, rejected.body.approvalRequest.id)).status).toBe(409);
    expect((await approveRequest(s.checker, withdrawn.body.approvalRequest.id)).status).toBe(409);
    expect(await postedTransactions()).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: "ledger_correction_withdrawn", entityId: withdrawn.body.correction.id } })).toBe(1);
    // Only the maker can withdraw it.
    const third = await raiseCorrection(s.maker, await s.body());
    expect((await request(app).post(`/admin/approvals/${third.body.approvalRequest.id}/withdraw`).set(s.checker.headers).send({})).status).toBe(403);
  });

  it("keeps the AUM reconciled, and the difference where it was, after every allowed pair", async () => {
    const s = await scenario({ first: "1000.00", second: "400.00" });
    const aumBefore = await computeAum();
    expect(aumBefore.reconciled).toBe(true);
    const run = async (debit: object, credit: object, amount: string) => {
      const raised = await raiseCorrection(s.maker, correctionBody({ debit, credit, amount, document: await uploadedDocument(s.maker) }));
      expect(raised.status).toBe(201);
      expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
      const aum = await computeAum();
      expect({ reconciled: aum.reconciled, difference: aum.difference }).toEqual({ reconciled: true, difference: aumBefore.difference });
      await expectLedgerConsistent();
    };
    await run(categoryLeg(s.to.id), shareLeg, "100.00"); // DR category / CR share: both go up
    await run(shareLeg, categoryLeg(s.from.id), "50.00"); // DR share / CR category: both go down
    await run(categoryLeg(s.to.id), categoryLeg(s.from.id), "75.50"); // category to category
    await run(shareLeg, categoryLeg(s.to.id), "0.01"); // the smallest amount
    expect(await postedTransactions()).toHaveLength(4);
    expect(await categoryBalance(s.from.id)).toBe("874.5");
    expect(await categoryBalance(s.to.id)).toBe("575.49");
    expect(await shareBalance()).toBe("1449.99");
  });

  it("touches no investor, no payment and no bank record, and no investor response mentions it", async () => {
    const s = await scenario();
    const investor = await createApprovedInvestor();
    const accountsBefore = await prisma.ledgerAccount.count({ where: { ownerType: "investor" } });
    const paymentsBefore = await prisma.paymentTransaction.count();
    const raised = await raiseCorrection(s.maker, await s.body());
    await approveRequest(s.checker, raised.body.approvalRequest.id);
    const [tx] = await postedTransactions();
    expect(new Set(tx.postings.map((p) => p.account.ownerType))).toEqual(new Set(["category"]));
    expect(await prisma.ledgerAccount.count({ where: { ownerType: "investor" } })).toBe(accountsBefore);
    expect(await prisma.paymentTransaction.count()).toBe(paymentsBefore);
    for (const path of ["/portfolio/transactions", "/notifications"]) {
      const res = await request(app).get(path).set(authHeaderFor(investor.user.id));
      expect(JSON.stringify(res.body)).not.toMatch(/LC-[0-9A-Z]{8}|ledger_correction|correction/i);
    }
  });

  it("undoing one is a new opposite correction with its own approval; the first is never edited", async () => {
    const s = await scenario();
    const first = await raiseCorrection(s.maker, await s.body({ amount: "300.00" }));
    await approveRequest(s.checker, first.body.approvalRequest.id);
    const undo = await raiseCorrection(s.maker, correctionBody({ debit: categoryLeg(s.from.id), credit: categoryLeg(s.to.id), amount: "300.00", document: await uploadedDocument(s.maker) }));
    expect(undo.status).toBe(201);
    expect(await categoryBalance(s.from.id)).toBe("700"); // waiting, not yet undone
    await approveRequest(s.checker, undo.body.approvalRequest.id);
    expect(await categoryBalance(s.from.id)).toBe("1000");
    expect(await postedTransactions()).toHaveLength(2);
    expect((await prisma.ledgerCorrection.findUniqueOrThrow({ where: { id: first.body.correction.id } })).status).toBe("posted");
  });
});

describe("what the approver is shown", () => {
  it("the approval's description carries the reference, amount, each leg in words with owner and balances, the AUM effect, the reason, the document and the maker", async () => {
    const s = await scenario({ first: "1000.00", second: "400.00" });
    const raised = await raiseCorrection(s.maker, await s.body({ amount: "250.00", relatesTo: "2026-02-01" }));
    const detail = await request(app).get(`/admin/approvals/${raised.body.approvalRequest.id}`).set(s.checker.headers);
    expect(detail.status).toBe(200);
    expect(detail.body.approvalRequest.viewerNeedsStepUp).toBeDefined();
    expect(detail.body.description).toMatchObject({
      reference: raised.body.correction.reference,
      correctionStatus: "pending_approval",
      amount: "250.00",
      currency: "USD",
      debit: { ownerName: "Agriculture", words: "Increase the capital deployed in Agriculture by 250.00", balanceNow: "400.00", balanceAfter: "650.00" },
      credit: { ownerName: "Real Estate", words: "Reduce the capital deployed in Real Estate by 250.00", balanceNow: "1000.00", balanceAfter: "750.00" },
      aumEffect: "0.00",
      reason: "The allocation was booked to the wrong category",
      relatesTo: "2026-02-01",
      document: { fileName: "Instruction.pdf", contentType: "application/pdf", sizeBytes: expect.any(Number), openPath: `/admin/ledger/corrections/${raised.body.correction.id}/document` },
      madeBy: { id: s.maker.user.id },
      raisedAt: expect.any(String),
      problem: null,
    });
    expect(JSON.stringify(detail.body)).not.toContain("ledger-correction-documents");
    expect(detail.body.approvalRequest.subject).toMatchObject({ internalRef: raised.body.correction.reference, amount: "250.00", currency: "USD", investorId: null });
  });

  it("the list and one correction read well, with the people named and the document described but never located", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const approvedLater = await raiseCorrection(s.maker, await s.body({ amount: "10.00" }));
    await approveRequest(s.checker, approvedLater.body.approvalRequest.id);

    const all = await request(app).get(CORRECTIONS).set(s.checker.headers);
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ page: 1, pageSize: 20, total: 2 });
    expect(all.body.corrections.map((c: { id: string }) => c.id)).toEqual([approvedLater.body.correction.id, raised.body.correction.id]);
    const pending = await request(app).get(CORRECTIONS).query({ status: "pending_approval" }).set(s.checker.headers);
    expect(pending.body.corrections.map((c: { id: string }) => c.id)).toEqual([raised.body.correction.id]);
    expect((await request(app).get(CORRECTIONS).query({ status: "bogus" }).set(s.checker.headers)).status).toBe(422);
    expect((await request(app).get(CORRECTIONS).query({ pageSize: 1, page: 2 }).set(s.checker.headers)).body.corrections).toHaveLength(1);

    const one = await request(app).get(`${CORRECTIONS}/${raised.body.correction.id}`).set(s.checker.headers);
    expect(one.body.correction).toMatchObject({
      reference: raised.body.correction.reference,
      status: "pending_approval",
      requestedBy: { id: s.maker.user.id, email: s.maker.user.email },
      debit: { ownerName: "Agriculture", accountName: "Agriculture capital allocation" },
      document: { fileName: "Instruction.pdf", contentType: "application/pdf" },
    });
    expect(one.body.review).toMatchObject({ aum: { effect: "0.00" }, problem: null });
    expect(JSON.stringify([all.body, one.body])).not.toContain("ledger-correction-documents");
    expect((await request(app).get(`${CORRECTIONS}/${randomUUID()}`).set(s.checker.headers)).status).toBe(404);
    expect((await request(app).get(`${CORRECTIONS}/not-a-uuid`).set(s.checker.headers)).status).toBe(422);
  });
});

describe("the super admin", () => {
  it("raising directly needs the authenticator code: without one nothing is written; with one it posts at once and alerts the security list", async () => {
    const { env } = await import("../../src/config/env");
    const { sentEmails } = await import("../helpers/mailer");
    const { bareAuthHeaderFor } = await import("../helpers/auth");
    const { freshTotp } = await import("../helpers/mfa");
    const sup = await createAdminWith(["super_admin"]);
    const bare = { headers: bareAuthHeaderFor(sup.user.id, { roles: ["super_admin"] }) };
    const s = await scenario();
    const body = await s.body({ document: await uploadedDocument(sup) });

    const without = await raiseCorrection(bare, body);
    expect(without.status).toBe(403);
    expect(without.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await corrections()).toHaveLength(0);
    expect(await prisma.approvalRequest.count()).toBe(0);
    expect(await postedTransactions()).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: "ledger_correction_raised" } })).toBe(0);
    expect(sentEmails.filter((m) => m.subject.includes("Security alert"))).toHaveLength(0);

    const wrong = await raiseCorrection({ headers: { ...bare.headers, "X-Step-Up-Code": "000000" } }, body);
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("STEP_UP_INVALID");

    const ok = await raiseCorrection({ headers: { ...bare.headers, "X-Step-Up-Code": await freshTotp(sup.user.id) } }, body);
    expect(ok.status).toBe(201);
    expect(ok.body.approvalRequest).toMatchObject({ status: "approved", directBySuperAdmin: true });
    expect(ok.body.correction).toMatchObject({ status: "posted", amount: "250.00" });
    const [tx] = await postedTransactions();
    expect(tx).toMatchObject({ maker: sup.user.id, checker: sup.user.id, remarks: `Manual ledger correction ${ok.body.correction.reference}` });
    expect(await categoryBalance(s.from.id)).toBe("750");

    const alerts = sentEmails.filter((m) => m.subject.includes("Security alert"));
    expect(alerts).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
    expect(alerts[0].body).toContain("Amount: 250.00");
    expect(alerts[0].body).toContain(`Reference: ${ok.body.correction.reference}`);
    expect(alerts[0].body).toContain(sup.user.email);
  });

  it("approving someone else's waiting correction alone also needs the code and also alerts", async () => {
    const { sentEmails } = await import("../helpers/mailer");
    const { bareAuthHeaderFor } = await import("../helpers/auth");
    const { freshTotp } = await import("../helpers/mfa");
    const sup = await createAdminWith(["super_admin"]);
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const id = raised.body.approvalRequest.id;
    const bare = bareAuthHeaderFor(sup.user.id, { roles: ["super_admin"] });
    const detail = await request(app).get(`/admin/approvals/${id}`).set(bare);
    expect(detail.body.approvalRequest.viewerNeedsStepUp).toBe(true);
    const refused = await request(app).post(`/admin/approvals/${id}/approve`).set(bare).send({});
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect(await postedTransactions()).toHaveLength(0);
    const done = await request(app).post(`/admin/approvals/${id}/approve`).set({ ...bare, "X-Step-Up-Code": await freshTotp(sup.user.id) }).send({});
    expect(done.status).toBe(200);
    const [tx] = await postedTransactions();
    expect(tx).toMatchObject({ maker: s.maker.user.id, checker: sup.user.id });
    const { env } = await import("../../src/config/env");
    expect(sentEmails.filter((m) => m.subject.includes("Security alert"))).toHaveLength(env.SECURITY_ALERT_EMAILS.length);
  });

  it("an ordinary admin pair needs no code and sends no alert", async () => {
    const { sentEmails } = await import("../helpers/mailer");
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    expect(sentEmails.filter((m) => m.subject.includes("Security alert"))).toHaveLength(0);
  });
});

describe("the ledger export and the ledger read", () => {
  it("labels the type 'Manual ledger correction', with its maker and checker, its reference as the source and no reason", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    await approveRequest(s.checker, raised.body.approvalRequest.id);
    const { id } = await madeReport({ kind: "ledger_export", from: today(), to: today() });
    const wb = await workbookOf(id);
    const byType = sheetRows(wb, "By type");
    expect(byType.find((r) => r["Transaction type"] === "Manual ledger correction")).toMatchObject({ Transactions: 1 });
    expect(JSON.stringify(byType)).not.toContain("Ledger correction");
    const rows = sheetRows(wb, "Postings").filter((r) => r.Type === "Manual ledger correction");
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.Remarks).toBe(`Manual ledger correction ${raised.body.correction.reference}`);
      expect(r.Source).toBe(`Manual correction ${raised.body.correction.reference}`);
      expect(r["Made by"]).not.toBe("");
      expect(r["Checked by"]).not.toBe("");
    }
    expect(JSON.stringify(rows)).not.toContain("wrong category");

    // The ledger read by source shows it too.
    const read = await request(app).get("/admin/ledger/transactions").query({ sourceType: "manual", sourceId: raised.body.correction.id }).set(s.checker.headers);
    expect(read.status).toBe(200);
    expect(read.body.transactions[0]).toMatchObject({ type: "ledger_correction", reference: raised.body.correction.reference, maker: { id: s.maker.user.id }, checker: { id: s.checker.user.id } });
  });
});

describe("what the database holds to", () => {
  it("freezes what was asked, refuses any change to a decided correction and refuses a delete", async () => {
    const s = await scenario();
    const raised = await raiseCorrection(s.maker, await s.body());
    const id = raised.body.correction.id as string;
    const change = (data: Record<string, unknown>) => prisma.ledgerCorrection.update({ where: { id }, data: data as never });
    await expect(change({ amount: "1.00" })).rejects.toThrow(/cannot be changed once it is recorded/);
    await expect(change({ reason: "Something else entirely" })).rejects.toThrow(/cannot be changed once it is recorded/);
    await expect(change({ debitOwnerId: randomUUID() })).rejects.toThrow();
    await expect(change({ documentName: "other.pdf" })).rejects.toThrow(/cannot be changed once it is recorded/);
    await expect(change({ documentKey: `ledger-correction-documents/${s.maker.user.id}/${randomUUID()}.pdf` })).rejects.toThrow();
    await expect(change({ documentSize: 1 })).rejects.toThrow();
    await expect(change({ requestedBy: s.checker.user.id })).rejects.toThrow();
    await expect(change({ status: "posted" })).rejects.toThrow(); // posted needs its ledger transaction
    await expect(prisma.ledgerCorrection.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);

    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    await expect(change({ reason: "Rewriting history for a posted one" })).rejects.toThrow(/decided ledger correction cannot be changed/);
    await expect(change({ status: "pending_approval", ledgerTransactionId: null, postedAt: null })).rejects.toThrow();
    await expect(prisma.ledgerCorrection.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    expect(await prisma.ledgerCorrection.count()).toBe(1);
  });

  it("the share account's balance stays the sum of its postings after a correction, and reads zero where nothing was ever posted", async () => {
    const s = await scenario();
    expect(await balanceOf("category", randomUUID(), "category_allocation")).toBe("0");
    const raised = await raiseCorrection(s.maker, correctionBody({ debit: shareLeg, credit: categoryLeg(s.from.id), amount: "10.00", document: await uploadedDocument(s.maker) }));
    expect((await approveRequest(s.checker, raised.body.approvalRequest.id)).status).toBe(200);
    await expectLedgerConsistent();
  });
});
