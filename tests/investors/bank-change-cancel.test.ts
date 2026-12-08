import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { assertNoPendingBankChange } from "../../src/investors/bank/changes";
import { createAdmin, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { GB_BANK_DETAILS, createValidatedAccount, gbChangeBody, lastConfirmationCode } from "../factories/bank";

// An investor can withdraw their own waiting bank-details change. Only the investor it belongs to, only
// while it is still waiting; it ends as `cancelled`, applies nothing, and no longer holds up signing.
// Only a change to details that already exist waits for a code, so each investor here has saved details.

async function newInvestor(fullName = "Amara Okafor") {
  const { user, investorProfile } = await createUser({ fullName });
  await createValidatedAccount(investorProfile.id, fullName);
  return { user, investorProfile, headers: authHeaderFor(user.id, { roles: ["investor"] }) };
}
type Investor = Awaited<ReturnType<typeof newInvestor>>;

const changedBody = (who: Investor) => gbChangeBody(who.investorProfile.fullName, { bankDetails: { ...GB_BANK_DETAILS, bankName: "Changed Bank" } });
const savedBankName = async (who: Investor) => ((await prisma.investingAccount.findFirstOrThrow({ where: { investorId: who.investorProfile.id } })).bankDetails as { bankName: string }).bankName;
const submit = (who: Investor, body: Record<string, unknown> = changedBody(who)) => request(app).post("/investors/me/bank-account/changes").set(who.headers).send(body);
const cancel = (who: { headers: Record<string, string> }, changeId: string) => request(app).post(`/investors/me/bank-account/changes/${changeId}/cancel`).set(who.headers);
const rowOf = (changeId: string) => prisma.investingAccountPendingChange.findUniqueOrThrow({ where: { id: changeId } });

describe("cancelling a pending bank-details change", () => {
  it("the owner cancels their waiting change: it ends cancelled, holds nothing and applies nothing", async () => {
    const who = await newInvestor();
    const changeId = (await submit(who)).body.outcome.change.id as string;
    const code = lastConfirmationCode(who.user.email);

    const res = await cancel(who, changeId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ change: { id: changeId, status: "cancelled" } });

    const row = await rowOf(changeId);
    expect(row.status).toBe("cancelled");
    expect(row.proposed).toEqual({}); // what it held is dropped
    expect(row.resolvedAt).not.toBeNull();
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);
    expect(await prisma.investingAccountChange.count()).toBe(0);

    // The code no longer does anything, and the account endpoint no longer shows a change waiting.
    const confirm = await request(app).post(`/investors/me/bank-account/changes/${changeId}/confirm`).set(who.headers).send({ code });
    expect(confirm.status).toBe(409);
    expect(confirm.body.error.message).toMatch(/cancelled/);
    expect(await savedBankName(who)).toBe(GB_BANK_DETAILS.bankName);
    const own = await request(app).get("/investors/me/bank-account").set(who.headers);
    expect(own.body.pendingChange).toBeNull();

    // The decision is on the audit trail, with who and what — never the details.
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "investor_bank_change_cancelled", entityId: changeId } });
    expect(audit.actor).toBe(who.user.id);
    expect(audit.details ?? "").not.toContain("GB29");
  });

  it("signing is no longer held up by it, and a new change can be made straight away", async () => {
    const who = await newInvestor();
    const changeId = (await submit(who)).body.outcome.change.id as string;
    await expect(assertNoPendingBankChange(who.investorProfile.id)).rejects.toMatchObject({ statusCode: 409 });

    await cancel(who, changeId).expect(200);
    await expect(assertNoPendingBankChange(who.investorProfile.id)).resolves.toBeUndefined();

    const again = await submit(who);
    expect(again.status).toBe(202);
    expect(again.body.outcome.change.id).not.toBe(changeId);
  });

  it("another investor's change is a 404, and is left waiting", async () => {
    const owner = await newInvestor("Amara Okafor");
    const stranger = await newInvestor("Bola Adeyemi");
    const changeId = (await submit(owner)).body.outcome.change.id as string;

    const res = await cancel(stranger, changeId);
    expect(res.status).toBe(404);
    expect((await rowOf(changeId)).status).toBe("pending");
    expect((await request(app).get("/investors/me/bank-account").set(owner.headers)).body.pendingChange.id).toBe(changeId);
  });

  it("is for investors only: an admin is refused, and an unknown id is a 404", async () => {
    const owner = await newInvestor();
    const changeId = (await submit(owner)).body.outcome.change.id as string;
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const adminRes = await cancel({ headers: authHeaderFor(admin.id, { roles: ["admin"] }) }, changeId);
    expect(adminRes.status).toBe(403);
    expect((await rowOf(changeId)).status).toBe("pending");

    const missing = await cancel(owner, "6f1f2f8e-0000-4000-8000-000000000000");
    expect(missing.status).toBe(404);
    await request(app).post(`/investors/me/bank-account/changes/${changeId}/cancel`).expect(401);
    await cancel(owner, "not-a-uuid").expect(422);
  });

  it("only a change that is still waiting can be cancelled", async () => {
    const who = await newInvestor();

    // confirmed
    const confirmed = (await submit(who)).body.outcome.change.id as string;
    await request(app).post(`/investors/me/bank-account/changes/${confirmed}/confirm`).set(who.headers).send({ code: lastConfirmationCode(who.user.email) }).expect(200);
    const afterConfirm = await cancel(who, confirmed);
    expect(afterConfirm.status).toBe(409);
    expect(afterConfirm.body.error.message).toMatch(/already been confirmed/);
    expect((await rowOf(confirmed)).status).toBe("confirmed");
    expect(await savedBankName(who)).toBe("Changed Bank"); // what was confirmed stays

    // replaced by a newer one
    const changed = gbChangeBody("Amara Okafor", { accountAddress: { street: "9 New Street", city: "London", postcode: "E1 1AA", country: "GB" } });
    const first = (await submit(who, changed)).body.outcome.change.id as string;
    const second = (await submit(who, gbChangeBody("Amara Okafor", { accountAddress: { street: "10 Newer Street", city: "London", postcode: "E1 1AA", country: "GB" } }))).body.outcome.change.id as string;
    const superseded = await cancel(who, first);
    expect(superseded.status).toBe(409);
    expect(superseded.body.error.message).toMatch(/replaced/);
    expect((await rowOf(second)).status).toBe("pending");

    // cancelled twice
    await cancel(who, second).expect(200);
    const twice = await cancel(who, second);
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toMatch(/already cancelled/);

    // expired
    const third = (await submit(who, gbChangeBody("Amara Okafor", { accountAddress: { street: "11 Latest Street", city: "London", postcode: "E1 1AA", country: "GB" } }))).body.outcome.change.id as string;
    await prisma.investingAccountPendingChange.update({ where: { id: third }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const expired = await cancel(who, third);
    expect(expired.status).toBe(409);
    expect(expired.body.error.message).toMatch(/expired/);
    expect((await rowOf(third)).status).toBe("expired");
  });
});
