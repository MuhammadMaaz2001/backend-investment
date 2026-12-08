import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getOpenApiDocument } from "../helpers/openapi";
import { agentApi, agentInvestorScenario, checker, createAgent, earlyExit, maker, payBatch, seedTiers } from "../factories/agents";
import { commissionSettlement, paymentsOf, sendQueued } from "../factories/commissionPayments";
import { updateCommissionSettings } from "../../src/commissions/settings";
import { AGENT_OWN_DATA_PREFIXES, AGENT_OWN_MONEY_FIELDS, AGENT_SCANNED_READS } from "../helpers/agentReads";

// PERMANENT GUARD. An agent sees only their own book and commission, and of an investor only the NAME, COUNTRY and pipeline STAGE (with two
// outcome flags). No email, phone, RFID, identity or tax number, KYC detail, document, bank detail, investment amount or return - and no
// administrator's identity - may reach an agent; nor, pending the board, any commission rate or tier, or the capital a commission was worked out
// on (baseAmount), nor any other capital or amount figure anywhere - the agent's own profile included - beyond their own commission and payment
// figures (AGENT_OWN_MONEY_FIELDS). Held two ways: statically over every /agent response schema, and at run time over the real responses of a
// populated book, for keys AND for the values themselves.

type Json = Record<string, unknown>;

// Property names an agent's book and commission responses must never carry (the pipeline stages kyc_in_progress and kyc_approved, and the
// kycRejected flag, are the stage an agent is meant to see). (The agent's own profile and bank account are their own data and are
// scanned separately.)
const FORBIDDEN_KEYS =
  /^(email|phone|investorRfid|rfid|investor_rfid|kyc(?!Rejected$|_in_progress$|_approved$)\w*|document\w*|identity\w*|taxId|tax_id|nationality|address\w*|dateOfBirth|iban|accountNumber|swiftBic|bankDetails|principal|amountReceived|investorId|userId|actor\w*|by|heldBy|raisedBy|requestedBy|admin\w*|distributions?|profitPeriod\w*|rateAnnual|roi\w*|buffer\w*|advance\w*|bricketx\w*|returns|ledger\w*|paymentTransactionId|approval\w*|baseAmount|rate|tiers?|tier\w*|capital\w*)$/i;

function propertyNames(node: unknown, schemas: Record<string, unknown>, seen: Set<unknown>, out: Set<string>) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  const n = node as Json;
  if (typeof n.$ref === "string") {
    propertyNames(schemas[n.$ref.replace("#/components/schemas/", "")], schemas, seen, out);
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

const OWN_DATA_PATHS: readonly string[] = AGENT_OWN_DATA_PREFIXES; // the agent's own profile, bank account and bell

// ---- money: the agent's own commission and payment figures, and nothing else

/** A property name that reads as a figure of money (a count - an integer, or a number named `...Count` - is never matched). */
const MONEY_NAME = /(amount|capital|principal|balance|aum|withheld|outstanding|owed|gross|deposit|invested|total|sum|value|price|fee|profit|yield|share|accrued|payable$|paid$)/i;

const refName = (n: Json) => (typeof n.$ref === "string" ? n.$ref.replace("#/components/schemas/", "") : null);

/** The scalar kinds a property's schema can hold that could carry a figure: "number" (not integer), or a free "string" (not an enum, date or id). */
function figureKinds(node: unknown, schemas: Record<string, unknown>, out = new Set<string>(), seen = new Set<unknown>()): Set<string> {
  if (!node || typeof node !== "object" || seen.has(node)) return out;
  seen.add(node);
  const n = node as Json;
  const r = refName(n);
  if (r) return figureKinds(schemas[r], schemas, out, seen);
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(n[k])) for (const sub of n[k] as unknown[]) figureKinds(sub, schemas, out, seen);
  for (const t of Array.isArray(n.type) ? n.type : n.type ? [n.type] : []) {
    if (t === "number") out.add("number");
    if (t === "string" && !n.enum && !["date-time", "date", "uuid", "email"].includes(String(n.format))) out.add("string");
  }
  return out;
}

/** Every response property that could carry a figure of money, by path (`[]` = each element of an array). */
function moneyLikePaths(node: unknown, schemas: Record<string, unknown>, path: string, refs: string[], out: Set<string>) {
  if (!node || typeof node !== "object") return;
  const n = node as Json;
  const r = refName(n);
  if (r) {
    if (!refs.includes(r)) moneyLikePaths(schemas[r], schemas, path, [...refs, r], out);
    return;
  }
  if (n.properties && typeof n.properties === "object") {
    for (const [key, value] of Object.entries(n.properties as Json)) {
      const p = path ? `${path}.${key}` : key;
      const kinds = figureKinds(value, schemas);
      if ((kinds.has("number") && !/count$/i.test(key)) || (kinds.has("string") && MONEY_NAME.test(key))) out.add(p);
      moneyLikePaths(value, schemas, p, refs, out);
    }
  }
  if (n.items) moneyLikePaths(n.items, schemas, `${path}[]`, refs, out);
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(n[k])) for (const sub of n[k] as unknown[]) moneyLikePaths(sub, schemas, path, refs, out);
}

function successMoneyLikePaths(op: { responses?: unknown }, schemas: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const [status, response] of Object.entries((op.responses ?? {}) as Record<string, Json>)) {
    if (!status.startsWith("2")) continue;
    for (const media of Object.values((response.content ?? {}) as Record<string, Json>)) moneyLikePaths(media.schema, schemas, "", [], out);
  }
  return out;
}

/** Every value in a real response that looks like a figure of money: a numeric string, a fraction, or a number no count in a test book reaches. */
function figureValuePaths(value: unknown, path: string, out: Set<string>) {
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) out.add(path);
  else if (typeof value === "number" && (!Number.isInteger(value) || Math.abs(value) >= 10_000)) out.add(path);
  else if (Array.isArray(value)) for (const v of value) figureValuePaths(v, `${path}[]`, out);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) figureValuePaths(v, path ? `${path}.${k}` : k, out);
}

const allowedMoney = (operation: string) => new Set(AGENT_OWN_MONEY_FIELDS[operation] ?? []);

describe("static: every /agent response schema", () => {
  it("names none of an investor's private fields or an administrator's identity", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const schemas = doc.components?.schemas ?? {};
    const offenders: string[] = [];
    let operations = 0;
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!path.startsWith("/agent") || OWN_DATA_PATHS.some((p) => path.startsWith(p))) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        operations += 1;
        const names = new Set<string>();
        propertyNames(op.responses, schemas, new Set(), names);
        for (const name of names) if (FORBIDDEN_KEYS.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
      }
    }
    expect(operations).toBeGreaterThanOrEqual(10);
    expect(offenders).toEqual([]);
  });

  it("carries no amount or capital figure - their own profile included - beyond the agent's own commission and payment figures", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const schemas = doc.components?.schemas ?? {};
    const offenders: string[] = [];
    const found = new Set<string>();
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!path.startsWith("/agent")) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        const operation = `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`;
        const allowed = allowedMoney(operation);
        for (const p of successMoneyLikePaths(op, schemas)) {
          if (allowed.has(p)) found.add(`${operation} ${p}`);
          else offenders.push(`${operation} -> ${p}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // The allowlist names real paths: every money-named figure on it is found where it says.
    for (const [operation, paths] of Object.entries(AGENT_OWN_MONEY_FIELDS)) {
      for (const p of paths) if (MONEY_NAME.test(p.split(".").pop()!)) expect([...found], `${operation} ${p}`).toContain(`${operation} ${p}`);
    }
  });

  it("the money scan is not vacuous: the admin view of an agent's capability DOES carry capital figures", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const found = [...successMoneyLikePaths(doc.paths["/admin/agents/{id}/capability"]!.get!, doc.components.schemas)];
    expect(found.some((p) => /(^|\.)clearedCapital$/.test(p))).toBe(true);
    expect(found.some((p) => /targetClearedCapital$/.test(p))).toBe(true);
  });

  it("the scan is not vacuous: the admin view of an agent's investors DOES carry those names", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const names = new Set<string>();
    propertyNames(doc.paths["/admin/agents/{id}/investors"]?.get?.responses, doc.components.schemas, new Set(), names);
    expect([...names].filter((n) => FORBIDDEN_KEYS.test(n)).length).toBeGreaterThanOrEqual(2);
  });

  it("no investor-facing operation names a commission", async () => {
    const res = await getOpenApiDocument();
    const doc = res.body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const offenders: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (path.startsWith("/admin") || path.startsWith("/agent") || path.startsWith("/auth")) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        const names = new Set<string>();
        propertyNames(op.responses, doc.components.schemas, new Set(), names);
        for (const name of names) if (/^commission\w*$/i.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("at run time: a populated book", () => {
  it("every agent read carries none of the investor's private data, nor any administrator", async () => {
    await seedTiers();
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent, { fullName: "Visible Person" });
    await s.activate("250000.00");
    const second = await s.activate("250000.00");
    const m = await maker();
    const c = await checker();
    await payBatch(m, c);
    await sendQueued();
    // Paid, so the early exit below opens a debt the agent sees.
    for (const p of await paymentsOf(agent.agent.id)) await commissionSettlement(p.id, "payout.transfer.paid");
    await earlyExit(second.id);
    expect(await prisma.commissionDebt.count({ where: { agentId: agent.agent.id } })).toBe(1);

    const investorUser = await prisma.user.findUniqueOrThrow({ where: { id: s.investor.user.id } });
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: s.investor.investorProfile.id } });
    const commission = await prisma.commission.findFirstOrThrow({ where: { agentId: agent.agent.id } });
    const payment = await prisma.commissionPayment.findFirstOrThrow({ where: { agentId: agent.agent.id, status: { not: "cancelled" } } });
    const secrets = [
      investorUser.email,
      profile.phone,
      profile.investorRfid,
      m.user.email,
      c.user.email,
      m.user.id,
      c.user.id,
      "GB29NWBK60161331926819", // the investor's own IBAN
      "NWBKGB2L",
      "250000.00", // each investment's amount, the base its commission was worked out on
      "500000.00", // and their total with this agent
    ].filter((v): v is string => Boolean(v));

    const api = agentApi(agent);
    // Every agent read the route inventory knows of (tests/helpers/agentReads.ts), with a real id; and a filtered list as well.
    const reads: Record<(typeof AGENT_SCANNED_READS)[number], string> = {
      "GET /agent/dashboard": "/dashboard",
      "GET /agent/pipeline": "/pipeline",
      "GET /agent/investors": "/investors",
      "GET /agent/investors/:id": `/investors/${profile.id}`,
      "GET /agent/commissions": "/commissions",
      "GET /agent/commissions/:id": `/commissions/${commission.id}`,
      "GET /agent/debts": "/debts",
      "GET /agent/notes": "/notes",
      "GET /agent/payments": "/payments",
      "GET /agent/payments/:id": `/payments/${payment.id}`,
    };
    for (const path of [...Object.values(reads), "/commissions?status=clawed_back"]) {
      const res = await api.get(path);
      expect(res.status, path).toBe(200);
      const text = JSON.stringify(res.body);
      for (const secret of secrets) expect(text, `${path} must not carry ${secret.slice(0, 6)}…`).not.toContain(secret);
      expect(text, path).not.toMatch(/"(email|phone|rfid|iban|accountNumber|actorId|heldBy|raisedBy|paymentTransactionId|ledgerTransactionId|baseAmount|rate|tier|capitalIntroduced)"/);
    }
    // Their own history says what happened, not who did it.
    const history = (await api.get(`/commissions/${commission.id}`)).body.history as Json[];
    for (const h of history) expect(Object.keys(h).sort()).toEqual(["at", "type"]);

    // No capital or amount figure anywhere but the agent's own commission and payment figures - their own profile, bank account and bell
    // included. The board's targets are set so the profile's capability block is there to scan.
    await updateCommissionSettings({ id: m.user.id, roles: ["super_admin"] }, { capabilityMinInvestors: 2, capabilityMinClearedCapital: "200000.00", capabilityReviewMonths: 6 });
    const ownReads: Record<string, string> = {
      "GET /agent/me": "/me",
      "GET /agent/bank-account": "/bank-account",
      "GET /agent/bank-account/requirements": "/bank-account/requirements?country=GB",
      "GET /agent/notifications": "/notifications",
      "GET /agent/notifications/unread-count": "/notifications/unread-count",
    };
    const offenders: string[] = [];
    const covered = new Set<string>();
    for (const [operation, path] of Object.entries({ ...reads, ...ownReads })) {
      const res = await api.get(path);
      expect(res.status, path).toBe(200);
      const text = JSON.stringify(res.body);
      for (const amount of ["250000.00", "500000.00", "200000.00"]) expect(text, `${path} must not carry ${amount}`).not.toContain(amount);
      const figures = new Set<string>();
      figureValuePaths(res.body, "", figures);
      const allowed = allowedMoney(operation);
      for (const p of figures) {
        if (allowed.has(p)) covered.add(`${operation} ${p}`);
        else offenders.push(`${operation} -> ${p}`);
      }
    }
    expect(offenders).toEqual([]);
    // The scan saw every allowed figure for real, so it is looking where the figures are.
    expect([...covered].sort()).toEqual(Object.entries(AGENT_OWN_MONEY_FIELDS).flatMap(([op, paths]) => paths.map((p) => `${op} ${p}`)).sort());

    const me = (await api.get("/me")).body as { agent: { capability: Json | null } };
    expect(Object.keys(me.agent.capability ?? {}).sort()).toEqual(["eligibleInvestors", "periodEndsOn", "periodStartedOn", "targetInvestors"]);
  });
});
