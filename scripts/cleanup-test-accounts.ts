/**
 * Dev-only cleanup for stuck, orphaned or scratch accounts (e.g. registered with an undeliverable
 * email domain like example.com, permanently stuck at email_verified=false — see CLAUDE.md's
 * "register 500 on mailer failure" incident — or a throwaway admin left behind by a test
 * session). Deletes exactly the accounts you name, and everything that references them, in
 * FK-safe order, inside a single $transaction (all-or-nothing).
 *
 * Usage — name each account by email or by id (repeat the flag for several); nothing is ever
 * deleted unless you name it:
 *   npx ts-node scripts/cleanup-test-accounts.ts --email a@example.com --email b@example.com
 *   npx ts-node scripts/cleanup-test-accounts.ts --id 7a4a0876-67a7-457e-9bd1-1a4e6ded9e6f
 *   npx ts-node scripts/cleanup-test-accounts.ts --id <uuid> --dry-run     (show, delete nothing)
 *   npx ts-node scripts/cleanup-test-accounts.ts --id <uuid> --keep-audit-history   (an account with audit-log entries)
 *
 * An account passed by email AND id is deleted once. Also ends the account's session families in
 * Redis so a session it already had can't be renewed.
 *
 * The admin screen deletes a test investor with no money history itself (DELETE /admin/investors/{id},
 * src/deletion/); this script is for what that refuses on purpose, on the local dev database only. Guarded (scripts/lib/localDbGuard.ts) to
 * refuse anything but the local "bricketx_portal_dev" database.
 *
 * What it does NOT touch, on purpose: rows that only record an account's id with no foreign key —
 * audit_logs (append-only; an account that has any is refused unless --keep-audit-history says to leave them), approval_requests/approval_decisions (maker/checker/decided_by), ledger rows. Those are
 * permanent history and would be unsafe to rewrite. (One exception: a re-link of the investor still waiting for approval is withdrawn by the
 * system, audited, before its link is deleted.) It also refuses (rather than half-delete) an account that still owns rows this script doesn't
 * know how to remove, any agent commission record (commission, assessment or payment), or any money recorded by hand, naming what it found.
 */
import "./lib/noRealEmail";
import { normalizeEmail } from "../src/lib/email";
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

import { prisma } from "../src/lib/prisma";
import { closeRedis, getRedis } from "../src/lib/redis";
import { revokeAllFamilies } from "../src/security/refreshTokens";
import { auditEntriesFor, auditHistoryRefusal } from "./lib/cleanupAuditGuard";
import { agentCommissionRecordsFor, agentCommissionRefusal, deleteReferralLinksFor } from "./lib/cleanupAgentLinks";
import { manualRecordsFor, manualRecordsRefusal } from "./lib/cleanupManualRecords";
import { deleteClosureRequestsFor } from "./lib/cleanupClosureRequests";
import { deleteTicketsFor } from "./lib/cleanupTickets";
import { deleteKycHistoryFor } from "./lib/cleanupKycHistory";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Targets {
  emails: string[];
  ids: string[];
  dryRun: boolean;
  keepAuditHistory: boolean;
}

function parseArgs(argv: string[]): Targets {
  const targets: Targets = { emails: [], ids: [], dryRun: false, keepAuditHistory: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      targets.dryRun = true;
    } else if (token === "--keep-audit-history") {
      targets.keepAuditHistory = true;
    } else if (token === "--email" || token === "--id") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
      if (token === "--email") targets.emails.push(value.trim().toLowerCase());
      else if (UUID_RE.test(value.trim())) targets.ids.push(value.trim().toLowerCase());
      else throw new Error(`--id must be a UUID, got "${value}"`);
      i += 1;
    } else {
      throw new Error(`Unknown argument "${token}"`);
    }
  }
  if (targets.emails.length === 0 && targets.ids.length === 0) {
    throw new Error(
      "Name at least one account: --email <email> and/or --id <uuid> (repeatable). Add --dry-run to only look.",
    );
  }
  return targets;
}

const counts = {
  kycDocumentRequests: 0,
  kycDocuments: 0,
  companyDirectors: 0,
  uboRecords: 0,
  beneficialOwners: 0,
  companyKyc: 0,
  kycIndividualDetails: 0,
  sourceOfFunds: 0,
  kycReviews: 0,
  screeningResultChanges: 0,
  riskLevelOverrides: 0,
  kycRescreenFlags: 0,
  kycEvents: 0,
  screeningResults: 0,
  kycProfiles: 0,
  notifications: 0,
  notificationPreferences: 0,
  accountClosureRequests: 0,
  supportTickets: 0,
  agentReferralLinks: 0,
  referralRequestsWithdrawn: 0,
  jointHolders: 0,
  bankPendingChanges: 0,
  bankChangeHistory: 0,
  investingAccounts: 0,
  userRoles: 0,
  investorProfiles: 0,
  users: 0,
};

async function main() {
  const targets = parseArgs(process.argv.slice(2));

  // Resolve every named account first, deduplicated by user id, so what gets deleted is exactly
  // the set shown — and so an email and an id naming the same account delete it once.
  const found = new Map<string, { id: string; email: string; roles: string[] }>();
  const notFound: string[] = [];
  const resolve = async (label: string, where: { email: string } | { id: string }) => {
    const user = await prisma.user.findUnique({ where, include: { userRoles: true } });
    if (!user) notFound.push(label);
    else found.set(user.id, { id: user.id, email: user.email, roles: user.userRoles.map((r) => r.roleKey) });
  };
  for (const email of targets.emails) await resolve(email, { email: normalizeEmail(email) });
  for (const id of targets.ids) await resolve(id, { id });

  console.log(targets.dryRun ? "DRY RUN — nothing will be deleted.\n" : "");
  console.log("Accounts to delete:");
  for (const u of found.values()) console.log(`  ${u.email}  ${u.id}  roles: ${u.roles.join(", ") || "(none)"}`);
  if (found.size === 0) console.log("  (none)");
  if (notFound.length) console.log("Not found (already gone):", notFound.join(", "));

  if (targets.dryRun || found.size === 0) return;

  const deleted: string[] = [];
  const investorIds: string[] = [];

  await prisma.$transaction(async (tx) => {
    for (const { id: userId, email } of found.values()) {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: { investorProfile: true },
      });

      // Rows this script has no removal step for. Refuse loudly instead of letting the delete
      // fail on a foreign key partway through (or, worse, cascading past what was asked for).
      const unhandled = {
        agentProfiles: await tx.agentProfile.count({ where: { userId } }),
        documents: await tx.document.count({ where: { userId } }),
        esignRecipients: await tx.esignRecipient.count({ where: { userId } }),
        videoParticipants: await tx.videoParticipant.count({ where: { userId } }),
        deviceTokens: await tx.deviceToken.count({ where: { userId } }),
        userSignatures: await tx.userSignature.count({ where: { userId } }),
        // Statements (payout advices, account and monthly statements) and the batches' items are evidence that is never deleted (published ones are refused by triggers).
        statements: user.investorProfile ? await tx.statement.count({ where: { investorId: user.investorProfile.id } }) : 0,
        statementBatchItems: user.investorProfile ? await tx.statementBatchItem.count({ where: { investorId: user.investorProfile.id } }) : 0,
        // An agent's own notes about this investor are the agent's work, not the account's.
        agentNotesAboutInvestor: user.investorProfile ? await tx.agentNote.count({ where: { investorId: user.investorProfile.id } }) : 0,
        // Links this account raised as an administrator for OTHER investors, and debts it wrote off, are those records' history.
        referralLinksRequested: await tx.agentReferralLink.count({ where: { requestedBy: userId, ...(user.investorProfile ? { investorId: { not: user.investorProfile.id } } : {}) } }),
        commissionDebtsWrittenOff: await tx.commissionDebt.count({ where: { writtenOffBy: userId } }),
        // Document requests this account raised or cancelled as compliance on other investors' cases are those cases' history.
        kycDocumentRequestsActedOn: await tx.kycDocumentRequest.count({ where: { OR: [{ requestedBy: userId }, { cancelledBy: userId }], ...(user.investorProfile ? { kycProfile: { investorId: { not: user.investorProfile.id } } } : {}) } }),
      };
      // Commission, its assessment and its payment are money history: refused, never deleted.
      if (user.investorProfile) {
        const refusal = agentCommissionRefusal(email, await agentCommissionRecordsFor(tx, user.investorProfile.id));
        if (refusal) throw new Error(refusal);
      }
      // Money recorded by hand is money history too: an administrator who recorded any, or an investor it was recorded for, is refused.
      const manualRefusal = manualRecordsRefusal(email, await manualRecordsFor(tx, { userId, investorId: user.investorProfile?.id ?? null }));
      if (manualRefusal) throw new Error(manualRefusal);
      const auditCount = await auditEntriesFor(tx, userId);
      if (auditCount > 0 && !targets.keepAuditHistory) throw new Error(auditHistoryRefusal(email, auditCount));
      if (auditCount > 0) console.log(`${email}: ${auditCount} audit-log entries stay in place.`);
      const blocking = Object.entries(unhandled).filter(([, n]) => n > 0);
      if (blocking.length) {
        throw new Error(
          `${email} still owns rows this script doesn't remove (${blocking.map(([t, n]) => `${t}: ${n}`).join(", ")}) — nothing was deleted.`,
        );
      }

      const investor = user.investorProfile;
      if (investor) investorIds.push(investor.id);

      if (investor) {
        const kyc = await tx.kycProfile.findUnique({ where: { investorId: investor.id } });

        if (kyc) {
          const company = await tx.companyKyc.findUnique({ where: { kycProfileId: kyc.id } });

          // 1. kyc_documents — direct FK to kyc_profile_id, covers every owner_type
          // (applicant/director/ubo/beneficial_owner/company) in one delete.
          // Document requests name the case's documents (and the admin who raised them), so they go first.
          counts.kycDocumentRequests += (await tx.kycDocumentRequest.deleteMany({ where: { kycProfileId: kyc.id } })).count;
          counts.kycDocuments += (await tx.kycDocument.deleteMany({ where: { kycProfileId: kyc.id } })).count;

          // 2. company_directors, ubo_records, beneficial_owners
          if (company) {
            counts.companyDirectors += (
              await tx.companyDirector.deleteMany({ where: { companyKycId: company.id } })
            ).count;
            counts.uboRecords += (await tx.uboRecord.deleteMany({ where: { companyKycId: company.id } })).count;
          }
          counts.beneficialOwners += (
            await tx.beneficialOwner.deleteMany({ where: { kycProfileId: kyc.id } })
          ).count;

          // 3. company_kyc / kyc_individual_details / source_of_funds
          if (company) {
            await tx.companyKyc.delete({ where: { id: company.id } });
            counts.companyKyc += 1;
          }
          counts.kycIndividualDetails += (
            await tx.kycIndividualDetails.deleteMany({ where: { kycProfileId: kyc.id } })
          ).count;
          counts.sourceOfFunds += (
            await tx.sourceOfFunds.deleteMany({ where: { kycProfileId: kyc.id } })
          ).count;

          // 4. the case's append-only history (reviews, screening changes, risk overrides, re-screen flags; their triggers off for this
          // transaction only), kyc_events (ON DELETE RESTRICT — must go before kyc_profiles), screening_results
          const history = await deleteKycHistoryFor(tx, kyc.id);
          counts.kycReviews += history.kycReviews;
          counts.screeningResultChanges += history.screeningResultChanges;
          counts.riskLevelOverrides += history.riskLevelOverrides;
          counts.kycRescreenFlags += history.rescreenFlags;
          counts.kycEvents += (await tx.kycEvent.deleteMany({ where: { kycProfileId: kyc.id } })).count;
          counts.screeningResults += (
            await tx.screeningResult.deleteMany({ where: { kycProfileId: kyc.id } })
          ).count;

          // 5. kyc_profiles
          await tx.kycProfile.delete({ where: { id: kyc.id } });
          counts.kycProfiles += 1;
        }

        // 6. investing_accounts (joint_holders first — FK-safety net; this flow isn't built
        // yet as of Slice 1, so these are expected to always be zero rows today)
        counts.jointHolders += (
          await tx.jointHolder.deleteMany({ where: { investingAccount: { investorId: investor.id } } })
        ).count;
        // The bank-details change flow's own rows. The history table is append-only (a trigger refuses
        // DELETE, so nothing in the app can rewrite it); this dev script switches the trigger off for
        // the duration of this one transaction — DDL is transactional, so it is back on at commit —
        // and only for the accounts named.
        counts.bankPendingChanges += (
          await tx.investingAccountPendingChange.deleteMany({ where: { investorId: investor.id } })
        ).count;
        await tx.$executeRawUnsafe('ALTER TABLE "investing_account_changes" DISABLE TRIGGER "investing_account_changes_append_only"');
        counts.bankChangeHistory += (
          await tx.investingAccountChange.deleteMany({ where: { investorId: investor.id } })
        ).count;
        await tx.$executeRawUnsafe('ALTER TABLE "investing_account_changes" ENABLE TRIGGER "investing_account_changes_append_only"');
        counts.investingAccounts += (
          await tx.investingAccount.deleteMany({ where: { investorId: investor.id } })
        ).count;
      }

      // 7. notifications (notifications module — ON DELETE RESTRICT on user_id, must go
      // before the user delete below)
      counts.notifications += (await tx.notification.deleteMany({ where: { userId } })).count;
      counts.notificationPreferences += (await tx.notificationPreference.deleteMany({ where: { userId } })).count;

      // 7b. account closure requests (ON DELETE RESTRICT on user_id; the table refuses edits to a decided request, not deletes)
      counts.accountClosureRequests += await deleteClosureRequestsFor(tx, userId);

      // 7c. support tickets (investor and writer foreign keys are RESTRICT; the thread tables are append-only, handled inside)
      counts.supportTickets += await deleteTicketsFor(tx, userId, investor?.id ?? null);

      // 7d. agent referral links naming the investor (the foreign key restricts); a pending re-link's approval request is withdrawn first
      if (investor) {
        const links = await deleteReferralLinksFor(tx, investor.id);
        counts.agentReferralLinks += links.links;
        counts.referralRequestsWithdrawn += links.withdrawnRequests;
      }

      // 8. user_roles
      counts.userRoles += (await tx.userRole.deleteMany({ where: { userId } })).count;

      // 9. investor_profiles
      if (investor) {
        await tx.investorProfile.delete({ where: { id: investor.id } });
        counts.investorProfiles += 1;
      }

      // 10. users
      await tx.user.delete({ where: { id: userId } });
      counts.users += 1;

      deleted.push(email);
    }
  });

  // After the commit (a rolled-back delete must not log anyone out): end each account's session
  // families so a session it already held can't be renewed - the app's own path (security/refreshTokens.ts).
  for (const { id: userId } of found.values()) await revokeAllFamilies(userId);
  for (const investorId of investorIds) await getRedis().del(`bank_change_requests:${investorId}`);

  console.log("\nDeleted accounts:", deleted.length ? deleted.join(", ") : "(none)");

  console.log("\nRows deleted per table:");
  for (const [table, count] of Object.entries(counts)) {
    console.log(`  ${table.padEnd(20)} ${count}`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await closeRedis();
  });
