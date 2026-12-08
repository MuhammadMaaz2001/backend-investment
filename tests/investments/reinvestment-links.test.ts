import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { getPackagePayoutOptions } from "../../src/packages/service";
import { authHeaderFor } from "../helpers/auth";
import { createReturnsPackage } from "../factories/returns";
import { createTestInvestment } from "../factories/investments";
import { createApprovedInvestor } from "../factories/users";
import { createAdminWith } from "../factories/refunds";
import { settledInvestment } from "../factories/maturity";

// An investor's own investment carries the link between a matured investment and the reinvestment started from it, in both directions, for
// that investor alone.

const getOne = (userId: string, id: string) => request(app).get(`/investments/${id}`).set(authHeaderFor(userId));
const getList = (userId: string) => request(app).get("/investments").set(authHeaderFor(userId));

async function reinvestmentStarted() {
  const m = await settledInvestment({ scenario: "none" });
  const admin = await createAdminWith(["admin"]);
  const { pkg } = await createReturnsPackage({ name: "Target package" });
  const plan = await request(app)
    .post(`/admin/maturity/investments/${m.investment.id}/plan`)
    .set(admin.headers)
    .send({ packageId: pkg.id, payoutFrequency: (await getPackagePayoutOptions(pkg.id))[0] });
  expect(plan.status).toBe(200);
  const requestId = plan.body.request.id as string;
  const commit = () => request(app).post(`/maturity/requests/${requestId}/commit-reinvestment`).set(authHeaderFor(m.user.id)).send({ disclaimerAccepted: true, professionalDeclarationAccepted: true });
  return { m, pkg, commit };
}

describe("reinvestedFromInvestmentId and reinvestedIntoInvestmentId on the investor's investment", () => {
  it("are null on an ordinary investment, and on a matured one until a reinvestment is started", async () => {
    const { m } = await reinvestmentStarted();
    const body = (await getOne(m.user.id, m.investment.id)).body.investment;
    expect(body).toMatchObject({ reinvestedFromInvestmentId: null, reinvestedIntoInvestmentId: null });
    expect((await getList(m.user.id)).body.investments[0]).toMatchObject({ reinvestedFromInvestmentId: null, reinvestedIntoInvestmentId: null });
  });

  it("point at each other once the reinvestment is started: the new one names its source, the matured one names the new", async () => {
    const { m, commit } = await reinvestmentStarted();
    const started = await commit();
    expect(started.status).toBe(201);
    // The response that starts it already carries the link.
    expect(started.body.investment).toMatchObject({ reinvestedFromInvestmentId: m.investment.id, reinvestedIntoInvestmentId: null });
    const newId = started.body.investment.id as string;

    expect((await getOne(m.user.id, newId)).body.investment).toMatchObject({ reinvestedFromInvestmentId: m.investment.id, reinvestedIntoInvestmentId: null });
    expect((await getOne(m.user.id, m.investment.id)).body.investment).toMatchObject({ reinvestedFromInvestmentId: null, reinvestedIntoInvestmentId: newId });

    const list = (await getList(m.user.id)).body.investments as { id: string; reinvestedFromInvestmentId: string | null; reinvestedIntoInvestmentId: string | null }[];
    expect(list.find((i) => i.id === m.investment.id)).toMatchObject({ reinvestedFromInvestmentId: null, reinvestedIntoInvestmentId: newId });
    expect(list.find((i) => i.id === newId)).toMatchObject({ reinvestedFromInvestmentId: m.investment.id, reinvestedIntoInvestmentId: null });
  });

  it("a cancelled reinvestment draft no longer counts as where the money went", async () => {
    const { m, commit } = await reinvestmentStarted();
    const newId = (await commit()).body.investment.id as string;
    await prisma.investment.update({ where: { id: newId }, data: { status: "cancelled" } });
    expect((await getOne(m.user.id, m.investment.id)).body.investment.reinvestedIntoInvestmentId).toBeNull();
  });

  it("belong to their owner: another investor gets a 404 for either investment, and their own list shows neither", async () => {
    const { m, commit } = await reinvestmentStarted();
    const newId = (await commit()).body.investment.id as string;
    const other = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    for (const id of [m.investment.id, newId]) expect((await getOne(other.user.id, id)).status).toBe(404);
    expect((await getList(other.user.id)).body.investments).toEqual([]);
    expect((await request(app).get(`/investments/${m.investment.id}`)).status).toBe(401);
  });

  it("never name an investment of someone else, even if a record claims to come from this one", async () => {
    const m = await settledInvestment({ scenario: "none" });
    const stranger = await createApprovedInvestor({ fullName: "Bola Adeyemi" });
    const { pkg } = await createReturnsPackage({ name: "Stranger's package" });
    const theirs = await createTestInvestment({ investorId: stranger.investorProfile.id, packageId: pkg.id, principal: "50000.00", status: "draft" });
    await prisma.investment.update({ where: { id: theirs.id }, data: { reinvestedFromInvestmentId: m.investment.id } });
    expect((await getOne(m.user.id, m.investment.id)).body.investment.reinvestedIntoInvestmentId).toBeNull();
    expect(JSON.stringify((await getList(m.user.id)).body)).not.toContain(theirs.id);
  });
});
