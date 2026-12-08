import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { expectNothingSensitive } from "../helpers/reportScan";
import { approvedWithdrawal, sendQueued, settledInvestment, withdrawalApi, withdrawalSettlement } from "../factories/maturity";
import { figure, madeReport, sheetRows, thisMonth, workbookOf } from "../factories/reports";

// The withdrawal report (Slice 7.6): held against the ledger, the open ones as they stand when read, the settlements made; no bank detail, no note.

const headers = (wb: Awaited<ReturnType<typeof workbookOf>>, name: string) => (wb.getWorksheet(name)!.getRow(1).values as unknown[]).slice(1);

describe("the withdrawal report", () => {
  it("counts what was paid and ties it to the ledger, lists the open ones with who held them, and the settlements; nothing sensitive", async () => {
    const paidOne = await settledInvestment({ fullName: "Amara Okafor", principal: "100000.00" });
    const heldOne = await settledInvestment({ fullName: "Bola Adeyemi", principal: "60000.00" });
    const { withdrawal: w1 } = await approvedWithdrawal(paidOne);
    const { withdrawal: w2 } = await approvedWithdrawal(heldOne);
    const note = "Waiting for the signed paperwork from the lawyer";
    expect((await withdrawalApi.hold(heldOne.maker, w2.id, note, "documents_needed")).status).toBe(200);
    await sendQueued();
    expect((await withdrawalSettlement(w1.id, "payout.transfer.paid")).status).toBe(200);
    const paid = await prisma.withdrawal.findUniqueOrThrow({ where: { id: w1.id } });
    expect(paid.status).toBe("paid");

    const { id } = await madeReport({ kind: "withdrawal", month: thisMonth() });
    const wb = await workbookOf(id);
    expect(wb.worksheets.map((s) => s.name)).toEqual(["Summary", "Paid", "Open", "Settlements"]);
    expect(headers(wb, "Paid")).toEqual(["Withdrawal", "Investor", "RFID", "Investment", "Package", "Maturity or early exit", "Profit or principal", "Amount", "Requested on", "Approved on", "Paid on"]);
    expect(headers(wb, "Open")).toEqual(["Withdrawal", "Investor", "RFID", "Investment", "Package", "Maturity or early exit", "Profit or principal", "Amount", "Requested on", "Approved on", "Status now", "Hold reason", "Reason the investor sees", "Held since", "Held by", "Returned by the bank on"]);
    expect(headers(wb, "Settlements")).toEqual(["Investor", "RFID", "Investment", "Package", "Maturity or early exit", "Settled on", "Principal unlocked", "Advance deducted", "Exit deductions", "Exit deductions by category", "Amount due", "Withdrawn so far", "Reinvested"]);

    const amount = Number(paid.amount);
    expect(figure(wb, "Summary", "Withdrawals paid in the period")).toBe(amount);
    expect(figure(wb, "Summary", "The same withdrawals per the ledger (debit to pending withdrawal)")).toBe(amount);
    expect(figure(wb, "Summary", "Withdrawals approved in the period", "Count")).toBe(2);
    expect(figure(wb, "Summary", "Of those, held when this report was read", "Count")).toBe(1);
    expect(figure(wb, "Summary", "Settlements made in the period: amount due", "Count")).toBe(2);

    const paidRows = sheetRows(wb, "Paid");
    expect(paidRows).toHaveLength(1);
    expect(paidRows[0]).toMatchObject({ Investor: "Amara Okafor", Investment: paidOne.investment.internalRef, "Maturity or early exit": "Maturity", "Profit or principal": "Principal" });
    const open = sheetRows(wb, "Open");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ Investor: "Bola Adeyemi", "Status now": "Held", "Hold reason": "Admin hold", "Reason the investor sees": "Documents needed" });
    expect(open[0]["Held by"]).toBeTruthy();
    const settlements = sheetRows(wb, "Settlements");
    expect(Number(settlements.find((r) => r.Investor === "Amara Okafor")!["Withdrawn so far"])).toBe(amount);
    expect(Number(settlements.find((r) => r.Investor === "Bola Adeyemi")!["Withdrawn so far"])).toBe(0);

    const bank = (await prisma.investingAccount.findFirstOrThrow({ where: { investorId: paidOne.investorProfile.id } })).bankDetails as { iban?: string; accountNumber?: string };
    const profile = await prisma.investorProfile.findUniqueOrThrow({ where: { id: paidOne.investorProfile.id }, include: { user: true } });
    await expectNothingSensitive(id, [note, bank.iban, bank.accountNumber, profile.user.email, profile.phone, heldOne.maker.user.email]);

    // Another month has none of it.
    const other = await madeReport({ kind: "withdrawal", from: "2026-01-01", to: "2026-01-31" });
    const ow = await workbookOf(other.id);
    expect(figure(ow, "Summary", "Withdrawals paid in the period")).toBe(0);
    expect(sheetRows(ow, "Settlements")).toHaveLength(0);
  });
});
