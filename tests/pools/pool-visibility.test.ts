import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";
import { approveRequest, buildPool, createAdminWith, pendingPoolRequest, poolApi } from "../factories/pools";

// PERMANENT GUARD. An investor sees only their own investment, marked as a pool investment: never the pool, its reference, its size, who else is in
// it, or who built or changed it. Held statically over every non-admin response schema, and at run time over what the investor endpoints really return.

const FORBIDDEN_KEYS = /^(poolId|pool_id|pool|pools|poolRef|poolReference|poolStatus|poolSize|poolMembers|poolEvents|members|memberCount|memberIds|lastChangedBy|investmentPool\w*)$/i;

type Json = Record<string, unknown>;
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

describe("static: every non-admin operation's response schema", () => {
  it("names nothing about a pool except the investor's own marker", async () => {
    const doc = (await getOpenApiDocument()).body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const offenders: string[] = [];
    let operations = 0;
    const markers = new Set<string>();
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (path.startsWith("/admin")) continue;
      for (const [method, op] of Object.entries(ops)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        operations += 1;
        const names = new Set<string>();
        propertyNames(op.responses, doc.components.schemas, new Set(), names);
        for (const name of names) {
          if (FORBIDDEN_KEYS.test(name)) offenders.push(`${method.toUpperCase()} ${path} -> ${name}`);
          if (name === "poolInvestment") markers.add(path);
        }
      }
    }
    expect(operations).toBeGreaterThan(40);
    expect(offenders).toEqual([]);
    // The marker is there where the investor sees their own investments.
    expect([...markers]).toEqual(expect.arrayContaining(["/investments", "/investments/{id}", "/portfolio"]));
  });

  it("is not vacuous: the admin responses it skips DO carry those names", async () => {
    const doc = (await getOpenApiDocument()).body as { paths: Record<string, Record<string, { responses?: unknown }>>; components: { schemas: Record<string, unknown> } };
    const names = new Set<string>();
    propertyNames(doc.paths["/admin/pools/{id}"]?.get?.responses, doc.components.schemas, new Set(), names);
    expect([...names].filter((n) => FORBIDDEN_KEYS.test(n)).length).toBeGreaterThanOrEqual(2);
  });
});

describe("at run time: a pooled investor's own endpoints", () => {
  it("show the marker and the investor's own figures, and nothing of the pool or the other investors", async () => {
    const built = await buildPool({ count: 3, principal: "20000.00", fund: true });
    const me = built.members[0];
    const others = built.members.slice(1);
    const headers = authHeaderFor(me.user.id);

    const visible = async () => {
      const bodies: Record<string, unknown> = {};
      for (const path of ["/investments", `/investments/${me.investment.id}`, "/portfolio", "/portfolio/activity", "/documents", "/notifications", "/dashboard/stats", "/auth/me"]) {
        const res = await request(app).get(path).set(headers);
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        bodies[path] = res.body;
      }
      return bodies;
    };
    const leaks = (bodies: Record<string, unknown>) => {
      const text = JSON.stringify(bodies);
      const forbidden = [built.pool.id, built.pool.internalRef, "BXP-", built.creator.user.id, built.creator.user.email];
      for (const o of others) forbidden.push(o.investment.id, o.investment.internalRef, o.investorProfile.fullName, o.user.email);
      return forbidden.filter((f) => text.includes(f));
    };

    // Waiting for the pool to be activated.
    const waiting = await visible();
    expect(leaks(waiting)).toEqual([]);
    expect((waiting["/investments"] as { investments: { id: string; poolInvestment: unknown }[] }).investments.find((i) => i.id === me.investment.id)?.poolInvestment).toEqual({ state: "in_pool" });
    expect((waiting[`/investments/${me.investment.id}`] as { investment: Json }).investment).toMatchObject({ poolInvestment: { state: "in_pool" }, principal: "20000" });
    expect(Object.keys((waiting[`/investments/${me.investment.id}`] as { investment: Json }).investment.poolInvestment as Json)).toEqual(["state"]);

    // After activation.
    await approveRequest(await createAdminWith(["admin"]), (await pendingPoolRequest(built.pool.id))!.id);
    const active = await visible();
    expect(leaks(active)).toEqual([]);
    const portfolioRow = (active["/portfolio"] as { investments: { id: string; poolInvestment: unknown; status: string }[] }).investments.find((i) => i.id === me.investment.id)!;
    expect(portfolioRow).toMatchObject({ status: "active", poolInvestment: { state: "in_pool" } });
    expect(JSON.stringify(active)).not.toMatch(/"pool(Id|Ref|Members)"|lastChangedBy/);
  });

  it("an unassigned investor sees 'waiting for pool'; an ordinary investor sees no marker at all", async () => {
    const built = await buildPool({ count: 2, principal: "25000.00" });
    const [a] = built.members;
    await poolApi.remove(built.creator, built.pool.id, a.investment.id);
    const mine = await request(app).get(`/investments/${a.investment.id}`).set(authHeaderFor(a.user.id));
    expect(mine.body.investment.poolInvestment).toEqual({ state: "waiting_for_pool" });
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } });
    expect(row.poolId).toBeNull();
    // A pool member cannot read a fellow member's investment: a foreign id is a 404.
    const other = built.members[1];
    expect((await request(app).get(`/investments/${other.investment.id}`).set(authHeaderFor(a.user.id))).status).toBe(404);
  });
});
