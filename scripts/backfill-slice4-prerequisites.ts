/**
 * One-off, idempotent, dev-database-guarded: links every existing investment to its investor's
 * investing account (only where the investor has exactly one — nothing is guessed) and gives an RFID to
 * every investor who already has an activated investment, in order of first activation. Prints what it
 * did and everything it could not or should not settle on its own; it corrects nothing.
 *
 * Usage: npm run db:backfill-slice4
 */
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

async function main() {
  assertLocalDatabaseUrl(process.env.DATABASE_URL);
  const { backfillInvestingAccountLinks } = await import("../src/investments/investingAccountLink");
  const { backfillInvestorRfids } = await import("../src/investors/rfid");

  const links = await backfillInvestingAccountLinks();
  console.log("\n=== Investing account links ===");
  console.log(`linked now: ${links.linked}   already linked: ${links.alreadyLinked}   left unresolved: ${links.unresolved.length}`);
  for (const u of links.unresolved) {
    console.log(`  UNRESOLVED ${u.internalRef} (investor ${u.investorId}): ${u.reason === "no_account" ? "no investing account" : "several investing accounts, none chosen"}`);
  }
  for (const r of links.review) console.log(`  REVIEW ${r.internalRef} [${r.status}]: ${r.notes.join(" ")}`);

  const rfids = await backfillInvestorRfids();
  console.log("\n=== Investor RFIDs (in order of first activation) ===");
  if (rfids.length === 0) console.log("  none to assign");
  for (const r of rfids) console.log(`  investor ${r.investorId} -> ${r.rfid}`);
  console.log("");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
