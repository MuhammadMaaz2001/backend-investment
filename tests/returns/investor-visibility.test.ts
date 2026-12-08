import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createActiveFor, createReturnsPackage, publishAndAccrue, Q1, Q2, twoAdmins } from "../factories/returns";
import { createValidatedAccount } from "../factories/bank";
import { activeInvestor, approvedBatch, payoutAdmins, sendApproved, settlement } from "../factories/payouts";
import { generatePayoutAdvice } from "../../src/statements/service";
import { authHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";
import { FORBIDDEN_KEYS } from "../helpers/returnsVisibility";

// PERMANENT GUARD. Nothing the returns engine works out may reach an investor: not the rate, the split, the company's
// share, the floor and cap, what was credited for a period, the buffer, the advance, a loss, the package's default
// share or its range per tenure, nor an investment's frozen range, nor anything of a maturity settlement but the amount due (the buffer
// released to the company, the advance recovered or written off, a deduction and its reason, an early exit's deductions). It is held two ways: statically, over the
// response schemas of EVERY non-admin operation in the OpenAPI document, and at run time, over the real responses of
// the investor endpoints that carry investment, package and account data - for keys AND for the figures themselves.

// The property names that belong to the returns engine are FORBIDDEN_KEYS (tests/helpers/returnsVisibility.ts). A new field on it must be
// added there, or be admin-only.

type Json = Record<string, unknown>;

function propertyNames(node: unknown, schemas: Record<string, unknown>, seen: Set<unknown>, out: Set<string>) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  const n = node as Json;
  if (typeof n.$ref === "string") {
    const name = n.$ref.replace("#/components/schemas/", "");
    propertyNames(schemas[name], schemas, seen, out);
    return;
  }
  if (n.properties && typeof n.properties === "object") {
    for (const [key, value] of Object.entries(n.properties as Json)) {
      out.add(key);
      propertyNames(value, schemas, seen, out);
    }
  }
  for (const value of Object.values(n)) propertyNames(value, schemas, seen, out);
}

describe("static: every non-admin operation's response schema", () => {
  it("names none of the returns engine's fields", async () => {
    const res = await getOpenApiDocument();
    expect(res.status).toBe(200);
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown; security?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const schemas = doc.components?.schemas ?? {};
    let investorOperations = 0;
    const offenders: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (path.startsWith("/admin")) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        investorOperations += 1;
        const names = new Set<string>();
        propertyNames(op.responses, schemas, new Set(), names);
        for (const name of names) if (FORBIDDEN_KEYS.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
      }
    }
    expect(investorOperations).toBeGreaterThan(40); // the walk really covered the investor surface
    expect(offenders).toEqual([]);
  });

  it("covers the investor read model, documents and statements, which all exist in the document", async () => {
    const res = await getOpenApiDocument();
    const paths = Object.keys(res.body.paths);
    for (const path of ["/portfolio", "/portfolio/activity", "/portfolio/transactions", "/dashboard/stats", "/tickets/summary", "/investments/{id}/spread", "/documents", "/documents/{kind}/{id}/download", "/statements", "/statements/{id}/download"]) {
      expect(paths, path).toContain(path);
    }
  });

  it("the scan is not vacuous: the admin responses it skips DO carry those names", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const names = new Set<string>();
    propertyNames(doc.paths["/admin/profit-periods/{id}/preview"]?.get?.responses, doc.components.schemas, new Set(), names);
    expect([...names].filter((n) => FORBIDDEN_KEYS.test(n)).length).toBeGreaterThan(5);
  });
});

describe("at run time: the investor's own endpoints, after real returns have been accrued", () => {
  it("never carry a key or a figure of the returns engine", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    await createValidatedAccount(a.investorProfile.id, a.investorProfile.fullName).catch(() => undefined);
    const { maker, checker } = await twoAdmins();
    await publishAndAccrue(maker, checker, pkg.id, Q1, "5"); // below the floor: an advance
    await publishAndAccrue(maker, checker, pkg.id, Q2, "30"); // above the cap: repays it
    const rows = await prisma.distribution.findMany({ include: { investment: true } });
    expect(rows).toHaveLength(2);

    const headers = authHeaderFor(a.user.id, { roles: ["investor"] });
    const endpoints = ["/auth/me", "/investments", `/investments/${a.investment.id}`, "/packages", `/packages/${pkg.id}`, "/investors/me/agreement-profile", "/investors/me/bank-account", "/portfolio", "/dashboard/stats"];
    const bodies: Record<string, string> = {};
    for (const url of endpoints) {
      const res = await request(app).get(url).set(headers);
      expect(res.status, url).toBe(200);
      bodies[url] = JSON.stringify(res.body);
    }
    // the investor's own investment is really in what was scanned
    expect(bodies[`/investments/${a.investment.id}`]).toContain(a.investment.internalRef);

    const keyOf = (text: string) => {
      const found: string[] = [];
      JSON.parse(text, (key, value) => {
        if (FORBIDDEN_KEYS.test(key)) found.push(key);
        return value;
      });
      return found;
    };
    // every figure the engine produced: none appears anywhere an investor can read
    const figures = new Set<string>();
    for (const d of rows) {
      for (const v of [d.grossAmount, d.actualInvestorShare, d.bricketxShare, d.floorAmount, d.capAmount, d.creditedAmount, d.floorTopupAmount, d.advanceAdded, d.advanceRepaid, d.advanceAfter, d.bufferAfter]) {
        if (!v.isZero()) figures.add(v.toFixed(2));
      }
    }
    expect(figures.size).toBeGreaterThan(8);
    for (const [url, text] of Object.entries(bodies)) {
      expect(keyOf(text), `${url} keys`).toEqual([]);
      for (const f of figures) expect(text.includes(`"${f}"`), `${url} carries ${f}`).toBe(false);
    }
  });

  it("an investor cannot reach the admin returns endpoints", async () => {
    const { pkg } = await createReturnsPackage();
    const a = await createActiveFor(pkg.id, { start: "2025-06-01" });
    const headers = authHeaderFor(a.user.id, { roles: ["investor"] });
    for (const url of ["/admin/profit-periods", "/admin/returns/balances-check", `/admin/investments/${a.investment.id}/returns`]) {
      expect((await request(app).get(url).set(headers)).status, url).toBe(403);
    }
  });
});

describe("at run time: the investor read model, documents and statements, after payouts were paid", () => {
  it("never carry a key or a figure of the returns engine", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    const a = await activeInvestor(pkg.id, { start: "2026-01-01" });
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q1, "5"); // below the floor: an advance
    await publishAndAccrue(people.maker, people.checker, pkg.id, Q2, "30"); // above the cap: repays it, the rest to the buffer

    // both quarters are paid in one payout, then its advice and an account statement are generated
    const batch = await approvedBatch(people, new Date("2026-07-01T00:00:00Z"));
    expect(await sendApproved()).toBe(1);
    await settlement(batch.lines[0].id, "payout.transfer.paid");
    expect(await generatePayoutAdvice(batch.lines[0].id)).toBe("created");
    const headers = authHeaderFor(a.user.id, { roles: ["investor"] });
    const made = await request(app).post("/statements").set(headers).send({ from: "2024-01-01", to: "2026-12-31" });
    expect(made.status).toBe(201);
    const net = (await prisma.payout.findUniqueOrThrow({ where: { id: batch.lines[0].id } })).netAmount;

    const advice = await prisma.statement.findFirstOrThrow({ where: { payoutId: batch.lines[0].id } });
    const urls = [
      "/portfolio",
      "/portfolio/activity",
      "/portfolio/transactions",
      "/dashboard/stats",
      "/tickets/summary",
      `/investments/${a.investment.id}/spread`,
      "/documents",
      "/statements",
      `/statements/${made.body.statement.id}/download`,
      `/documents/payout_advice/${advice.id}/download`,
    ];
    const bodies: Record<string, string> = { "POST /statements": JSON.stringify(made.body) };
    for (const url of urls) {
      const res = await request(app).get(url).set(headers);
      expect(res.status, url).toBe(200);
      bodies[url] = JSON.stringify(res.body);
    }
    // the investor's own things are really in what was scanned
    expect(bodies["/portfolio"]).toContain(a.investment.internalRef);
    expect(JSON.parse(bodies["/portfolio"]).investments[0]).toMatchObject({ annualReturnRange: { minPct: "14.00", maxPct: "17.00" }, paid: { total: net.toFixed(2), count: 1 } });
    expect(bodies["/documents"]).toContain(advice.id);

    const keyOf = (text: string) => {
      const found: string[] = [];
      JSON.parse(text, (key, value) => {
        if (FORBIDDEN_KEYS.test(key)) found.push(key);
        return value;
      });
      return found;
    };
    // every figure the engine produced for these periods, except the one that is also what was paid out
    const rows = await prisma.distribution.findMany();
    expect(rows).toHaveLength(2);
    const figures = new Set<string>();
    for (const d of rows) {
      for (const v of [d.grossAmount, d.actualInvestorShare, d.bricketxShare, d.floorAmount, d.capAmount, d.creditedAmount, d.floorTopupAmount, d.advanceAdded, d.advanceRepaid, d.advanceAfter, d.bufferAfter, d.bufferBefore, d.advanceBefore]) {
        if (!v.isZero() && !v.eq(net)) figures.add(v.toFixed(2));
      }
    }
    expect(figures.size).toBeGreaterThan(8);
    for (const [url, text] of Object.entries(bodies)) {
      expect(keyOf(text), `${url} keys`).toEqual([]);
      for (const f of figures) expect(text.includes(`"${f}"`), `${url} carries ${f}`).toBe(false);
    }
  });
});
