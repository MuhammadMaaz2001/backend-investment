import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { Prisma } from "../../src/generated/prisma/client";
import type { LedgerAccountType } from "../../src/generated/prisma/client";
import { computeAum } from "../../src/dashboard/aum";
import { recomputeAccountBalanceFromPostings, isCreditNormal } from "../../src/ledger/accounts";
import { ACCOUNT_CHART, ACCOUNT_CLASSES, accountTypesOf } from "../../src/ledger/generalLedger/chart";
import { authHeaderFor } from "../helpers/auth";
import { expectLedgerConsistent } from "../helpers/ledger";
import { INVESTOR_BANK, createAdminWith, createUnmatchedDeposit, approveRequest, type TestAdmin } from "../factories/refunds";
import { approvedBatch, dueQuarterScenario, sendApproved, settlement } from "../factories/payouts";
import { agentInvestorScenario, createAgent, seedTiers } from "../factories/agents";
import { raiseCorrection, scenario } from "../factories/ledgerCorrections";
import { createApprovedInvestor } from "../factories/users";

// The general ledger (/admin/ledger/accounts, /journal, /accounts/{accountId}/postings, /trial-balance): read-only views over the double-entry
// ledger for finance_admin | admin | super_admin.

const BASE = "/admin/ledger";
const PAYER_IBAN = "GB82WEST12345698765432";
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const get = (admin: TestAdmin, path: string, query: Record<string, string | number> = {}) => request(app).get(`${BASE}${path}`).query(query).set(admin.headers);

/** Money moved several ways: an activation, profit and a paid payout, a deposit held in suspense, an agent's commission, a manual correction. */
async function books() {
  const payout = await dueQuarterScenario({ principal: "100000.00" });
  const batch = await approvedBatch(payout);
  await sendApproved();
  await settlement(batch.lines[0].id, "payout.transfer.paid");

  await createUnmatchedDeposit({ payerName: "Jane Q Sender", amount: 4321.0 });

  await seedTiers();
  const agent = await createAgent({ name: "Ngozi Eze" });
  const chika = await agentInvestorScenario(agent, { fullName: "Chika Obi" });
  const investment = await chika.activate("300000.00");

  const c = await scenario();
  const raised = await raiseCorrection(c.maker, await c.body());
  expect(raised.status, JSON.stringify(raised.body)).toBe(201);
  const approved = await approveRequest(c.checker, raised.body.approvalRequest.id);
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);

  const rfid = (await prisma.investorProfile.findUniqueOrThrow({ where: { id: chika.investor.investorProfile.id } })).investorRfid!;
  return { payout, batch, agent, chika, investment, rfid, correction: { id: raised.body.correction.id as string, maker: c.maker, checker: c.checker } };
}

/** Moves every transaction of one investment back `days` days (the ledger refuses edits, as the reset does). */
async function backdateInvestment(investmentId: string, days: number) {
  const then = new Date(Date.now() - days * 86_400_000);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`UPDATE ledger_transactions SET transaction_date = ${then} WHERE source_type = 'investment' AND source_id = ${investmentId}::uuid`;
  });
}

describe("the chart of accounts table", () => {
  it("places every account type in one class, and every class holds accounts of one normal side", () => {
    for (const t of Object.keys(ACCOUNT_CHART) as LedgerAccountType[]) expect(ACCOUNT_CLASSES).toContain(ACCOUNT_CHART[t].class);
    for (const cls of ACCOUNT_CLASSES) {
      const sides = new Set(accountTypesOf(cls).map((t) => isCreditNormal(t)));
      expect(sides.size, cls).toBe(1);
    }
    expect(ACCOUNT_CHART.pending_deposit.class).toBe("assets");
    expect(ACCOUNT_CHART.payout_advance.class).toBe("assets");
    expect(ACCOUNT_CHART.manual_adjustment.class).toBe("suspense_memo");
  });
});

describe("GET /admin/ledger/accounts", () => {
  it("lists every account with its owner in words and its stored balance, which is what its postings say; the ledger check balances", async () => {
    const b = await books();
    await expectLedgerConsistent();
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/accounts", { pageSize: 200 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const accounts = res.body.accounts as { id: string; class: string; accountType: string; balance: string; debit: string; credit: string; owner: { type: string; label: string; link: unknown } }[];
    expect(res.body.total).toBe(await prisma.ledgerAccount.count());
    expect(accounts).toHaveLength(res.body.total);
    for (const a of accounts) {
      expect(a.balance, a.accountType).toBe((await recomputeAccountBalanceFromPostings(a.id)).toFixed(2));
      expect(new Prisma.Decimal(a.debit).isZero() || new Prisma.Decimal(a.credit).isZero()).toBe(true);
    }
    // Sorted by class.
    const ranks = accounts.map((a) => ACCOUNT_CLASSES.indexOf(a.class as never));
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y));

    expect(accounts.some((a) => a.owner.label === `Chika Obi (${b.rfid})` && a.accountType === "locked_principal")).toBe(true);
    expect(accounts.some((a) => a.owner.label === `Ngozi Eze (${b.agent.agent.agentCode})` && a.accountType === "commission_payable")).toBe(true);
    expect(accounts.some((a) => a.owner.label === "Company" && a.accountType === "bricketx_share")).toBe(true);
    // A finance admin cannot open a category page, so a category has no link for them; an admin gets one.
    expect(accounts.find((a) => a.owner.type === "category")!.owner.link).toBeNull();
    const admin = await createAdminWith(["admin"]);
    const asAdmin = (await get(admin, "/accounts", { ownerType: "category" })).body.accounts as typeof accounts;
    expect(asAdmin[0].owner.link).toMatchObject({ kind: "category" });

    expect(res.body.ledgerCheck.balanced).toBe(true);
    expect(res.body.ledgerCheck.debit).toBe(res.body.ledgerCheck.credit);
    const classes = res.body.classes as { class: string; accountCount: number; balance: string }[];
    expect(classes.map((c) => c.class)).toEqual([...ACCOUNT_CLASSES]);
    expect(classes.reduce((t, c) => t + c.accountCount, 0)).toBe(res.body.total);
    const investorLiabilities = accounts.filter((a) => a.class === "investor_liabilities").reduce((t, a) => t.plus(a.balance), new Prisma.Decimal(0));
    expect(classes.find((c) => c.class === "investor_liabilities")!.balance).toBe(investorLiabilities.toFixed(2));
  });

  it("filters by class, owner type, account type and search (a name or an RFID), and pages with totals over the whole filter", async () => {
    const b = await books();
    const finance = await createAdminWith(["finance_admin"]);

    const agents = await get(finance, "/accounts", { class: "agent_liabilities" });
    expect((agents.body.accounts as { accountType: string }[]).map((a) => a.accountType)).toEqual(["commission_payable"]);

    const byName = (await get(finance, "/accounts", { search: "chika" })).body.accounts as { owner: { label: string } }[];
    expect(byName.length).toBeGreaterThan(0);
    expect(byName.every((a) => a.owner.label === `Chika Obi (${b.rfid})`)).toBe(true);
    const byRfid = (await get(finance, "/accounts", { search: b.rfid })).body.accounts as unknown[];
    expect(byRfid).toHaveLength(byName.length);
    expect((await get(finance, "/accounts", { search: "100%" })).body.total).toBe(0);

    const locked = await get(finance, "/accounts", { accountType: "locked_principal", ownerType: "investor" });
    expect(locked.body.total).toBe(await prisma.ledgerAccount.count({ where: { accountType: "locked_principal" } }));

    const page1 = await get(finance, "/accounts", { pageSize: 3, page: 1 });
    const page2 = await get(finance, "/accounts", { pageSize: 3, page: 2 });
    expect(page1.body.accounts).toHaveLength(3);
    expect(page1.body.classes).toEqual(page2.body.classes);
    expect(new Set([...page1.body.accounts, ...page2.body.accounts].map((a: { id: string }) => a.id)).size).toBe(6);

    expect((await get(finance, "/accounts", { class: "nope" })).status).toBe(422);
  });
});

describe("GET /admin/ledger/journal", () => {
  it("lists transactions newest first, each balanced, with its postings in words and a link to its source", async () => {
    const b = await books();
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/journal", { pageSize: 100 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const txs = res.body.transactions as {
      id: string; type: string; typeLabel: string; createdAt: string; source: { type: string; label: string; link: { kind: string; id: string; parentId: string | null } | null } | null;
      maker: { id: string; name: string } | null; checker: { id: string; name: string } | null;
      postings: { debit: string | null; credit: string | null; account: { label: string; owner: { label: string } } }[]; totals: { debit: string; credit: string };
    }[];
    expect(res.body.total).toBe(await prisma.ledgerTransaction.count());
    expect(txs).toHaveLength(res.body.total);
    const times = txs.map((t) => t.createdAt);
    expect(times).toEqual([...times].sort().reverse());
    for (const t of txs) {
      expect(t.totals.debit, t.type).toBe(t.totals.credit);
      const firstCredit = t.postings.findIndex((p) => p.credit !== null);
      expect(t.postings.slice(firstCredit).every((p) => p.credit !== null)).toBe(true); // debits first
    }
    expect(res.body.totals.debit).toBe(res.body.totals.credit);

    const activation = txs.find((t) => t.type === "investment_activation" && t.source?.id === b.investment.id)!;
    expect(activation.source).toMatchObject({ type: "investment", link: { kind: "investment", id: b.investment.id, parentId: null } });
    expect(activation.source!.label).toMatch(/^Investment BX-/);
    const paid = txs.find((t) => t.type === "payout_paid")!;
    expect(paid.source!.link).toMatchObject({ kind: "payout", id: b.batch.lines[0].id, parentId: b.batch.batchId });
    const accrual = txs.find((t) => t.type === "commission_accrual")!;
    expect(accrual.source!.link!.kind).toBe("commission");
    const correction = txs.find((t) => t.type === "ledger_correction")!;
    expect(correction.typeLabel).toBe("Manual ledger correction");
    expect(correction.source!.link).toMatchObject({ kind: "ledger_correction", id: b.correction.id });
    expect(correction.maker).toEqual({ id: b.correction.maker.user.id, name: expect.any(String) });
    expect(correction.checker).toEqual({ id: b.correction.checker.user.id, name: expect.any(String) });
    expect(correction.postings.map((p) => p.account.label)).toEqual(["Capital allocation", "Capital allocation"]);
  });

  it("filters by source, type, maker, checker, account, reference and date range; 422 for a range that ends before it starts", async () => {
    const b = await books();
    const finance = await createAdminWith(["finance_admin"]);

    const payouts = (await get(finance, "/journal", { sourceType: "payout" })).body.transactions as { source: { type: string } }[];
    expect(payouts.length).toBeGreaterThan(0);
    expect(payouts.every((t) => t.source.type === "payout")).toBe(true);
    const two = (await get(finance, "/journal", { sourceType: "payout,manual" })).body.total;
    expect(two).toBe(await prisma.ledgerTransaction.count({ where: { sourceType: { in: ["payout", "manual"] } } }));

    const types = (await get(finance, "/journal", { type: "profit_accrual" })).body;
    expect(types.total).toBe(await prisma.ledgerTransaction.count({ where: { type: "profit_accrual" } }));

    const byMaker = (await get(finance, "/journal", { maker: b.correction.maker.user.id })).body.transactions as { type: string }[];
    expect(byMaker.map((t) => t.type)).toEqual(["ledger_correction"]);
    expect((await get(finance, "/journal", { checker: b.correction.checker.user.id })).body.total).toBe(1);

    // Every approval's booking carries its people now, so the same filters find an activation, a payout approval and the rest by whoever made or approved them.
    const decided = await prisma.ledgerTransaction.findMany({ where: { OR: [{ maker: { not: null } }, { checker: { not: null } }] } });
    const activations = decided.filter((t) => t.type === "investment_activation" && t.sourceId === b.investment.id);
    expect(activations).toHaveLength(1);
    expect(decided.some((t) => t.type === "profit_payable")).toBe(true);
    for (const t of decided) {
      for (const [filter, person] of [["maker", t.maker], ["checker", t.checker]] as const) {
        if (!person) continue;
        const found = (await get(finance, "/journal", { [filter]: person, pageSize: 100 })).body.transactions as { id: string; maker: { id: string } | null; checker: { id: string } | null }[];
        expect(found.map((f) => f.id), `${t.type} by ${filter}`).toContain(t.id);
        expect(found.every((f) => f[filter]?.id === person)).toBe(true);
      }
    }
    // Bookings with no one behind them (a webhook's, a job's) are not found under anyone.
    const system = await prisma.ledgerTransaction.findMany({ where: { maker: null, checker: null }, select: { id: true } });
    expect(system.length).toBeGreaterThan(0);
    const named = (await get(finance, "/journal", { maker: activations[0].maker ?? activations[0].checker!, pageSize: 100 })).body.transactions as { id: string }[];
    expect(named.some((f) => system.some((s) => s.id === f.id))).toBe(false);

    const share = await prisma.ledgerAccount.findFirstOrThrow({ where: { accountType: "bricketx_share" } });
    const onShare = (await get(finance, "/journal", { accountId: share.id, pageSize: 100 })).body;
    expect(onShare.total).toBe(await prisma.ledgerTransaction.count({ where: { postings: { some: { accountId: share.id } } } }));

    const investmentRef = (await prisma.investment.findUniqueOrThrow({ where: { id: b.investment.id } })).internalRef;
    const byRef = (await get(finance, "/journal", { reference: investmentRef.toLowerCase() })).body.transactions as { reference: string }[];
    expect(byRef.length).toBeGreaterThan(0);
    expect(byRef.every((t) => t.reference.includes(investmentRef))).toBe(true);

    expect((await get(finance, "/journal", { from: today(), to: today() })).body.total).toBe(await prisma.ledgerTransaction.count({ where: { transactionDate: { gte: new Date(`${today()}T00:00:00Z`) } } }));
    expect((await get(finance, "/journal", { to: daysAgo(400) })).body.total).toBe(0);
    expect((await get(finance, "/journal", { from: today(), to: daysAgo(1) })).status).toBe(422);
    expect((await get(finance, "/journal", { sourceType: "payout,nope" })).status).toBe(422);
  });

  it("maker=system and checker=system find the bookings with no maker or no checker recorded", async () => {
    await books();
    const finance = await createAdminWith(["finance_admin"]);
    type Row = { id: string; maker: { id: string } | null; checker: { id: string } | null };
    const correction = await prisma.ledgerTransaction.findFirstOrThrow({ where: { type: "ledger_correction" } });

    for (const filter of ["maker", "checker"] as const) {
      const res = await get(finance, "/journal", { [filter]: "system", pageSize: 100 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const found = res.body.transactions as Row[];
      expect(res.body.total).toBe(await prisma.ledgerTransaction.count({ where: { [filter]: null } }));
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((t) => t[filter] === null)).toBe(true);
      expect(found.some((t) => t.id === correction.id)).toBe(false);
    }
    // Both together: the bookings with no one behind them at all (a webhook's, a job's).
    const neither = await get(finance, "/journal", { maker: "system", checker: "system", pageSize: 100 });
    expect(neither.body.total).toBe(await prisma.ledgerTransaction.count({ where: { maker: null, checker: null } }));
    expect((neither.body.transactions as { type: string }[]).some((t) => t.type === "payout_paid")).toBe(true);
    // Combines with a person on the other side, and anything else is still refused.
    expect((await get(finance, "/journal", { maker: correction.maker!, checker: "system" })).body.total).toBe(0);
    expect((await get(finance, "/journal", { maker: "System" })).status).toBe(422);
    expect((await get(finance, "/journal", { checker: "nobody" })).status).toBe(422);
  });
});

describe("GET /admin/ledger/journal/people", () => {
  it("lists every admin recorded as maker or checker once, as id and name, sorted by name, finance admins included; payments roles only", async () => {
    const b = await books();
    await prisma.user.update({ where: { id: b.correction.maker.user.id }, data: { displayName: "Zara Finance" } });
    await prisma.user.update({ where: { id: b.correction.checker.user.id }, data: { displayName: "Abel Checker" } });
    const finance = await createAdminWith(["finance_admin"]); // has booked nothing

    const res = await get(finance, "/journal/people");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const people = res.body.people as { id: string; name: string }[];
    const rows = await prisma.ledgerTransaction.findMany({ select: { maker: true, checker: true } });
    const recorded = new Set(rows.flatMap((r) => [r.maker, r.checker]).filter((id): id is string => Boolean(id)));
    expect(people.map((p) => p.id).sort()).toEqual([...recorded].sort());
    expect(new Set(people.map((p) => p.id)).size).toBe(people.length);
    expect(people.some((p) => p.id === finance.user.id)).toBe(false);

    // The correction's maker is a finance admin, who appears like anyone else.
    expect(people).toContainEqual({ id: b.correction.maker.user.id, name: "Zara Finance" });
    expect(people).toContainEqual({ id: b.correction.checker.user.id, name: "Abel Checker" });
    const names = people.map((p) => p.name);
    expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y)));
    for (const p of people) expect(Object.keys(p).sort()).toEqual(["id", "name"]);
    expect(JSON.stringify(res.body)).not.toMatch(EMAIL);

    // Each id is accepted by the journal's own filters.
    const byPerson = await get(finance, "/journal", { checker: b.correction.checker.user.id });
    expect(byPerson.body.total).toBeGreaterThan(0);

    expect((await get(await createAdminWith(["compliance_admin"]), "/journal/people")).status).toBe(403);
    expect((await request(app).get(`${BASE}/journal/people`)).status).toBe(401);
  });

  it("is empty when no booking records a person", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/journal/people");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ people: [] });
  });
});

describe("GET /admin/ledger/journal/types", () => {
  it("lists each type that exists once with its label, sorted by label, for the payments roles only", async () => {
    await books();
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/journal/types");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const types = res.body.types as { type: string; label: string }[];
    const existing = (await prisma.ledgerTransaction.findMany({ distinct: ["type"], select: { type: true } })).map((r) => r.type).sort();
    expect(types.map((t) => t.type).sort()).toEqual(existing);
    expect(types.find((t) => t.type === "ledger_correction")!.label).toBe("Manual ledger correction");
    expect(types.find((t) => t.type === "profit_accrual")!.label).toBe("Profit accrual");
    const labels = types.map((t) => t.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
    // Each value is accepted by the journal's own filter.
    expect((await get(finance, "/journal", { type: types[0].type })).status).toBe(200);
    expect((await get(await createAdminWith(["compliance_admin"]), "/journal/types")).status).toBe(403);
    expect((await request(app).get(`${BASE}/journal/types`)).status).toBe(401);
  });
});

describe("GET /admin/ledger/accounts/{accountId}/postings", () => {
  it("gives an opening balance, the postings with a running balance that is right across pages, and the closing balance", async () => {
    const b = await books();
    // Chika's investment (deposit and activation) moves ten days back, so a range starting five days ago opens on them.
    await backdateInvestment(b.investment.id, 10);
    const finance = await createAdminWith(["finance_admin"]);
    const share = await prisma.ledgerAccount.findFirstOrThrow({ where: { accountType: "bricketx_share" } });
    const pool = (await prisma.ledgerPosting.groupBy({ by: ["accountId"], _count: { _all: true }, orderBy: { _count: { accountId: "desc" } }, take: 1 }))[0];
    for (const accountId of [share.id, pool.accountId]) {
      const account = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: accountId } });
      const all = await prisma.ledgerPosting.findMany({ where: { accountId }, include: { transaction: true } });
      const signed = (p: (typeof all)[number]) => ((p.direction === "credit") === isCreditNormal(account.accountType) ? p.amount : p.amount.neg());
      const start = new Date(`${daysAgo(5)}T00:00:00Z`);
      const opening = all.filter((p) => p.transaction.transactionDate < start).reduce((t, p) => t.plus(signed(p)), new Prisma.Decimal(0));
      const inRange = all.filter((p) => p.transaction.transactionDate >= start);
      expect(inRange.length).toBeGreaterThan(1);

      const rows: { debit: string | null; credit: string | null; runningBalance: string }[] = [];
      let body: Record<string, unknown> = {};
      for (let page = 1; page <= Math.ceil(inRange.length / 2); page++) {
        const res = await get(finance, `/accounts/${accountId}/postings`, { from: daysAgo(5), pageSize: 2, page });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        body = res.body;
        rows.push(...res.body.postings);
      }
      expect(body.total).toBe(inRange.length);
      expect(body.openingBalance).toBe(opening.toFixed(2));
      let running = opening;
      for (const r of rows) {
        const amount = new Prisma.Decimal(r.debit ?? r.credit!);
        running = running.plus((r.credit !== null) === isCreditNormal(account.accountType) ? amount : amount.neg());
        expect(r.runningBalance).toBe(running.toFixed(2));
      }
      expect(body.closingBalance).toBe(running.toFixed(2));
      expect(body.closingBalance).toBe(account.balance.toFixed(2));
      expect((body.account as { balance: string }).balance).toBe(account.balance.toFixed(2));
    }
  });

  it("opens at zero without a start date; 404 for an account that does not exist; 422 for a bad id or range", async () => {
    await books();
    const finance = await createAdminWith(["finance_admin"]);
    const share = await prisma.ledgerAccount.findFirstOrThrow({ where: { accountType: "bricketx_share" } });
    const res = await get(finance, `/accounts/${share.id}/postings`);
    expect(res.body.openingBalance).toBe("0.00");
    expect(res.body.from).toBeNull();
    expect(res.body.to).toBe(today());
    expect(res.body.closingBalance).toBe(share.balance.toFixed(2));
    expect((await get(finance, `/accounts/${randomUUID()}/postings`)).status).toBe(404);
    expect((await get(finance, "/accounts/not-an-id/postings")).status).toBe(422);
    expect((await get(finance, `/accounts/${share.id}/postings`, { from: today(), to: daysAgo(2) })).status).toBe(422);
  });
});

describe("GET /admin/ledger/trial-balance", () => {
  it("today: debits equal credits, every balance matches what the ledger stores, and the AUM check is the dashboard's", async () => {
    await books();
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/trial-balance", { pageSize: 500 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.asOf).toBe(today());
    expect(res.body.totals.debit).toBe(res.body.totals.credit);
    expect(res.body.totals.difference).toBe("0.00");
    expect(res.body.storedBalances).toEqual({ mismatches: 0 });

    const rows = res.body.rows as { account: { id: string }; balance: string; debit: string; credit: string }[];
    expect(rows).toHaveLength(await prisma.ledgerAccount.count({ where: { balance: { not: 0 } } }));
    for (const r of rows) expect(r.balance).toBe((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: r.account.id } })).balance.toFixed(2));
    const sum = (k: "debit" | "credit") => rows.reduce((t, r) => t.plus(r[k]), new Prisma.Decimal(0)).toFixed(2);
    expect(sum("debit")).toBe(res.body.totals.debit);
    expect(sum("credit")).toBe(res.body.totals.credit);
    const classes = res.body.classes as { debit: string; credit: string }[];
    expect(classes.reduce((t, c) => t.plus(c.debit), new Prisma.Decimal(0)).toFixed(2)).toBe(res.body.totals.debit);

    const aum = await computeAum();
    expect(res.body.aum).toEqual({ identity: aum.identity, reconciled: aum.reconciled, difference: aum.difference });
    expect(res.body.aum.reconciled).toBe(true);

    const page2 = await get(finance, "/trial-balance", { pageSize: 2, page: 2 });
    expect(page2.body.rows).toEqual(rows.slice(2, 4));
    expect(page2.body.totals).toEqual(res.body.totals);
  });

  it("as of an earlier day: only what was posted by its end, still balanced; no stored-balance check; a future day is 422", async () => {
    const b = await books();
    await backdateInvestment(b.investment.id, 10);
    const finance = await createAdminWith(["finance_admin"]);
    const res = await get(finance, "/trial-balance", { asOf: daysAgo(5), pageSize: 500 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.storedBalances).toBeNull();
    expect(res.body.totals.debit).toBe(res.body.totals.credit);
    expect(res.body.total).toBeGreaterThan(0);
    const backdated = await prisma.ledgerPosting.aggregate({ where: { direction: "debit", transaction: { transactionDate: { lt: new Date(`${daysAgo(4)}T00:00:00Z`) } } }, _count: { _all: true } });
    expect(backdated._count._all).toBeGreaterThan(0);
    const lockedThen = (res.body.rows as { account: { accountType: string }; balance: string }[]).filter((r) => r.account.accountType === "locked_principal");
    expect(lockedThen.map((r) => r.balance)).toEqual(["300000.00"]);
    expect(res.body.aum.identity.right.capitalLocked).toBe("300000.00");

    expect((await get(finance, "/trial-balance", { asOf: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) })).status).toBe(422);
    expect((await get(finance, "/trial-balance", { asOf: "2026-02-30" })).status).toBe(422);
    expect((await get(finance, "/trial-balance", { asOf: daysAgo(400) })).body.totals).toEqual({ debit: "0.00", credit: "0.00", difference: "0.00" });
  });
});

describe("who may read the general ledger, and what it never shows", () => {
  it("finance admin, admin and super admin may; a compliance admin, an investor and an agent may not", async () => {
    await books();
    const share = await prisma.ledgerAccount.findFirstOrThrow({ where: { accountType: "bricketx_share" } });
    const paths = ["/accounts", "/journal", `/accounts/${share.id}/postings`, "/trial-balance"];
    for (const roles of [["finance_admin"], ["admin"], ["super_admin"]]) {
      const admin = await createAdminWith(roles);
      for (const p of paths) expect((await get(admin, p)).status, `${roles} ${p}`).toBe(200);
    }
    const compliance = await createAdminWith(["compliance_admin"]);
    const investor = { headers: authHeaderFor((await createApprovedInvestor()).user.id) } as TestAdmin;
    const agent = { headers: (await createAgent()).headers } as TestAdmin;
    for (const who of [compliance, investor, agent]) for (const p of paths) expect((await get(who, p)).status, p).toBe(403);
  });

  it("no response carries an email, a bank detail or a payer's details", async () => {
    await books();
    const admin = await createAdminWith(["admin"]);
    const share = await prisma.ledgerAccount.findFirstOrThrow({ where: { accountType: "bricketx_share" } });
    const bodies = await Promise.all(
      [["/accounts", { pageSize: 200 }], ["/journal", { pageSize: 100 }], [`/accounts/${share.id}/postings`, { pageSize: 200 }], ["/trial-balance", { pageSize: 500 }]].map(async ([p, q]) => {
        const res = await get(admin, p as string, q as Record<string, number>);
        expect(res.status).toBe(200);
        return JSON.stringify(res.body);
      }),
    );
    const emails = (await prisma.user.findMany({ select: { email: true } })).map((u) => u.email);
    for (const text of bodies) {
      expect(text).not.toMatch(EMAIL);
      for (const secret of [...emails, INVESTOR_BANK.iban, PAYER_IBAN, "Jane Q Sender", "National Westminster"]) expect(text).not.toContain(secret);
    }
  });
});
