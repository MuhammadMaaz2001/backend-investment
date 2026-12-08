import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// PERMANENT GUARD — do not delete or weaken. An investment's status is written in exactly one place,
// src/investments/events.ts's transitionInvestment, which records the investment_events row in the
// same transaction and reads the "from" status under the row lock. Any other write of
// `investments.status` would change an investment with no event behind it. This scans every source
// file, the same way the ledger single-writer guard does for ledger postings.

const SRC = path.resolve(__dirname, "../../src");
const HELPER = path.join(SRC, "investments", "events.ts");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "generated" ? [] : sourceFiles(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

/** The text from `open` (a bracket) to its matching closer. */
function balancedText(source: string, open: number): string {
  const opener = source[open];
  const closer = opener === "(" ? ")" : "}";
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === opener) depth += 1;
    else if (source[i] === closer) {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return source.slice(open);
}

/** The `data: { ... }` object of a write call — the columns it sets. A `status` in the WHERE filter is not a write. */
function dataText(callArgs: string): string {
  const match = /data\s*:\s*\{/.exec(callArgs);
  return match ? balancedText(callArgs, match.index + match[0].length - 1) : "";
}

const WRITE_CALL = /\.investment\.(update|updateMany|updateManyAndReturn|upsert|create|createMany|createManyAndReturn)\(/g;
const RAW_STATUS_WRITE = /UPDATE\s+"?investments"?\s+SET[^;`]*\bstatus\b/i;

export function findStatusWrites(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(WRITE_CALL)) {
    const args = balancedText(source, match.index! + match[0].length - 1);
    if (!/\bstatus\b/.test(dataText(args))) continue;
    // A new investment starts as a draft; that is fine only when its "created" event is written in the same file's transaction.
    if (match[1] === "create" && source.includes("recordInvestmentCreated(")) continue;
    found.push(`.investment.${match[1]}(...) writes status`);
  }
  if (RAW_STATUS_WRITE.test(source)) found.push("raw SQL updates investments.status");
  return found;
}

describe("investment status writes — only through transitionInvestment", () => {
  it("no source file writes investments.status outside src/investments/events.ts", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      if (file === HELPER) continue;
      for (const finding of findStatusWrites(readFileSync(file, "utf8"))) offenders.push(`${path.relative(SRC, file)}: ${finding}`);
    }
    expect(offenders).toEqual([]);
  });

  it("the scanner would catch a violation (it is not vacuous)", () => {
    expect(findStatusWrites(`await tx.investment.update({ where: { id }, data: { status: "active" } });`)).toHaveLength(1);
    expect(findStatusWrites(`await prisma.investment.updateMany({ where: { id }, data: { amountReceived: x, status: "cancelled" } })`)).toHaveLength(1);
    expect(findStatusWrites("await tx.$queryRaw`UPDATE investments SET status = 'active' WHERE id = ${id}`")).toHaveLength(1);
    expect(findStatusWrites(`await tx.investment.create({ data: { status: "draft" } });`)).toHaveLength(1);
  });

  it("the scanner leaves alone writes that do not touch status, and a create whose event is recorded", () => {
    expect(findStatusWrites(`await tx.investment.update({ where: { id }, data: { amountReceived } });`)).toEqual([]);
    expect(findStatusWrites(`await tx.investment.updateMany({ where: { id, status: "draft" }, data: { paymentSentAt: now } });`)).toEqual([]); // status only in the filter
    expect(findStatusWrites(`const c = await tx.investment.create({ data: { status: "draft" } }); await recordInvestmentCreated(tx, c, actor);`)).toEqual([]);
  });

  it("the helper is actually used by the status-changing code", () => {
    const users = sourceFiles(SRC).filter((f) => f !== HELPER && readFileSync(f, "utf8").includes("transitionInvestment("));
    expect(users.map((f) => path.relative(SRC, f).replace(/\\/g, "/")).sort()).toEqual(
      ["accountClosure/adminService.ts", "esign/service.ts", "investments/activation.ts", "investments/cancel.ts", "investments/service.ts", "maturity/closeOut.ts", "maturity/earlyExit.ts", "maturity/job.ts", "payments/detach.ts", "pools/funding.ts", "pools/membership.ts", "refunds/service.ts"].sort(),
    );
  });
});
