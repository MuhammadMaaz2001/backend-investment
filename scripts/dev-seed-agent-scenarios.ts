/**
 * Dev-only: gives the development database an agent (seed-agent@example.local) and the throwaway investors they brought in, one at each pipeline stage
 * (lead, KYC in progress, KYC approved, committed, funded, active), an active $300,000 investment whose commission is built into the draft commission
 * batch, and an investment that ended early inside its clawback period so its commission was taken back. Then: an investor whose KYC was rejected
 * and one whose account was closed; a commission paid and then taken back, so the agent owes it back; a payment an admin held with a reason for the
 * agent; the agent's notes (overdue, due today, upcoming, done); and a second agent, seed-agent-2@example.local, lapsed with a reason. All through
 * the real services. See scripts/lib/agentScenarios.ts for exactly what is built.
 *
 * Usage:
 *   npm run dev:seed-agent-scenarios [-- --build-draft-anyway]
 *
 * Needs: the dev seed accounts (npm run dev:seed-test-accounts), the active agreement template (npm run dev:esign-template), the reference data
 * (npm run db:seed), DEV_SEED_PASSWORD and DEV_SEED_TOTP_SECRET (the same values the seed accounts were made with), and the local Postgres, Redis and
 * MinIO. Refuses unless NODE_ENV is exactly "development" and DATABASE_URL is the local dev database. Re-running builds only what is missing. Prints
 * no secret. Accounts with audit history are removed with `cleanup-test-accounts --keep-audit-history`.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { readSeedSecrets } from "./lib/devSeedGuard";
import { AGENT_SEED_2_EMAIL, AGENT_SEED_EMAIL, assertAgentSeedAllowed } from "./lib/agentScenarios";

async function main() {
  assertAgentSeedAllowed(process.env);
  const secrets = readSeedSecrets(process.env);
  const buildDraftAnyway = process.argv.includes("--build-draft-anyway");

  // Loaded only after the guard has passed, so a refused run never opens a connection.
  const { seedAgentScenarios } = await import("./lib/agentScenarios");
  const { closeConnections } = await import("./lib/publishCoveringPeriod");
  try {
    const report = await seedAgentScenarios({ secrets, buildDraftAnyway, log: (line) => console.log(line) });
    console.log("\n=== Agent scenarios (development) ===");
    console.log(`Commission tiers: ${report.tiers === "created" ? "none existed, wrote the five defaults" : "already there, left as they are"}`);
    const a = report.agent;
    console.log(`Agent: ${a.outcome} ${AGENT_SEED_EMAIL}  code ${a.code}  licence to ${a.licenceExpiresOn ?? "-"}  bank: ${a.bank}`);
    for (const r of [...report.investors, ...report.extras]) {
      console.log(
        `${r.investment.padEnd(15)} ${r.key.padEnd(16)} ${r.email.padEnd(44)} ${(r.internalRef ?? "-").padEnd(10)} ${(r.principal ?? "-").padStart(11)}  ${(r.status ?? "-").padEnd(17)} stage ${r.stage}, account ${r.account}${r.note ? `  - ${r.note}` : ""}`,
      );
    }
    for (const c of report.commissions) console.log(`Commission (${c.key}): ${c.internalRef} ${c.amount} ${c.status}${c.inDraftBatch ? ", in the draft batch" : ""}`);
    const d = report.draft;
    console.log(`Draft commission batch: ${d.outcome}${d.reference ? ` ${d.reference}` : ""}${d.note ? `  - ${d.note}` : ""}`);
    const debt = report.debt;
    console.log(`Owed back: ${debt.outcome}${debt.amount ? ` ${debt.amount} (${debt.status})` : ""}${debt.note ? `  - ${debt.note}` : ""}`);
    const held = report.heldPayment;
    console.log(`Held payment: ${held.outcome}${held.reference ? ` in ${held.reference}` : ""}${held.agentMessage ? `; the agent reads: "${held.agentMessage}"` : ""}${held.note ? `  - ${held.note}` : ""}`);
    for (const n of report.notes) console.log(`Note (${n.key}): ${n.outcome}, reminder ${n.remindOn ?? "-"}${n.done ? ", done" : ""}`);
    const b = report.secondAgent;
    console.log(`Second agent: ${b.outcome} ${AGENT_SEED_2_EMAIL}  code ${b.code}  ${b.lapsed ? `lapsed (${b.reason})` : "not lapsed"}${b.note ? `  - ${b.note}` : ""}`);
    console.log("\nThe agents' password is the DEV_SEED_PASSWORD you supplied (agents use no authenticator); it is not shown here.\n");
  } finally {
    await closeConnections();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
