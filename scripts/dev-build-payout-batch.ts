/**
 * Dev-only: builds payout lines into the draft batch AS OF a day you choose, because with real dates nothing in
 * the dev database is due before a calendar period has ended. This is the only place a payout clock override
 * exists; no API takes a date.
 *
 * Usage:
 *   npm run dev:build-payout-batch -- --as-of 2027-01-01
 *
 * It runs exactly the build the daily job runs (payouts/builder.ts), as of that day, and prints what it built.
 * It raises and approves NOTHING: raise the draft batch as one admin and approve it as another through the
 * API (or admin-web), and settle the sandbox transfer with `npm run dev:simulate-transfer`.
 *
 * With --publish-covering-period it also makes the profit period that covers the investment's first payout, since a
 * period can only be raised after its end date and so nothing is payable on real dates:
 *   npm run dev:build-payout-batch -- --publish-covering-period --investment BX-100029 --rate 28 --as-of 2027-01-01 [--dry-run]
 * The real create -> raise (seed-finance-admin) -> approve (seed-admin) -> accrue -> build runs, with only the
 * period-end check's "today" answering the as-of day inside this process (scripts/lib/publishCoveringPeriod.ts).
 * A period belongs to a package: it accrues EVERY investment of the package active in it. --dry-run writes nothing
 * and prints them; the real run refuses unless exactly the one investment named would get a payout line.
 *
 * Guarded (scripts/lib/buildPayoutBatchAsOf.ts): refuses unless NODE_ENV is not production, DATABASE_URL is the
 * local dev database and AIRWALLEX_BASE_URL is an Airwallex sandbox host. It never prints credentials.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertPayoutBuildAsOfAllowed, parseAsOf } from "./lib/buildPayoutBatchAsOf";

async function coveringPeriod() {
  const { parseCoveringArgs, planCoveringPeriod, publishCoveringPeriodAndBuild, closeConnections } = await import("./lib/publishCoveringPeriod");
  const args = parseCoveringArgs(process.argv.slice(2), parseAsOf);
  try {
    const plan = await planCoveringPeriod(args);
    console.log(`Package ${plan.packageName}: new period ${plan.periodStart} to ${plan.periodEnd}, ${plan.rate}% a year gross, investor share ${plan.investorSharePct}%.`);
    console.log(`Raised by ${plan.maker.email} (${plan.maker.roles.join(", ")}), approved by ${plan.checker.email} (${plan.checker.roles.join(", ")}). Build as of ${args.asOf.toISOString().slice(0, 10)}.`);
    console.log("Existing live periods:", JSON.stringify(plan.earlierPeriods));
    console.table(plan.rows);
    console.log(`Would get a payout line: ${plan.wouldGetLine.join(", ") || "none"}`);
    if (plan.problems.length > 0) console.log(["PROBLEMS:", ...plan.problems].join(" | "));
    if (args.dryRun) {
      console.log(plan.problems.length > 0 ? "Dry run: the real run would refuse. Nothing was written." : "Dry run: nothing was written.");
      return;
    }
    const result = await publishCoveringPeriodAndBuild(args, plan);
    console.log(JSON.stringify(result, null, 2));
    console.log(result.batchId ? `Draft batch ${result.batchReference} (${result.batchId}). Raise it, then approve it as a different admin.` : "No draft batch was built.");
  } finally {
    await closeConnections();
  }
}

async function main() {
  assertPayoutBuildAsOfAllowed(process.env);
  if (process.argv.includes("--publish-covering-period")) return coveringPeriod();
  const today = parseAsOf(process.argv.slice(2));
  const { buildPayoutBatch } = await import("../src/payouts/builder");
  const { prisma } = await import("../src/lib/prisma");
  console.log(`Building payout lines as of ${today.toISOString().slice(0, 10)} (development database only).`);
  const result = await buildPayoutBatch({ source: "manual", actorId: null, today });
  console.log(JSON.stringify(result, null, 2));
  if (result.batchId) {
    const lines = await prisma.payout.findMany({ where: { batchId: result.batchId }, select: { id: true, status: true, heldReason: true, netAmount: true, investment: { select: { internalRef: true } } }, orderBy: { id: "asc" } });
    for (const l of lines) console.log(`  ${l.investment.internalRef}  ${l.status}${l.heldReason ? ` (${l.heldReason})` : ""}  ${l.netAmount.toFixed(2)} USD  line ${l.id}`);
    console.log(`Draft batch ${result.batchReference} (${result.batchId}). Raise it, then approve it as a different admin.`);
  } else {
    console.log("Nothing was due, so there is no draft batch.");
  }
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
