import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setDirectDailyCapForTests } from "../../src/approvals/directAction";
import { prisma } from "../../src/lib/prisma";
import { approveRequest, categoryBalance, createAdminWith, raiseCorrection, scenario, uploadedDocument } from "../factories/ledgerCorrections";

// The super admin's daily ceiling (SUPER_ADMIN_DIRECT_DAILY_CAP_USD, off in the shipped constants) counts the corrections they raise or approve alone.
// Here the ceiling in force (approvals/directAction.ts `setDirectDailyCapForTests`) is set to 100.00 for the whole file and put back afterwards.

beforeAll(() => {
  setDirectDailyCapForTests("100.00");
});
afterAll(() => {
  setDirectDailyCapForTests();
});

const posted = () => prisma.ledgerTransaction.count({ where: { type: "ledger_correction" } });

describe("the super admin's daily ceiling, set to 100.00", () => {
  it("counts each direct correction toward it: 60 and 40 fit, then nothing more; a refused one writes nothing", async () => {
    const s = await scenario({ first: "1000.00", second: "10.00" });
    const sup = await createAdminWith(["super_admin"]);
    const raise = async (amount: string) => raiseCorrection(sup, await s.body({ amount, document: await uploadedDocument(sup) }));

    expect((await raise("60.00")).status).toBe(201);
    const over = await raise("50.00");
    expect(over.status).toBe(403);
    expect(over.body.error.message).toMatch(/daily limit/);
    // Refused whole: no row, no request, no entries, no audit trail for a correction that was never made.
    expect(await prisma.ledgerCorrection.count()).toBe(1);
    expect(await prisma.approvalRequest.count()).toBe(1);
    expect(await posted()).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "ledger_correction_raised" } })).toBe(1);
    expect(await categoryBalance(s.from.id)).toBe("940");

    expect((await raise("40.00")).status).toBe(201); // exactly the ceiling
    expect((await raise("0.01")).status).toBe(403);
    expect(await posted()).toBe(2);
    expect(await categoryBalance(s.from.id)).toBe("900");
  });

  it("counts a waiting correction the super admin approves alone; a second person's approval is not limited", async () => {
    const s = await scenario({ first: "1000.00", second: "10.00" });
    const sup = await createAdminWith(["super_admin"]);
    const big = await raiseCorrection(s.maker, await s.body({ amount: "300.00" }));
    const small = await raiseCorrection(s.maker, await s.body({ amount: "70.00" }));

    const tooBig = await approveRequest(sup, big.body.approvalRequest.id);
    expect(tooBig.status).toBe(403);
    expect(await posted()).toBe(0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: big.body.approvalRequest.id } })).status).toBe("pending");
    expect((await approveRequest(sup, small.body.approvalRequest.id)).status).toBe(200);
    expect(await posted()).toBe(1);

    // The same 300 with a second administrator is a normal approval: the ceiling is only for the super admin acting alone.
    expect((await approveRequest(s.checker, big.body.approvalRequest.id)).status).toBe(200);
    expect(await posted()).toBe(2);
    expect(await categoryBalance(s.from.id)).toBe("630");
  });
});
