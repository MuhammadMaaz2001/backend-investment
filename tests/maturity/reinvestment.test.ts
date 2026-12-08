import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { getPackagePayoutOptions } from "../../src/packages/service";
import { checkReturnBalances } from "../../src/returns/reads";
import { getObjectBytes } from "../../src/lib/s3";
import { getStatementsQueue, investmentCertificateJobId } from "../../src/jobs/statements";
import { generateInvestmentCertificate } from "../../src/statements/investorDocuments";
import { extractPdfText } from "../helpers/pdfText";
import { expectLedgerConsistent } from "../helpers/ledger";
import { authHeaderFor } from "../helpers/auth";
import { bareAuthHeaderFor } from "../helpers/auth";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createApprovedInvestor } from "../factories/users";
import { createSignableTemplate } from "../factories/esign";
import { createReturnsPackage } from "../factories/returns";
import { approveRequest, createAdminWith, rejectRequest, type TestAdmin } from "../factories/refunds";
import { followLink, listSize } from "../factories/dashboard";
import { approvedWithdrawal, categoryBalance, investorBalance, maturedInvestment, payFinalPayout, sendQueued, settledInvestment, withdrawalApi, withdrawalSettlement } from "../factories/maturity";
import { createRealActivatedInvestment } from "../factories/portfolio";
import { createTestInvestment } from "../factories/investments";

// Reinvesting a matured investment's principal: terms confirmed by an admin, a new draft the investor starts and signs, and an activation
// approved by a second admin that moves the money inside the company.

const money = (v: string | Prisma.Decimal) => new Prisma.Decimal(v);
type Settled = Awaited<ReturnType<typeof settledInvestment>>;

/** The investor's own payload, list and portfolio row for the matured investment all say the same thing about what became of the money. */
async function expectOutcome(userId: string, investmentId: string, outcome: string | null, reinvestedInto: string | null) {
  const headers = authHeaderFor(userId);
  const one = (await request(app).get(`/investments/${investmentId}`).set(headers)).body.investment;
  const listed = (await request(app).get("/investments").set(headers)).body.investments.find((i: { id: string }) => i.id === investmentId);
  const row = (await request(app).get("/portfolio").set(headers)).body.investments.find((i: { id: string }) => i.id === investmentId);
  expect({ one: one.maturityOutcome, listed: listed.maturityOutcome, row: row.maturityOutcome }).toEqual({ one: outcome, listed: outcome, row: outcome });
  expect({ one: one.reinvestedIntoInvestmentId, row: row.reinvestedIntoInvestmentId }).toEqual({ one: reinvestedInto, row: reinvestedInto });
}

const planApi = (admin: TestAdmin, investmentId: string, body: Record<string, unknown>) => request(app).post(`/admin/maturity/investments/${investmentId}/plan`).set(admin.headers).send(body);
const commitApi = (userId: string, requestId: string, body: Record<string, unknown> = { disclaimerAccepted: true, professionalDeclarationAccepted: true }) =>
  request(app).post(`/maturity/requests/${requestId}/commit-reinvestment`).set(authHeaderFor(userId)).send(body);
const activateApi = (admin: TestAdmin, newInvestmentId: string) => request(app).post(`/admin/maturity/reinvestments/${newInvestmentId}/activate`).set(admin.headers).send({});
const requestsApi = (admin: TestAdmin, query: Record<string, string> = {}) => request(app).get("/admin/maturity/requests").query(query).set(admin.headers);
const frequencyOf = async (packageId: string) => (await getPackagePayoutOptions(packageId))[0];

async function targetPackage(options: { weights?: string[]; dynamic?: boolean; name?: string } = {}) {
  if (options.dynamic) {
    const category = await createCategory({ name: "MAF category" });
    return { pkg: (await createPublishedPackageWithAllocations({ categoryId: category.id, isDynamic: true, name: options.name ?? "Multi-Asset Fund" })).package, categories: [category] };
  }
  return createReturnsPackage({ weights: options.weights, name: options.name ?? "Target package" });
}

/** The investor signs the new agreement through the real e-sign flow. */
async function signNewAgreement(userId: string, investmentId: string) {
  const headers = authHeaderFor(userId, { roles: ["investor"] });
  expect((await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" })).status).toBe(200);
  const { fields } = await createSignableTemplate();
  const started = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(headers);
  expect(started.status).toBe(200);
  const signed = await request(app)
    .post(`/esign/envelopes/${started.body.envelope.id}/sign`)
    .set(headers)
    .send({
      witnessPresent: false,
      values: [
        { fieldId: fields.confirm.id, value: "true" },
        { fieldId: fields.choice.id, value: "email" },
        { fieldId: fields.investorSignature.id, signature: { method: "typed", text: "Amara Okafor" } },
      ],
    });
  expect(signed.status).toBe(200);
  return started.body.envelope.id as string;
}

/** Settled, terms confirmed, new draft started: ready to be signed. */
async function startedReinvestment(options: { amount?: string; weights?: string[]; dynamic?: boolean; tenure?: number; scenario?: "none" | "buffer" | "advance" } = {}) {
  const m = await settledInvestment({ scenario: options.scenario ?? "none", weights: ["0.6", "0.4"] });
  const admin = await createAdminWith(["admin"]);
  const target = await targetPackage({ weights: options.weights, dynamic: options.dynamic });
  const plan = await planApi(admin, m.investment.id, {
    packageId: target.pkg.id,
    payoutFrequency: await frequencyOf(target.pkg.id),
    ...(options.amount ? { amount: options.amount } : {}),
    ...(options.dynamic ? { chosenTenureYears: options.tenure ?? 2 } : {}),
  });
  if (plan.status !== 200) throw new Error(`plan failed: ${plan.status} ${JSON.stringify(plan.body)}`);
  const committed = await commitApi(m.user.id, plan.body.request.id);
  if (committed.status !== 201) throw new Error(`commit failed: ${committed.status} ${JSON.stringify(committed.body)}`);
  return { m, admin, target, requestId: plan.body.request.id as string, newInvestmentId: committed.body.investment.id as string };
}

async function books() {
  await expectLedgerConsistent();
  expect(await checkReturnBalances()).toMatchObject({ consistent: true });
  expect(await computeAum()).toMatchObject({ reconciled: true, difference: "0.00" });
}

describe("confirming the terms", () => {
  it("needs a settled investment; is for admin and super admin only", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const target = await targetPackage();
    const body = { packageId: target.pkg.id, payoutFrequency: await frequencyOf(target.pkg.id) };
    const admin = await createAdminWith(["admin"]);
    expect((await planApi(await createAdminWith(["finance_admin"]), m.investment.id, body)).status).toBe(403);
    expect((await planApi(await createAdminWith(["compliance_admin"]), m.investment.id, body)).status).toBe(403);
    expect((await request(app).post(`/admin/maturity/investments/${m.investment.id}/plan`).set(authHeaderFor(m.user.id)).send(body)).status).toBe(403);
    expect((await planApi(admin, "00000000-0000-4000-8000-000000000000", body)).status).toBe(404);

    const unsettled = await maturedInvestment({ scenario: "none" });
    const refused = await planApi(admin, unsettled.investment.id, body);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("This investment has to be settled first: the amount that can be reinvested is only known once it is.");
    expect(await prisma.maturityRequest.count()).toBe(0);
  });

  it("reinvests everything left, or a part (the rest is then the withdrawal), setting the amount aside and telling the investor (bell and email)", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const admin = await createAdminWith(["admin"]);
    const target = await targetPackage();
    const freq = await frequencyOf(target.pkg.id);
    await prisma.notification.deleteMany({});

    const all = await planApi(admin, m.investment.id, { packageId: target.pkg.id, payoutFrequency: freq, note: "Spoke to the investor on Tuesday" });
    expect(all.status).toBe(200);
    expect(all.body.request).toMatchObject({ status: "plan_confirmed", option: "reinvest", adminNote: "Spoke to the investor on Tuesday", plan: { amount: "100000.00", package: { id: target.pkg.id }, payoutFrequency: freq }, investment: { amountDue: "100000.00" } });
    expect(all.body.request.plan.confirmedBy.id).toBe(admin.user.id);
    expect((await withdrawalApi.raise(m.maker, m.investment.id)).status).toBe(409); // nothing left to withdraw
    const told = await prisma.notification.findMany({ where: { type: "investor.reinvestment_ready" }, orderBy: { channel: "asc" } });
    expect(told.map((r) => [r.userId, r.channel])).toEqual([[m.user.id, "email"], [m.user.id, "in_app"]]);
    expect(JSON.stringify(told[0].payload)).toBe(JSON.stringify({ investmentId: m.investment.id }));

    // Changing the terms before the investor starts replaces them: now a part.
    const part = await planApi(admin, m.investment.id, { packageId: target.pkg.id, payoutFrequency: freq, amount: "60000.00" });
    expect(part.status).toBe(200);
    expect(part.body.request.plan.amount).toBe("60000.00");
    expect(part.body.request.id).toBe(all.body.request.id);
    expect(await prisma.maturityRequest.count()).toBe(1);
    const withdrawal = await withdrawalApi.raise(m.maker, m.investment.id);
    expect(withdrawal.status).toBe(201);
    expect(withdrawal.body.withdrawal.amount).toBe("40000.00");
  });

  it("answers an investor's own request and shows them the agreed terms but never an admin's note", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const target = await targetPackage();
    const freq = await frequencyOf(target.pkg.id);
    const asked = await request(app).post(`/investments/${m.investment.id}/maturity/request`).set(authHeaderFor(m.user.id)).send({ option: "partial", reinvest: { packageId: target.pkg.id, amount: "70000.00", payoutFrequency: freq } });
    expect(asked.status).toBe(201);
    const admin = await createAdminWith(["admin"]);
    const note = "admin-only-note-about-this-investor-5521";
    const plan = await planApi(admin, m.investment.id, { packageId: target.pkg.id, payoutFrequency: freq, amount: "65000.00", note });
    expect(plan.body.request.id).toBe(asked.body.request.id);
    expect(plan.body.request.requested).toMatchObject({ amount: "70000.00" });

    const view = await request(app).get(`/investments/${m.investment.id}/maturity`).set(authHeaderFor(m.user.id));
    expect(view.body.maturity.request).toMatchObject({ status: "plan_confirmed", plan: { amount: "65000.00", package: { name: "Target package" } }, reinvestmentInvestmentId: null });
    expect(JSON.stringify(view.body)).not.toContain(note);
    expect(view.body.maturity.canRequest).toBe(false);
  });

  it("checks the terms like any investment: minimum, the whole not a part, the Multi-Asset Fund's tenure, the frequency, a published package", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const admin = await createAdminWith(["admin"]);
    const fixed = await targetPackage();
    const maf = await targetPackage({ dynamic: true });
    const freq = await frequencyOf(fixed.pkg.id);
    const cases: [string, Record<string, unknown>, number][] = [
      ["under the minimum", { packageId: fixed.pkg.id, payoutFrequency: freq, amount: "49999.99" }, 422],
      ["all of it as a partial", { packageId: fixed.pkg.id, payoutFrequency: freq, amount: "100000.00" }, 422],
      ["a tenure on a fixed package", { packageId: fixed.pkg.id, payoutFrequency: freq, chosenTenureYears: 2 }, 422],
      ["no tenure on the Multi-Asset Fund", { packageId: maf.pkg.id, payoutFrequency: await frequencyOf(maf.pkg.id) }, 422],
      ["a package that does not exist", { packageId: "00000000-0000-4000-8000-000000000000", payoutFrequency: freq }, 404],
      ["a stray field", { packageId: fixed.pkg.id, payoutFrequency: freq, surprise: 1 }, 422],
    ];
    for (const [label, body, status] of cases) expect({ label, status: (await planApi(admin, m.investment.id, body)).status }).toEqual({ label, status });
    await prisma.package.update({ where: { id: fixed.pkg.id }, data: { status: "draft" } });
    expect((await planApi(admin, m.investment.id, { packageId: fixed.pkg.id, payoutFrequency: freq })).status).toBe(404);
    expect(await prisma.maturityRequest.count()).toBe(0);
  });

  it("declining frees the amount set aside; a declined request is closed; the list shows what is open", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const admin = await createAdminWith(["admin"]);
    const target = await targetPackage();
    const plan = await planApi(admin, m.investment.id, { packageId: target.pkg.id, payoutFrequency: await frequencyOf(target.pkg.id) });
    const listed = await requestsApi(m.maker, { state: "awaiting_signature" });
    expect(listed.body.requests.map((r: { id: string }) => r.id)).toEqual([plan.body.request.id]);
    expect((await requestsApi(m.maker, { state: "awaiting_plan" })).body.total).toBe(0);

    const declined = await request(app).post(`/admin/maturity/requests/${plan.body.request.id}/decline`).set(admin.headers).send({ note: "The investor changed their mind" });
    expect(declined.status).toBe(200);
    expect(declined.body.request).toMatchObject({ status: "declined" });
    // The investor is told there is an answer (bell and email), never the note.
    const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { id: (await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).investorId } });
    const told = await prisma.notification.findMany({ where: { userId: investor.userId, type: "investor.maturity_request_declined" }, orderBy: { channel: "asc" } });
    expect(told.map((n) => [n.channel, n.payload])).toEqual([["email", { investmentId: m.investment.id }], ["in_app", { investmentId: m.investment.id }]]);
    expect((await request(app).post(`/admin/maturity/requests/${plan.body.request.id}/decline`).set(admin.headers).send({ note: "again" })).status).toBe(409);
    expect((await withdrawalApi.raise(m.maker, m.investment.id)).body.withdrawal.amount).toBe("100000.00");
    expect((await requestsApi(m.maker, { state: "open" })).body.total).toBe(0);
    expect((await requestsApi(m.maker, { state: "all" })).body.total).toBe(1);
    expect((await requestsApi(await createAdminWith(["compliance_admin"]))).status).toBe(403);
  });
});

describe("the investor starts the new investment", () => {
  it("creates a draft with the agreed amount, package, term and schedule, no agent and no bank instructions; repeating returns the same one", async () => {
    const s = await startedReinvestment({ amount: "60000.00" });
    const draft = await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } });
    expect(draft).toMatchObject({ status: "draft", packageId: s.target.pkg.id, reinvestedFromInvestmentId: s.m.investment.id, agentId: null, professionalDeclarationAccepted: true });
    expect(draft.principal.toFixed(2)).toBe("60000.00");
    expect(draft.disclaimerAcceptedText).not.toBeNull();
    expect(await prisma.maturityRequest.findUniqueOrThrow({ where: { id: s.requestId } })).toMatchObject({ status: "reinvestment_committed", reinvestmentInvestmentId: s.newInvestmentId });
    expect(await prisma.investmentEvent.findFirstOrThrow({ where: { investmentId: s.newInvestmentId, type: "created" } })).toMatchObject({ actorKind: "investor", actorId: s.m.user.id });

    const again = await commitApi(s.m.user.id, s.requestId);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ resumed: true, investment: { id: s.newInvestmentId } });
    expect(await prisma.investment.count({ where: { reinvestedFromInvestmentId: s.m.investment.id } })).toBe(1);

    const view = await request(app).get(`/investments/${s.m.investment.id}/maturity`).set(authHeaderFor(s.m.user.id));
    expect(view.body.maturity.request).toMatchObject({ status: "reinvestment_committed", reinvestmentInvestmentId: s.newInvestmentId });
  });

  it("is refused before the terms are agreed, without the declarations, for someone else's request, and when an unfinished investment in that package exists", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const asked = await request(app).post(`/investments/${m.investment.id}/maturity/request`).set(authHeaderFor(m.user.id)).send({ option: "withdraw" });
    expect((await commitApi(m.user.id, asked.body.request.id)).status).toBe(409);
    expect((await commitApi(m.user.id, "00000000-0000-4000-8000-000000000000")).status).toBe(404);

    const admin = await createAdminWith(["admin"]);
    const target = await targetPackage();
    const plan = await planApi(admin, m.investment.id, { packageId: target.pkg.id, payoutFrequency: await frequencyOf(target.pkg.id) });
    expect((await commitApi(m.user.id, plan.body.request.id, { disclaimerAccepted: false, professionalDeclarationAccepted: true })).status).toBe(400);
    expect((await commitApi(m.user.id, plan.body.request.id, { disclaimerAccepted: true, professionalDeclarationAccepted: false })).status).toBe(400);
    expect((await commitApi(m.user.id, plan.body.request.id, { disclaimerAccepted: true })).status).toBe(422);
    const other = await createApprovedInvestor();
    expect((await commitApi(other.user.id, plan.body.request.id)).status).toBe(404);

    // An unfinished investment of their own in the same package blocks it, with a plain message.
    const own = await request(app).post("/investments").set(authHeaderFor(m.user.id)).send({ packageId: target.pkg.id, principal: "50000.00", payoutFrequency: await frequencyOf(target.pkg.id), professionalDeclarationAccepted: true, disclaimerAccepted: true });
    expect(own.status).toBe(201);
    const blocked = await commitApi(m.user.id, plan.body.request.id);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe("You already have an unfinished investment in this package. Finish or remove it first, then start this reinvestment again.");
    expect(await prisma.maturityRequest.findUniqueOrThrow({ where: { id: plan.body.request.id } })).toMatchObject({ status: "plan_confirmed", reinvestmentInvestmentId: null });
  });

  it("the agreed terms cannot be edited, there is no bank to pay, and 'I have sent my payment' does not apply", async () => {
    const s = await startedReinvestment();
    const headers = authHeaderFor(s.m.user.id);
    const edit = await request(app).patch(`/investments/${s.newInvestmentId}`).set(headers).send({ principal: "90000.00" });
    expect(edit.status).toBe(409);
    expect(edit.body.error.message).toBe("The terms of a reinvestment were agreed with you in advance and cannot be changed here. If something is wrong, tell us and we will change them.");
    for (const call of [
      request(app).get(`/investments/${s.newInvestmentId}/funding-instructions`).set(headers),
      request(app).get(`/investments/${s.newInvestmentId}/payment-instructions`).set(headers),
      request(app).post(`/investments/${s.newInvestmentId}/payment-sent`).set(headers).send({}),
    ]) {
      const res = await call;
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe("This investment is funded from your matured investment, so there is no payment for you to make.");
    }
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).status).toBe("draft");
  });

  it("the payout frequency and tenure cannot be changed on the agreement itself either", async () => {
    const s = await startedReinvestment({ dynamic: true, tenure: 2 });
    const headers = authHeaderFor(s.m.user.id, { roles: ["investor"] });
    await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" });
    await createSignableTemplate();
    const started = await request(app).post(`/esign/investments/${s.newInvestmentId}/envelope`).set(headers);
    expect(started.status).toBe(200);
    const changed = await request(app).patch(`/esign/envelopes/${started.body.envelope.id}/terms`).set(headers).send({ chosenTenureYears: 3 });
    expect(changed.status).toBe(409);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).chosenTenureYears).toBe(2);
  });
});

describe("signing, and being ready to activate", () => {
  it("signing the new agreement tells the payments admins and puts it in the ready-to-fund list and the dashboard", async () => {
    const s = await startedReinvestment();
    const finance = await createAdminWith(["finance_admin"]);
    expect((await requestsApi(finance, { state: "ready_to_fund" })).body.total).toBe(0);
    await prisma.notification.deleteMany({});
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).status).toBe("docs_signed");

    const told = await prisma.notification.findMany({ where: { type: "maturity.reinvestment_ready_to_fund" } });
    // The bell alone (October 26): it is not on the list of work emailed to admins.
    expect(told.some((r) => r.userId === finance.user.id && r.channel === "in_app")).toBe(true);
    expect(told.some((r) => r.channel === "email")).toBe(false);
    expect(told.some((r) => r.userId === s.m.user.id)).toBe(false);
    expect(told.every((r) => JSON.stringify(r.payload) === JSON.stringify({ investmentId: s.newInvestmentId }))).toBe(true);

    const ready = await requestsApi(finance, { state: "ready_to_fund" });
    expect(ready.body.requests[0]).toMatchObject({ status: "reinvestment_committed", reinvestment: { investmentId: s.newInvestmentId, status: "docs_signed", readyToFund: true } });
    const board = (await request(app).get("/admin/dashboard").set(finance.headers)).body;
    const item = board.workQueue.find((i: { key: string }) => i.key === "reinvestments_ready_to_fund");
    expect(item.count).toBe(1);
    expect(listSize((await followLink(finance, item.link)).body)).toBe(1);
  });
});

describe("activating it", () => {
  it("moves the principal inside the company, locks it into the new investment and moves the pool to the new mix; nothing leaves", async () => {
    const s = await startedReinvestment({ weights: ["0.5", "0.5"] });
    await payFinalPayout(s.m); // an investment closes out only once its profit is paid too
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const investorId = s.m.investorProfile.id;
    const oldBefore = await Promise.all(s.m.categories.map((c) => categoryBalance(c.id)));
    const newBefore = await Promise.all(s.target.categories.map((c) => categoryBalance(c.id)));

    const activatedBefore = await prisma.notification.count({ where: { userId: s.m.user.id, type: "investment.activated", channel: "in_app" } });
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    expect(raised.status).toBe(201);
    expect(raised.body.status).toBe("docs_signed");
    expect((await activateApi(s.m.maker, s.newInvestmentId)).status).toBe(409); // already waiting
    expect((await approveRequest(s.m.maker, raised.body.approvalRequestId)).status).toBe(403);
    expect(await investorBalance(investorId, "locked_principal")).toBe("0.00");
    expect((await approveRequest(s.m.checker, raised.body.approvalRequestId)).status).toBe(200);

    // Once that has committed, the new investment's confirmation is queued; it says nothing of where its money came from.
    expect((await getStatementsQueue().getJob(investmentCertificateJobId(s.newInvestmentId)))?.name).toBe("investment_certificate");
    expect(await generateInvestmentCertificate(s.newInvestmentId)).toBe("created");
    const confirmation = await prisma.statement.findFirstOrThrow({ where: { investmentId: s.newInvestmentId, kind: "investment_certificate" } });
    const confirmationText = (await extractPdfText(await getObjectBytes(confirmation.fileKey))).join("\n");
    expect(confirmationText).toContain("USD 100,000.00");
    expect(confirmationText).not.toMatch(/reinvest|funded from/i);
    expect(confirmationText).not.toContain(s.m.investment.internalRef);

    expect(await investorBalance(investorId, "withdrawable")).toBe("0.00");
    expect(await investorBalance(investorId, "locked_principal")).toBe("100000.00");
    // The pool moved: the new package's categories gained it by their weights, the old ones gave it up by theirs. In total, nothing changed.
    const oldAfter = await Promise.all(s.m.categories.map((c) => categoryBalance(c.id)));
    const newAfter = await Promise.all(s.target.categories.map((c) => categoryBalance(c.id)));
    expect(newAfter.map((v, i) => money(v).minus(newBefore[i]).toFixed(2))).toEqual(["50000.00", "50000.00"]);
    const givenUp = oldBefore.map((v, i) => money(v).minus(oldAfter[i]));
    expect(givenUp.reduce((t, v) => t.plus(v), money("0")).toFixed(2)).toBe("100000.00");
    expect(givenUp[0].minus("60000").abs().lte("0.01")).toBe(true); // the old mix was 0.6 / 0.4

    const types = (await prisma.ledgerTransaction.findMany({ where: { sourceType: "investment", sourceId: s.newInvestmentId } })).map((t) => t.type);
    expect(types).toEqual(["reinvestment"]);
    const reinvested = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "reinvestment", sourceId: s.newInvestmentId } });
    expect([reinvested.maker, reinvested.checker]).toEqual([s.m.maker.user.id, s.m.checker.user.id]);
    expect(await prisma.ledgerTransaction.count({ where: { type: { in: ["deposit_received", "investment_activation"] }, sourceId: s.newInvestmentId } })).toBe(0);

    const active = await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } });
    expect(active.status).toBe("active");
    expect(active.amountReceived?.toFixed(2)).toBe("100000.00");
    expect(active.startDate).not.toBeNull();
    expect(active.maturityDate!.getUTCFullYear() - active.startDate!.getUTCFullYear()).toBe(3);
    expect(await prisma.investmentAllocation.count({ where: { investmentId: s.newInvestmentId } })).toBe(2);
    expect(await prisma.investmentEvent.findFirstOrThrow({ where: { investmentId: s.newInvestmentId, type: "activated" } })).toMatchObject({ actorId: s.m.checker.user.id, actorKind: "admin" });
    expect(await prisma.maturityRequest.findUniqueOrThrow({ where: { id: s.requestId } })).toMatchObject({ status: "completed" });
    // A request whose reinvestment is done can be neither cancelled nor asked for again, and the view says it is finished with nothing left to ask.
    const cancelAfter = await request(app).post(`/investments/${s.m.investment.id}/maturity/request/cancel`).set(authHeaderFor(s.m.user.id)).send({});
    expect(cancelAfter.status).toBe(409);
    expect((await prisma.maturityRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status).toBe("completed");
    const afterView = (await request(app).get(`/investments/${s.m.investment.id}/maturity`).set(authHeaderFor(s.m.user.id))).body.maturity;
    expect(afterView).toMatchObject({ canRequest: false, request: { status: "completed" } });
    // Reinvesting all of it closes the matured investment out; its outcome says so, and both the investment and its portfolio row point at the new one.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.m.investment.id } })).status).toBe("withdrawn");
    await expectOutcome(s.m.user.id, s.m.investment.id, "reinvested", s.newInvestmentId);
    expect(await prisma.notification.count({ where: { userId: s.m.user.id, type: "investment.activated", channel: "in_app" } })).toBe(activatedBefore + 1);
    await books();
  });

  it("a partial reinvestment leaves the rest to be withdrawn; the matured investment closes when both are done", async () => {
    const s = await startedReinvestment({ amount: "60000.00" });
    await payFinalPayout(s.m);
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    await approveRequest(s.m.checker, raised.body.approvalRequestId);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).principal.toFixed(2)).toBe("60000.00");
    expect(await investorBalance(s.m.investorProfile.id, "withdrawable")).toBe("40000.00");
    // The investor's capital: the reinvested part locked again and the rest to withdraw, each counted once; it sits in the new investment's mix,
    // which the new investment's spread shows as deployed by the reinvestment.
    const headers = authHeaderFor(s.m.user.id);
    expect((await request(app).get("/portfolio").set(headers)).body.totals).toMatchObject({ activeCapital: "60000.00", withdrawable: "40000.00", withdrawalOnItsWay: "0.00", currentValue: "100000.00" });
    const allocation = (await request(app).get("/dashboard/stats").set(headers)).body.allocationByCategory as { categoryId: string; amount: string }[];
    expect(allocation.map((c) => c.categoryId).sort()).toEqual(s.target.categories.map((c) => c.id).sort());
    expect(allocation.reduce((t, c) => t.plus(c.amount), money("0")).toFixed(2)).toBe("60000.00");
    expect((await request(app).get(`/investments/${s.newInvestmentId}/spread`).set(headers)).body.deployed).toBe("60000.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.m.investment.id } })).status).toBe("matured");
    // Only part of it has been dealt with so far: no outcome yet.
    await expectOutcome(s.m.user.id, s.m.investment.id, null, s.newInvestmentId);
    await books();

    const { withdrawal } = await approvedWithdrawal(s.m);
    expect(withdrawal.amount.toFixed(2)).toBe("40000.00");
    await sendQueued();
    await expectOutcome(s.m.user.id, s.m.investment.id, null, s.newInvestmentId); // on its way is not paid
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.m.investment.id } })).status).toBe("withdrawn");
    await expectOutcome(s.m.user.id, s.m.investment.id, "partial", s.newInvestmentId);
    expect(await investorBalance(s.m.investorProfile.id, "withdrawable")).toBe("0.00");
    await books();
  });

  it("a reinvestment of what is left after an advance was deducted uses the amount due", async () => {
    const s = await startedReinvestment({ scenario: "advance" });
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    expect((await approveRequest(s.m.checker, raised.body.approvalRequestId)).status).toBe(200);
    expect(await investorBalance(s.m.investorProfile.id, "withdrawable")).toBe("0.00");
    await books();
  });

  it("the Multi-Asset Fund takes the chosen tenure into its maturity date", async () => {
    const s = await startedReinvestment({ dynamic: true, tenure: 2 });
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    await approveRequest(s.m.checker, raised.body.approvalRequestId);
    const active = await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } });
    expect(active.status).toBe("active");
    expect(active.maturityDate!.getUTCFullYear() - active.startDate!.getUTCFullYear()).toBe(2);
    await books();
  });

  it("is refused until the agreement is signed, and when the settlement no longer stands", async () => {
    const s = await startedReinvestment();
    const early = await activateApi(s.m.maker, s.newInvestmentId);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe("The investor has not signed the new agreement yet, or it has already been activated.");
    expect((await activateApi(await createAdminWith(["compliance_admin"]), s.newInvestmentId)).status).toBe(403);
    expect((await activateApi(s.m.maker, s.m.investment.id)).status).toBe(404); // not a reinvestment
    expect((await activateApi(s.m.maker, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("a rejected activation changes nothing and can be raised again", async () => {
    const s = await startedReinvestment();
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const first = await activateApi(s.m.maker, s.newInvestmentId);
    expect((await rejectRequest(s.m.checker, first.body.approvalRequestId, "Check the paperwork first")).status).toBe(200);
    expect(await investorBalance(s.m.investorProfile.id, "withdrawable")).toBe("100000.00");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).status).toBe("docs_signed");
    const second = await activateApi(s.m.maker, s.newInvestmentId);
    expect(second.status).toBe(201);
    expect((await approveRequest(s.m.checker, second.body.approvalRequestId)).status).toBe(200);
    expect(await prisma.ledgerTransaction.count({ where: { type: "reinvestment" } })).toBe(1);
  });

  it("the super admin acts alone with a fresh code and not without one", async () => {
    const s = await startedReinvestment();
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const sup = await createAdminWith(["super_admin"]);
    const bare = { headers: bareAuthHeaderFor(sup.user.id, { roles: ["super_admin"] }) } as unknown as TestAdmin;
    const refused = await activateApi(bare, s.newInvestmentId);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("STEP_UP_REQUIRED");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).status).toBe("docs_signed");
    const done = await activateApi(sup, s.newInvestmentId);
    expect(done.status).toBe(201);
    expect(done.body.status).toBe("active");
    await books();
  });

  it("an activation is refused when the money was withdrawn meanwhile or the terms no longer match", async () => {
    const s = await startedReinvestment({ amount: "60000.00" });
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    await prisma.investment.update({ where: { id: s.newInvestmentId }, data: { principal: "61000.00" } });
    const refused = await approveRequest(s.m.checker, raised.body.approvalRequestId);
    expect(refused.status).toBe(409);
    expect(await investorBalance(s.m.investorProfile.id, "locked_principal")).toBe("0.00");
    expect(await prisma.ledgerTransaction.count({ where: { type: "reinvestment" } })).toBe(0);
  });
});

describe("the investor's total invested", () => {
  it("counts each activated investment's principal once (a running one, a withdrawn one, a reinvestment only for new money) and never profit", async () => {
    const s = await startedReinvestment({ amount: "60000.00" });
    const totals = async () => (await request(app).get("/portfolio").set(authHeaderFor(s.m.user.id))).body.totals;
    expect((await totals()).totalInvested).toBe("100000.00");

    await payFinalPayout(s.m);
    await signNewAgreement(s.m.user.id, s.newInvestmentId);
    const raised = await activateApi(s.m.maker, s.newInvestmentId);
    expect((await approveRequest(s.m.checker, raised.body.approvalRequestId)).status).toBe(200);
    // The reinvested 60,000 is the matured investment's principal, already counted there: it brought no new money.
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.newInvestmentId } })).status).toBe("active");
    expect((await totals()).totalInvested).toBe("100000.00");

    const { withdrawal } = await approvedWithdrawal(s.m);
    await sendQueued();
    await withdrawalSettlement(withdrawal.id, "payout.transfer.paid");
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: s.m.investment.id } })).status).toBe("withdrawn");
    expect((await totals()).totalInvested).toBe("100000.00");

    // A normal investment counts in full; one still waiting for its money does not.
    const normal = await createRealActivatedInvestment({ existing: { investor: s.m, pkg: s.m.pkg, categories: s.m.categories }, principal: "50000.00" });
    expect(normal.investment.status).toBe("active");
    await createTestInvestment({ investorId: s.m.investorProfile.id, packageId: s.m.pkg.id, principal: "70000.00", status: "pending_funding" });

    const after = await totals();
    expect(after.counts).toMatchObject({ active: 2, matured: 0, inProgress: 1, closed: 1 });
    expect(after.totalInvested).toBe("150000.00");
    // The final payout was paid, and none of it is in the total.
    expect(money(after.paidToDate).gt(0)).toBe(true);
  });
});
