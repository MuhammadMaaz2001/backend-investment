import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import type { InvestmentStatus, KycProfileStatus } from "../../src/generated/prisma/client";
import { derivePipeline } from "../../src/agents/pipeline";
import { createApprovedInvestor, createUser } from "../factories/users";
import { createTestInvestment } from "../factories/investments";
import { createReturnsPackage } from "../factories/returns";
import { agentApi, agentInvestorScenario, createAgent, seedTiers } from "../factories/agents";
import { checker, maker, payBatch } from "../factories/agents";

// What an agent sees: their own book and their own commission, name / country / stage only, and strict ownership (a foreign id is a 404).

beforeEach(async () => {
  await seedTiers();
});

describe("the pipeline stage", () => {
  const stage = (kycStatus: KycProfileStatus | null, investmentStatuses: InvestmentStatus[] = [], userStatus = "active") => derivePipeline({ kycStatus, userStatus, investmentStatuses });

  it("is derived from the KYC case and the investments, the highest reached", () => {
    expect(stage(null).stage).toBe("lead");
    for (const s of ["draft", "submitted", "under_review", "more_info_requested"] as const) expect(stage(s).stage).toBe("kyc_in_progress");
    expect(stage("approved").stage).toBe("kyc_approved");
    expect(stage("approved", ["draft"]).stage).toBe("kyc_approved"); // a draft investment is still "KYC approved"
    expect(stage("approved", ["docs_signed"]).stage).toBe("committed"); // signed = committed
    expect(stage("approved", ["pending_funding"]).stage).toBe("committed");
    for (const s of ["funding_received", "funding_shortfall", "pending_approval"] as const) expect(stage("approved", [s]).stage).toBe("funded");
    for (const s of ["active", "matured", "withdrawn"] as const) expect(stage("approved", [s]).stage).toBe("active");
    expect(stage("approved", ["draft", "docs_signed", "active"]).stage).toBe("active");
    // Cancelled and reversed investments count for nothing.
    expect(stage("approved", ["cancelled", "funding_reversed"]).stage).toBe("kyc_approved");
  });

  it("a rejected KYC case and a closed account are flags, not stages", () => {
    expect(stage("rejected")).toEqual({ stage: "kyc_in_progress", flags: { kycRejected: true, accountClosed: false } });
    expect(stage("approved", ["active"], "closed")).toEqual({ stage: "active", flags: { kycRejected: false, accountClosed: true } });
  });
});

describe("the agent's own book", () => {
  async function bookOf(agent: Awaited<ReturnType<typeof createAgent>>) {
    const { pkg } = await createReturnsPackage();
    const link = (id: string) => prisma.investorProfile.update({ where: { id }, data: { referredByAgentId: agent.agent.id } });
    const make = async (name: string, kyc: KycProfileStatus | null, investment?: InvestmentStatus, userStatus?: "closed") => {
      const inv = kyc === null ? await createUser({ fullName: name }) : await createApprovedInvestor({ fullName: name });
      if (kyc !== null && kyc !== "approved") await prisma.kycProfile.update({ where: { investorId: inv.investorProfile.id }, data: { status: kyc } });
      if (investment) await createTestInvestment({ investorId: inv.investorProfile.id, packageId: pkg.id, principal: "60000.00", status: investment });
      if (userStatus) await prisma.user.update({ where: { id: inv.user.id }, data: { status: userStatus } });
      await link(inv.investorProfile.id);
      return inv;
    };
    return {
      lead: await make("Lena Lead", null),
      progress: await make("Kim Progress", "submitted"),
      rejected: await make("Rhea Rejected", "rejected"),
      approved: await make("Ada Approved", "approved", "draft"),
      committed: await make("Cora Committed", "approved", "docs_signed"),
      funded: await make("Faye Funded", "approved", "funding_received"),
      active: await make("Alma Active", "approved", "active"),
      closed: await make("Cleo Closed", "approved", "active", "closed"),
    };
  }

  it("lists only the agent's own investors, each with a stage and the two flags, and nothing else about them", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const book = await bookOf(agent);
    await bookOf(other);

    const list = await agentApi(agent).get("/investors?pageSize=50");
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(8);
    const byName = Object.fromEntries(list.body.investors.map((i: { name: string }) => [i.name, i]));
    expect(byName["Lena Lead"]).toMatchObject({ stage: "lead", country: "US" });
    expect(byName["Kim Progress"].stage).toBe("kyc_in_progress");
    expect(byName["Rhea Rejected"]).toMatchObject({ stage: "kyc_in_progress", flags: { kycRejected: true, accountClosed: false } });
    expect(byName["Ada Approved"].stage).toBe("kyc_approved");
    expect(byName["Cora Committed"].stage).toBe("committed");
    expect(byName["Faye Funded"].stage).toBe("funded");
    expect(byName["Alma Active"].stage).toBe("active");
    expect(byName["Cleo Closed"]).toMatchObject({ stage: "active", flags: { kycRejected: false, accountClosed: true } });
    // Exactly these keys.
    for (const row of list.body.investors) expect(Object.keys(row).sort()).toEqual(["country", "flags", "id", "linkedSince", "name", "stage"]);

    const filtered = await agentApi(agent).get("/investors?stage=funded");
    expect(filtered.body.investors.map((i: { name: string }) => i.name)).toEqual(["Faye Funded"]);
    expect((await agentApi(agent).get("/investors?search=cora")).body.investors).toHaveLength(1);
    // A search by an investor's email finds nothing: only the name is searched.
    expect((await agentApi(agent).get(`/investors?search=${encodeURIComponent(book.lead.user.email.slice(0, 12))}`)).body.investors).toHaveLength(0);

    const board = await agentApi(agent).get("/pipeline");
    expect(board.body.stages.map((s: { stage: string; count: number }) => [s.stage, s.count])).toEqual([
      ["lead", 1],
      ["kyc_in_progress", 2],
      ["kyc_approved", 1],
      ["committed", 1],
      ["funded", 1],
      ["active", 2],
    ]);
  });

  it("shows the KYC country of residence, falling back to the sign-up country only while KYC has none", async () => {
    const agent = await createAgent();
    const make = async (name: string, signUp: string, kycResidence: string | null) => {
      const inv = await createApprovedInvestor({ fullName: name });
      await prisma.investorProfile.update({ where: { id: inv.investorProfile.id }, data: { referredByAgentId: agent.agent.id, country: signUp } });
      await prisma.kycProfile.update({ where: { investorId: inv.investorProfile.id }, data: { countryOfResidence: kycResidence, countryOfCitizenship: "KE", nationality: "KE" } });
      return inv.investorProfile.id;
    };
    const neverAsked = await make("Nia NeverAsked", "", "GB");
    await make("Mo Moved", "US", "AE");
    await make("Sam SignUpOnly", "PK", null);
    await make("Ola OldText", "", "United Kingdom"); // saved before countries were ISO codes
    await make("Nell Nothing", "", null);

    const expected = { "Nia NeverAsked": "GB", "Mo Moved": "AE", "Sam SignUpOnly": "PK", "Ola OldText": null, "Nell Nothing": null };
    const countries = (rows: { name: string; country: string | null }[]) => Object.fromEntries(rows.map((r) => [r.name, r.country]));

    const list = await agentApi(agent).get("/investors?pageSize=50");
    expect(countries(list.body.investors)).toEqual(expected);
    const board = await agentApi(agent).get("/pipeline");
    expect(countries(board.body.stages.flatMap((s: { investors: unknown[] }) => s.investors))).toEqual(expected);

    // The country and nothing else from the case: not the citizenship or the nationality.
    const one = await agentApi(agent).get(`/investors/${neverAsked}`);
    expect(one.body.investor).toMatchObject({ country: "GB" });
    expect(JSON.stringify([list.body, board.body, one.body])).not.toContain('"KE"');
  });

  it("another agent's investor is a 404, exactly like an id that does not exist", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const mine = await bookOf(agent);
    const theirs = await bookOf(other);
    expect((await agentApi(agent).get(`/investors/${mine.active.investorProfile.id}`)).status).toBe(200);
    const foreign = await agentApi(agent).get(`/investors/${theirs.active.investorProfile.id}`);
    const missing = await agentApi(agent).get("/investors/00000000-0000-4000-8000-000000000000");
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
  });
});

describe("commission and the dashboard", () => {
  it("shows the agent only their own commissions, with their status and history but no rate or capital, and the dashboard adds up", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const s = await agentInvestorScenario(agent);
    const so = await agentInvestorScenario(other);
    const first = await s.activate("250000.00");
    await s.activate("250000.00");
    await so.activate("250000.00");

    const list = await agentApi(agent).get("/commissions");
    expect(list.body.total).toBe(2);
    expect(list.body.commissions.map((c: { amount: string }) => c.amount).sort()).toEqual(["6250.00", "7500.00"]);
    const own = list.body.commissions.find((c: { amount: string }) => c.amount === "6250.00");
    expect(own).toMatchObject({ status: "accrued", clawbackReason: null });
    // Name, country and stage only: no rate, tier or the capital a commission was worked out on (pending the board).
    expect(Object.keys(own).sort()).toEqual(["amount", "clawbackReason", "clawedBackAt", "createdAt", "id", "investmentRef", "investor", "paidAt", "payableFrom", "status"]);

    const detail = await agentApi(agent).get(`/commissions/${own.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.history.map((h: { type: string }) => h.type)).toEqual(["accrued"]);
    const foreignId = (await prisma.commission.findFirstOrThrow({ where: { agentId: other.agent.id } })).id;
    expect((await agentApi(agent).get(`/commissions/${foreignId}`)).status).toBe(404);

    const dash = await agentApi(agent).get("/dashboard");
    expect(dash.body).toMatchObject({ investors: 1, owedBack: "0.00" });
    expect(Object.keys(dash.body).sort()).toEqual(["commission", "investors", "owedBack", "pipeline"]);
    expect(dash.body.commission).toMatchObject({ accrued: "13750.00", paid: "0.00", clawedBack: "0.00" });

    // After a payment, the same read says paid.
    await payBatch(await maker(), await checker());
    const after = await agentApi(agent).get("/dashboard");
    expect(after.body.commission).toMatchObject({ accrued: "0.00", approved: "13750.00" });
    void first;
  });

  it("an agent sees a clawed-back commission with its reason", async () => {
    const { earlyExit } = await import("../factories/agents");
    const agent = await createAgent();
    const s = await agentInvestorScenario(agent);
    const inv = await s.activate("250000.00");
    await earlyExit(inv.id);
    const row = (await agentApi(agent).get("/commissions?status=clawed_back")).body.commissions[0];
    expect(row.clawbackReason).toMatch(/ended early/);
    expect(row.clawedBackAt).not.toBeNull();
  });
});

describe("notes and reminders", () => {
  it("are the agent's own: created, changed, marked done, deleted; about one of their own investors only; never another agent's", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const s = await agentInvestorScenario(agent);
    const so = await agentInvestorScenario(other);

    const made = await agentApi(agent).post("/notes", { body: "Call about the paperwork", investorId: s.investor.investorProfile.id, remindOn: "2030-01-15" });
    expect(made.status).toBe(201);
    expect(made.body.note).toMatchObject({ body: "Call about the paperwork", remindOn: "2030-01-15", doneAt: null, investor: { name: "Amara Okafor" } });
    const id = made.body.note.id as string;
    expect((await agentApi(agent).post("/notes", { body: "About someone else", investorId: so.investor.investorProfile.id })).status).toBe(404);
    expect((await agentApi(agent).post("/notes", { body: "" })).status).toBe(422);
    expect((await agentApi(agent).post("/notes", { body: "x", extra: 1 })).status).toBe(422);

    expect((await agentApi(agent).patch(`/notes/${id}`, { done: true })).body.note.doneAt).not.toBeNull();
    expect((await agentApi(agent).get("/notes?open=true")).body.notes).toHaveLength(0);
    expect((await agentApi(agent).patch(`/notes/${id}`, { done: false, remindOn: null })).body.note).toMatchObject({ doneAt: null, remindOn: null });
    expect((await agentApi(agent).patch(`/notes/${id}`, {})).status).toBe(422);

    // The other agent can neither read, change nor delete it, and cannot tell it exists.
    expect((await agentApi(other).get("/notes")).body.notes).toHaveLength(0);
    expect((await agentApi(other).patch(`/notes/${id}`, { body: "mine now" })).status).toBe(404);
    expect((await agentApi(other).delete(`/notes/${id}`)).status).toBe(404);
    expect((await agentApi(agent).delete(`/notes/${id}`)).status).toBe(204);
    expect(await prisma.agentNote.count()).toBe(0);
  });

  it("filter by due (overdue, today, upcoming, against today in UTC; open notes only) and sort by reminder date", async () => {
    const agent = await createAgent();
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const api = agentApi(agent);
    const make = async (body: string, remindOn?: string) => (await api.post("/notes", { body, ...(remindOn ? { remindOn } : {}) })).body.note.id as string;
    const overdue = await make("Overdue", day(-3));
    const today = await make("Today", day(0));
    const upcoming = await make("Upcoming", day(5));
    const later = await make("Later", day(20));
    const noDate = await make("No reminder");
    const doneOverdue = await make("Done but overdue", day(-1));
    await api.patch(`/notes/${doneOverdue}`, { done: true });

    const ids = async (query: string) => ((await api.get(`/notes?${query}`)).body.notes as { id: string }[]).map((n) => n.id);
    expect(await ids("due=overdue")).toEqual([overdue]);
    expect(await ids("due=today")).toEqual([today]);
    expect((await ids("due=upcoming")).sort()).toEqual([upcoming, later].sort());
    // Soonest reminder first (a done note keeps its place by date), notes without a reminder last.
    expect(await ids("sort=remindOn")).toEqual([overdue, doneOverdue, today, upcoming, later, noDate]);
    expect(await ids("sort=remindOn&due=upcoming")).toEqual([upcoming, later]);
    expect((await api.get("/notes?due=soon")).status).toBe(422);
    expect((await api.get("/notes?sort=amount")).status).toBe(422);
  });
});

describe("the agent's bell", () => {
  it("lists the agent's own notices in plain words, with no amount, and nobody else's", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const s = await agentInvestorScenario(agent);
    await s.activate("250000.00");
    const bell = await request(app).get("/agent/notifications").set(agent.headers);
    expect(bell.status).toBe(200);
    const item = bell.body.items.find((i: { type: string }) => i.type === "agent.commission_recorded");
    expect(item).toMatchObject({ title: "Commission recorded", read: false });
    expect(JSON.stringify(item)).not.toMatch(/6250|250000/);
    expect((await request(app).get("/agent/notifications").set(other.headers)).body.items).toHaveLength(0);
    expect((await request(app).get("/notifications").set(agent.headers)).status).toBe(403);
    expect((await request(app).post(`/agent/notifications/${item.id}/read`).set(other.headers)).status).toBe(404);
    expect((await request(app).post(`/agent/notifications/${item.id}/read`).set(agent.headers)).status).toBe(200);
  });
});
