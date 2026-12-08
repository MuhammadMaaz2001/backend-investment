import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createAdminWith, createPooledInvestment, createPoolPackage, poolApi, buildPool } from "../factories/pools";

const unassigned = (packageId: string, count: number, principal = "20000.00", extra: { chosenTenureYears?: number } = {}) =>
  Promise.all(Array.from({ length: count }, () => createPooledInvestment({ packageId, principal, ...extra })));

describe("who may manage pools", () => {
  it.each(["finance_admin", "admin", "super_admin"])("%s may create, read, change and dissolve a pool", async (role) => {
    const admin = await createAdminWith([role]);
    const { pkg } = await createPoolPackage();
    const [a, b, c] = await unassigned(pkg.id, 3);
    const created = await poolApi.create(admin, [a.investment.id, b.investment.id]);
    expect(created.status).toBe(201);
    const id = created.body.pool.id;
    expect((await poolApi.list(admin)).status).toBe(200);
    expect((await poolApi.get(admin, id)).status).toBe(200);
    expect((await poolApi.add(admin, id, c.investment.id)).status).toBe(200);
    expect((await poolApi.remove(admin, id, c.investment.id)).status).toBe(200);
    expect((await poolApi.dissolve(admin, id)).status).toBe(200);
  });

  it("a compliance admin, an investor and a caller with no token are refused everywhere", async () => {
    const owner = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const [a, b] = await unassigned(pkg.id, 2);
    const id = (await poolApi.create(owner, [a.investment.id, b.investment.id])).body.pool.id;
    const compliance = await createAdminWith(["compliance_admin"]);
    const { user } = await createUser();
    const investor = { headers: authHeaderFor(user.id) };
    const paths: [string, string, object?][] = [
      ["get", "/admin/pools"],
      ["post", "/admin/pools", { investmentIds: [a.investment.id, b.investment.id] }],
      ["get", `/admin/pools/${id}`],
      ["post", `/admin/pools/${id}/members`, { investmentId: a.investment.id }],
      ["post", `/admin/pools/${id}/members/replace`, { removeInvestmentId: a.investment.id, addInvestmentId: b.investment.id, reason: "x" }],
      ["post", `/admin/pools/${id}/members/${a.investment.id}/remove`, { reason: "x" }],
      ["post", `/admin/pools/${id}/dissolve`, { reason: "x" }],
      ["post", `/admin/pools/${id}/reopen`, {}],
    ];
    for (const [method, path, body] of paths) {
      const as = (headers: Record<string, string> | undefined) => {
        const r = (request(app) as never as Record<string, (p: string) => request.Test>)[method](path);
        return (headers ? r.set(headers) : r).send(body ?? {});
      };
      expect({ path, who: "compliance", status: (await as(compliance.headers)).status }).toEqual({ path, who: "compliance", status: 403 });
      expect({ path, who: "investor", status: (await as(investor.headers)).status }).toEqual({ path, who: "investor", status: 403 });
      expect({ path, who: "anonymous", status: (await as(undefined)).status }).toEqual({ path, who: "anonymous", status: 401 });
    }
    expect((await prisma.investmentPool.findUniqueOrThrow({ where: { id } })).status).toBe("forming");
  });
});

describe("creating a pool", () => {
  it("makes a forming pool with a BXP reference, its members, its creator, and says what is missing in plain words", async () => {
    const admin = await createAdminWith(["finance_admin"]);
    const { pkg } = await createPoolPackage({ name: "Gold" });
    const [a, b] = await unassigned(pkg.id, 2, "20000.00");
    const res = await poolApi.create(admin, [a.investment.id, b.investment.id]);
    expect(res.status).toBe(201);
    const pool = res.body.pool;
    expect(pool.internalRef).toMatch(/^BXP-\d+$/);
    expect(pool).toMatchObject({ status: "forming", memberCount: 2, totalPrincipal: "40000.00", requiredTotal: "50000.00", ready: false, createdBy: { id: admin.user.id }, lastChangedBy: { id: admin.user.id }, maxMembers: 3 });
    expect(pool.members.map((m: { internalRef: string }) => m.internalRef).sort()).toEqual([a.investment.internalRef, b.investment.internalRef].sort());
    const kinds = pool.blockers.map((x: { kind: string }) => x.kind).sort();
    expect(kinds).toEqual(["member_waiting_for_payment", "member_waiting_for_payment", "total_too_low"]);
    for (const blocker of pool.blockers) expect(blocker.message).not.toMatch(/_|undefined|\[object/);
    expect(pool.blockers.find((x: { kind: string }) => x.kind === "total_too_low").message).toBe("The pool totals $40000.00 but must reach $50000.00.");
    for (const m of [a, b]) expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).poolId).toBe(pool.id);
    // Recorded: pool history, audit (ids only), and the first events are created then member_added.
    const events = await prisma.investmentPoolEvent.findMany({ where: { poolId: pool.id }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => e.type)).toEqual(["created", "member_added", "member_added"]);
    expect(await prisma.auditLog.count({ where: { action: "investment_pool_created", entityId: pool.id, actor: admin.user.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "investment_pool_member_added", entityId: pool.id } })).toBe(2);
  });

  it("holds 2 or 3 investments; a 4th only when the super admin is the one acting; 1 and duplicates are refused", async () => {
    const { pkg } = await createPoolPackage();
    const members = await unassigned(pkg.id, 4);
    const ids = members.map((m) => m.investment.id);
    const admin = await createAdminWith(["admin"]);
    expect((await poolApi.create(admin, [ids[0]])).status).toBe(422);
    expect((await poolApi.create(admin, [ids[0], ids[0]])).status).toBe(422);
    const four = await poolApi.create(admin, ids);
    expect(four.status).toBe(403);
    expect(four.body.error.message).toMatch(/Only the super admin can make it 4/);
    expect(await prisma.investmentPool.count()).toBe(0);
    const superAdmin = await createAdminWith(["super_admin"]);
    const ok = await poolApi.create(superAdmin, ids);
    expect(ok.status).toBe(201);
    expect(ok.body.pool).toMatchObject({ memberCount: 4, maxMembers: 4 });
    expect((await poolApi.create(superAdmin, [...ids, ids[0]])).status).toBe(422);
    const five = await unassigned(pkg.id, 5);
    expect((await poolApi.create(superAdmin, five.map((m) => m.investment.id))).status).toBe(422);
  });

  it("refuses an investment that cannot join, naming why, and leaves everything unchanged", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const { pkg: other } = await createPoolPackage();
    const [ok1, ok2] = await unassigned(pkg.id, 2);
    const noConsent = await createPooledInvestment({ packageId: pkg.id, consent: false });
    const draft = await createPooledInvestment({ packageId: pkg.id, status: "draft" });
    const elsewhere = await createPooledInvestment({ packageId: other.id });
    const active = await createPooledInvestment({ packageId: pkg.id });
    await prisma.investment.update({ where: { id: active.investment.id }, data: { status: "active" } });
    const cases: [string, string, RegExp][] = [
      ["its investor has not agreed to pooling", noConsent.investment.id, /has not agreed to be pooled/],
      ["it is a draft", draft.investment.id, /not signed yet/],
      ["it is already active", active.investment.id, /already active/],
      ["it is in a different package", elsewhere.investment.id, /one package only/],
    ];
    for (const [why, id, message] of cases) {
      const res = await poolApi.create(admin, [ok1.investment.id, id]);
      expect({ why, status: res.status }).toEqual({ why, status: 409 });
      expect(res.body.error.message).toMatch(message);
    }
    expect((await poolApi.create(admin, [ok1.investment.id, "00000000-0000-4000-8000-000000000000"])).status).toBe(404);
    expect(await prisma.investmentPool.count()).toBe(0);
    expect(await prisma.investment.count({ where: { poolId: { not: null } } })).toBe(0);
    expect((await poolApi.create(admin, [ok1.investment.id, ok2.investment.id])).status).toBe(201);
    // Already in that pool: cannot be put in a second one.
    const [c] = await unassigned(pkg.id, 1);
    const again = await poolApi.create(admin, [ok1.investment.id, c.investment.id]);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already in/);
  });

  it("blocks the same investor appearing twice in one pool", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const first = await createPooledInvestment({ packageId: pkg.id });
    const sameInvestor = await createPooledInvestment({ packageId: pkg.id, investor: first });
    const res = await poolApi.create(admin, [first.investment.id, sameInvestor.investment.id]);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already has an investment in this pool/);
    const [other] = await unassigned(pkg.id, 1);
    const pool = await poolApi.create(admin, [first.investment.id, other.investment.id]);
    expect(pool.status).toBe(201);
    const add = await poolApi.add(admin, pool.body.pool.id, sameInvestor.investment.id);
    expect(add.status).toBe(409);
    expect(add.body.error.message).toMatch(/different investors/);
    // The same investor in a different pool is fine.
    const [x] = await unassigned(pkg.id, 1);
    expect((await poolApi.create(admin, [sameInvestor.investment.id, x.investment.id])).status).toBe(201);
  });

  it("a Multi-Asset Fund pool needs one lock-in period; a fixed package, which has one, never trips it", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage({ dynamic: true });
    const [t3a, t3b] = await Promise.all([createPooledInvestment({ packageId: pkg.id, chosenTenureYears: 3 }), createPooledInvestment({ packageId: pkg.id, chosenTenureYears: 3 })]);
    const t5 = await createPooledInvestment({ packageId: pkg.id, chosenTenureYears: 5 });
    const mixed = await poolApi.create(admin, [t3a.investment.id, t5.investment.id]);
    expect(mixed.status).toBe(409);
    expect(mixed.body.error.message).toMatch(/same lock-in period/);
    const ok = await poolApi.create(admin, [t3a.investment.id, t3b.investment.id]);
    expect(ok.status).toBe(201);
    expect(ok.body.pool.chosenTenureYears).toBe(3);
    expect((await poolApi.add(admin, ok.body.pool.id, t5.investment.id)).status).toBe(409);
    const fixed = await createPoolPackage();
    expect((await poolApi.create(admin, (await unassigned(fixed.pkg.id, 2)).map((m) => m.investment.id))).status).toBe(201);
  });
});

describe("changing a pool", () => {
  it("adds, removes and replaces members; a leaver goes back to Unassigned keeping its consent; the last changer is recorded", async () => {
    const creator = await createAdminWith(["finance_admin"]);
    const changer = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const [a, b, c, d] = await unassigned(pkg.id, 4);
    const created = await poolApi.create(creator, [a.investment.id, b.investment.id]);
    const id = created.body.pool.id;

    const added = await poolApi.add(changer, id, c.investment.id);
    expect(added.status).toBe(200);
    expect(added.body.pool).toMatchObject({ memberCount: 3, createdBy: { id: creator.user.id }, lastChangedBy: { id: changer.user.id } });

    const removed = await poolApi.remove(creator, id, a.investment.id, "Investor asked to wait");
    expect(removed.body.pool).toMatchObject({ memberCount: 2, lastChangedBy: { id: creator.user.id } });
    const left = await prisma.investment.findUniqueOrThrow({ where: { id: a.investment.id } });
    expect(left.poolId).toBeNull();
    expect(left.poolingAcceptedAt).not.toBeNull();

    const swapped = await poolApi.replace(changer, id, b.investment.id, d.investment.id, "Closer in size to the others");
    expect(swapped.status).toBe(200);
    expect(swapped.body.pool.members.map((m: { investmentId: string }) => m.investmentId).sort()).toEqual([c.investment.id, d.investment.id].sort());
    expect(swapped.body.pool.lastChangedBy.id).toBe(changer.user.id);
    const removedEvent = swapped.body.pool.events.find((e: { type: string; investmentId: string }) => e.type === "member_removed" && e.investmentId === b.investment.id);
    expect(removedEvent).toMatchObject({ reason: "Closer in size to the others", investmentRef: b.investment.internalRef, actor: { id: changer.user.id } });
    // The one who left is free to join another pool, and can come back here.
    expect((await poolApi.add(creator, id, a.investment.id)).body.pool.memberCount).toBe(3);
  });

  it("only a super admin adds a 4th member, and nobody a 5th", async () => {
    const admin = await createAdminWith(["admin"]);
    const superAdmin = await createAdminWith(["super_admin"]);
    const { pkg } = await createPoolPackage();
    const m = await unassigned(pkg.id, 5);
    const id = (await poolApi.create(admin, m.slice(0, 3).map((x) => x.investment.id))).body.pool.id;
    expect((await poolApi.get(admin, id)).body.pool).toMatchObject({ maxMembers: 3, canAddMember: false });
    const refused = await poolApi.add(admin, id, m[3].investment.id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/Only the super admin/);
    expect((await poolApi.get(superAdmin, id)).body.pool).toMatchObject({ maxMembers: 4, canAddMember: true });
    expect((await poolApi.add(superAdmin, id, m[3].investment.id)).body.pool.memberCount).toBe(4);
    const fifth = await poolApi.add(superAdmin, id, m[4].investment.id);
    expect(fifth.status).toBe(409);
    expect(fifth.body.error.message).toMatch(/at most 4/);
  });

  it("refuses removing someone who is not in the pool, a replacement with itself, and any change to a finished pool", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const [a, b, c] = await unassigned(pkg.id, 3);
    const id = (await poolApi.create(admin, [a.investment.id, b.investment.id])).body.pool.id;
    expect((await poolApi.remove(admin, id, c.investment.id)).status).toBe(404);
    expect((await poolApi.replace(admin, id, a.investment.id, a.investment.id)).status).toBe(400);
    expect((await poolApi.replace(admin, id, c.investment.id, a.investment.id)).status).toBe(404);
    expect((await poolApi.reopen(admin, id)).status).toBe(409);
    const dissolved = await poolApi.dissolve(admin, id, "Investors changed their minds");
    expect(dissolved.status).toBe(200);
    expect(dissolved.body.pool).toMatchObject({ status: "dissolved", memberCount: 0, dissolvedReason: "Investors changed their minds" });
    for (const m of [a, b]) expect((await prisma.investment.findUniqueOrThrow({ where: { id: m.investment.id } })).poolId).toBeNull();
    expect((await poolApi.add(admin, id, c.investment.id)).status).toBe(409);
    expect((await poolApi.dissolve(admin, id)).status).toBe(409);
    expect((await poolApi.remove(admin, id, a.investment.id)).status).toBe(409);
  });

  it("requires a reason to remove, replace or dissolve", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const [a, b, c] = await unassigned(pkg.id, 3);
    const id = (await poolApi.create(admin, [a.investment.id, b.investment.id])).body.pool.id;
    const post = (path: string, body: object) => request(app).post(path).set(admin.headers).send(body);
    expect((await post(`/admin/pools/${id}/members/${a.investment.id}/remove`, {})).status).toBe(422);
    expect((await post(`/admin/pools/${id}/members/${a.investment.id}/remove`, { reason: "   " })).status).toBe(422);
    expect((await post(`/admin/pools/${id}/members/replace`, { removeInvestmentId: a.investment.id, addInvestmentId: c.investment.id })).status).toBe(422);
    expect((await post(`/admin/pools/${id}/dissolve`, {})).status).toBe(422);
  });

  it("the pool total must reach the larger of $50,000 and the package minimum before it is ready", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage({ minInvestment: "100000.00" });
    const ms = await unassigned(pkg.id, 3, "30000.00");
    const res = await poolApi.create(admin, ms.slice(0, 2).map((x) => x.investment.id));
    expect(res.body.pool.requiredTotal).toBe("100000.00");
    expect(res.body.pool.blockers.find((b: { kind: string }) => b.kind === "total_too_low").message).toBe("The pool totals $60000.00 but must reach $100000.00.");
    const more = await poolApi.add(admin, res.body.pool.id, ms[2].investment.id);
    expect(more.body.pool.blockers.some((b: { kind: string }) => b.kind === "total_too_low")).toBe(true);
    const small = await createPoolPackage({ minInvestment: "20000.00" });
    const pair = await unassigned(small.pkg.id, 2, "15000.00");
    expect((await poolApi.create(admin, pair.map((x) => x.investment.id))).body.pool.requiredTotal).toBe("50000.00");
  });
});

describe("reading pools", () => {
  it("lists open pools by default, all with status=all, and filters by package and by a pool or member reference", async () => {
    const admin = await createAdminWith(["admin"]);
    const one = await buildPool({ count: 2 });
    const two = await buildPool({ count: 2 });
    await poolApi.dissolve(admin, two.pool.id);
    const defaults = await poolApi.list(admin);
    expect(defaults.body.pools.map((p: { id: string }) => p.id)).toEqual([one.pool.id]);
    expect((await poolApi.list(admin, { status: "all" })).body.total).toBe(2);
    expect((await poolApi.list(admin, { status: "dissolved" })).body.pools[0].id).toBe(two.pool.id);
    expect((await poolApi.list(admin, { packageId: one.pkg.id })).body.total).toBe(1);
    expect((await poolApi.list(admin, { search: one.pool.internalRef.toLowerCase() })).body.total).toBe(1);
    expect((await poolApi.list(admin, { search: one.members[0].investment.internalRef })).body.pools[0].id).toBe(one.pool.id);
    expect((await poolApi.list(admin, { search: "no-such" })).body.total).toBe(0);
    expect((await poolApi.list(admin, { status: "bogus" })).status).toBe(422);
    expect((await poolApi.get(admin, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await poolApi.get(admin, "not-an-id")).status).toBe(422);
  });
});

describe("the database's own guards on pooling", () => {
  it("refuses a member of another package, a closed pool, an investment with no consent, and any change to a finished pool or the history", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const { pkg: other } = await createPoolPackage();
    const [a, b] = await unassigned(pkg.id, 2);
    const id = (await poolApi.create(admin, [a.investment.id, b.investment.id])).body.pool.id;
    const stranger = await createPooledInvestment({ packageId: other.id });
    await expect(prisma.$executeRaw`UPDATE investments SET pool_id = ${id}::uuid WHERE id = ${stranger.investment.id}::uuid`).rejects.toThrow(/one package only/);
    const noConsent = await createPooledInvestment({ packageId: pkg.id, consent: false });
    await expect(prisma.$executeRaw`UPDATE investments SET pool_id = ${id}::uuid WHERE id = ${noConsent.investment.id}::uuid`).rejects.toThrow(/investments_pool_needs_consent_chk/);
    await expect(prisma.$executeRaw`UPDATE investment_pools SET package_id = ${other.id}::uuid WHERE id = ${id}::uuid`).rejects.toThrow(/package and tenure cannot change/);
    await expect(prisma.$executeRaw`UPDATE investment_pool_events SET reason = 'x' WHERE pool_id = ${id}::uuid`).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`DELETE FROM investment_pool_events WHERE pool_id = ${id}::uuid`).rejects.toThrow(/append-only/);
    await poolApi.dissolve(admin, id);
    const late = await createPooledInvestment({ packageId: pkg.id });
    await expect(prisma.$executeRaw`UPDATE investments SET pool_id = ${id}::uuid WHERE id = ${late.investment.id}::uuid`).rejects.toThrow(/closed to new members/);
    await expect(prisma.$executeRaw`UPDATE investment_pools SET status = 'forming', dissolved_at = NULL WHERE id = ${id}::uuid`).rejects.toThrow(/finished pool cannot change/);
  });
});

describe("two things at once", () => {
  it("the same investment added to two pools at once lands in exactly one", async () => {
    const admin = await createAdminWith(["admin"]);
    const { pkg } = await createPoolPackage();
    const [a, b, c, d, shared] = await unassigned(pkg.id, 5);
    const p1 = (await poolApi.create(admin, [a.investment.id, b.investment.id])).body.pool.id;
    const p2 = (await poolApi.create(admin, [c.investment.id, d.investment.id])).body.pool.id;
    const results = await Promise.all([poolApi.add(admin, p1, shared.investment.id), poolApi.add(admin, p2, shared.investment.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const inPool = (await prisma.investment.findUniqueOrThrow({ where: { id: shared.investment.id } })).poolId;
    expect([p1, p2]).toContain(inPool);
    expect(await prisma.investment.count({ where: { poolId: inPool! } })).toBe(3);
  });

  it("two creations naming the same investment make one pool", async () => {
    const a1 = await createAdminWith(["admin"]);
    const a2 = await createAdminWith(["finance_admin"]);
    const { pkg } = await createPoolPackage();
    const [x, y, z] = await unassigned(pkg.id, 3);
    const results = await Promise.all([poolApi.create(a1, [x.investment.id, y.investment.id]), poolApi.create(a2, [x.investment.id, z.investment.id])]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.investmentPool.count()).toBe(1);
  });
});
