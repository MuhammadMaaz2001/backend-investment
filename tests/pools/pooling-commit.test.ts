import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createApprovedInvestor } from "../factories/users";
import { authorPoolingDisclaimer, createPoolPackage, POOLING_HTML } from "../factories/pools";

/** An investor under the package minimum can invest only by accepting the pooling disclaimer (pools/investor.ts). */

async function setup(options: { author?: boolean; minInvestment?: string } = {}) {
  const { pkg } = await createPoolPackage({ minInvestment: options.minInvestment });
  const { user, investorProfile } = await createApprovedInvestor();
  let version = 0;
  if (options.author !== false) {
    await authorPoolingDisclaimer(POOLING_HTML, { version: 3 });
    version = 3;
  }
  const headers = authHeaderFor(user.id);
  const body = (extra: Record<string, unknown> = {}) => ({ packageId: pkg.id, principal: "20000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true, ...extra });
  const commit = (extra: Record<string, unknown> = {}) => request(app).post("/investments").set(headers).send(body(extra));
  const patch = (id: string, extra: Record<string, unknown>) => request(app).patch(`/investments/${id}`).set(headers).send(extra);
  return { pkg, user, investorProfile, version, headers, commit, patch };
}

describe("committing under the package minimum", () => {
  it("is refused as before when pooling is not accepted, and says whether pooling is on offer", async () => {
    const t = await setup();
    const res = await t.commit();
    expect(res.status).toBe(422);
    expect(res.body.error.details).toMatchObject({ field: "principal", minInvestment: "50000", provided: "20000.00", poolingAvailable: true, poolingMinimum: "1000.00" });
    // The settings are platform-wide: take the text away, then the same investor-facing refusal says pooling is not on offer.
    await prisma.poolingSettings.deleteMany();
    const none = await setup({ author: false });
    expect((await none.commit()).body.error.details).toMatchObject({ field: "principal", poolingAvailable: false });
    expect(await prisma.investment.count()).toBe(0);
  });

  it("accepting the current disclaimer creates the draft and stores a frozen copy of what was accepted, with the time", async () => {
    const t = await setup();
    const before = Date.now();
    const res = await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version });
    expect(res.status).toBe(201);
    expect(res.body.investment).toMatchObject({ principal: "20000", poolInvestment: { state: "waiting_for_pool" }, poolingAcceptedText: POOLING_HTML });
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: res.body.investment.id } });
    expect(row.poolingAcceptedText).toBe(POOLING_HTML);
    expect(row.poolingAcceptedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.poolId).toBeNull();
    // Editing the platform text later never rewrites what this investor accepted.
    await prisma.poolingSettings.update({ where: { id: true }, data: { disclaimerHtml: "<p>New wording</p>", version: 4 } });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id: row.id } })).poolingAcceptedText).toBe(POOLING_HTML);
    expect((await request(app).get(`/investments/${row.id}`).set(t.headers)).body.investment.poolingAcceptedText).toBe(POOLING_HTML);
  });

  it("a stale version is a 409 and a missing one is a 400, so what was shown is what was accepted", async () => {
    const t = await setup();
    expect((await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version - 1 })).status).toBe(409);
    expect((await t.commit({ poolingAccepted: true })).status).toBe(400);
    expect(await prisma.investment.count()).toBe(0);
  });

  it("is a 409 while no disclaimer has been written", async () => {
    const t = await setup({ author: false });
    const res = await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: 0 });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not available yet/i);
  });

  it("needs the amount to reach the pooled-member minimum, which is a setting", async () => {
    const t = await setup();
    const low = await t.commit({ principal: "999.99", poolingAccepted: true, poolingDisclaimerVersion: t.version });
    expect(low.status).toBe(422);
    expect(low.body.error.details).toMatchObject({ field: "principal", minInvestment: "1000.00" });
    expect((await t.commit({ principal: "1000.00", poolingAccepted: true, poolingDisclaimerVersion: t.version })).status).toBe(201);
    await prisma.poolingSettings.update({ where: { id: true }, data: { minMemberAmount: "5000.00" } });
    const other = await setup();
    await prisma.poolingSettings.update({ where: { id: true }, data: { minMemberAmount: "5000.00" } });
    expect((await other.commit({ principal: "4999.00", poolingAccepted: true, poolingDisclaimerVersion: other.version })).status).toBe(422);
  });

  it("pooling at or above the package minimum is refused: it is only for those who would be under it", async () => {
    const t = await setup();
    const res = await t.commit({ principal: "50000.00", poolingAccepted: true, poolingDisclaimerVersion: t.version });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toMatchObject({ field: "poolingAccepted", minInvestment: "50000" });
    // And a normal investment is untouched by any of this.
    const ok = await t.commit({ principal: "50000.00" });
    expect(ok.status).toBe(201);
    expect(ok.body.investment).toMatchObject({ poolInvestment: null, poolingAcceptedAt: null, poolingAcceptedText: null });
  });

  it("the package's own minimum decides what is 'under': a package with a higher minimum pools a larger amount", async () => {
    const t = await setup({ minInvestment: "100000.00" });
    expect((await t.commit({ principal: "60000.00" })).status).toBe(422);
    expect((await t.commit({ principal: "60000.00", poolingAccepted: true, poolingDisclaimerVersion: t.version })).status).toBe(201);
  });
});

describe("editing a draft that is pooled", () => {
  it("raising the amount to the minimum drops the consent; lowering it again asks for it again", async () => {
    const t = await setup();
    const id = (await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version })).body.investment.id;
    const raised = await t.patch(id, { principal: "50000.00" });
    expect(raised.status).toBe(200);
    expect(raised.body.investment).toMatchObject({ poolInvestment: null, poolingAcceptedText: null });
    expect((await prisma.investment.findUniqueOrThrow({ where: { id } })).poolingAcceptedAt).toBeNull();
    expect((await t.patch(id, { principal: "30000.00" })).status).toBe(422);
    const back = await t.patch(id, { principal: "30000.00", poolingAccepted: true, poolingDisclaimerVersion: t.version });
    expect(back.status).toBe(200);
    expect(back.body.investment.poolInvestment).toEqual({ state: "waiting_for_pool" });
  });

  it("keeps the consent through other edits, and withdrawing it while under the minimum is refused", async () => {
    const t = await setup();
    const id = (await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version })).body.investment.id;
    const edit = await t.patch(id, { payoutFrequency: "yearly" });
    expect(edit.status).toBe(200);
    expect(edit.body.investment.poolInvestment).toEqual({ state: "waiting_for_pool" });
    expect((await t.patch(id, { poolingAccepted: false })).status).toBe(422);
    // Withdrawn once the amount no longer needs it.
    const ok = await t.patch(id, { principal: "50000.00", poolingAccepted: false });
    expect(ok.status).toBe(200);
    expect(ok.body.investment.poolInvestment).toBeNull();
  });

  it("is another investor's: a foreign draft is a 404 and the consent is never changed", async () => {
    const t = await setup();
    const id = (await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version })).body.investment.id;
    const stranger = await createApprovedInvestor();
    const res = await request(app).patch(`/investments/${id}`).set(authHeaderFor(stranger.user.id)).send({ principal: "50000.00" });
    expect(res.status).toBe(404);
    expect((await prisma.investment.findUniqueOrThrow({ where: { id } })).poolingAcceptedAt).not.toBeNull();
  });
});

describe("the consent is a fact once the draft stage is over", () => {
  it("the database refuses to change it after signing, and refuses a pool for an investment that never agreed", async () => {
    const t = await setup();
    const id = (await t.commit({ poolingAccepted: true, poolingDisclaimerVersion: t.version })).body.investment.id;
    await prisma.investment.update({ where: { id }, data: { status: "docs_signed" } }).catch(() => undefined);
    await expect(prisma.$executeRaw`UPDATE investments SET status = 'docs_signed' WHERE id = ${id}::uuid`).resolves.toBeDefined();
    await expect(prisma.$executeRaw`UPDATE investments SET pooling_accepted_text = 'changed' WHERE id = ${id}::uuid`).rejects.toThrow(/pooling consent cannot change/);
    await expect(prisma.$executeRaw`UPDATE investments SET pooling_accepted_at = NULL, pooling_accepted_text = NULL WHERE id = ${id}::uuid`).rejects.toThrow(/pooling consent cannot change/);
    // Half a consent (a time without a text) is not a consent.
    const plain = await setup();
    const normal = (await plain.commit({ principal: "50000.00" })).body.investment.id;
    await expect(prisma.$executeRaw`UPDATE investments SET pooling_accepted_at = now() WHERE id = ${normal}::uuid`).rejects.toThrow(/investments_pooling_accepted_chk/);
  });
});
