/**
 * Dev-only helper that uploads the real draft agreement PDF (tests/fixtures/agreement-template.pdf — see CLAUDE.md's e-sign entry for where
 * that file came from) as the next version of the master_investment_agreement template, configures its roles (investor, witness) and every
 * field at the real coordinates measured off that exact PDF, then publishes it as the super admin acting alone (esign_template:publish; no
 * step-up code: no money moves) — so a local dev environment has a working, signable template with no admin-web steps. The work itself is
 * scripts/lib/agreementTemplateSeed.ts (tested); every call is the same adminService one a real admin-web request makes.
 *
 * It REFUSES, before uploading or writing anything, when a draft of master_investment_agreement already exists (a name has one draft at a
 * time, and that draft is someone's admin-web work: publish or discard it there first), or when there is no super admin to publish it.
 *
 * Usage:
 *   npm run dev:esign-template
 *
 * Coordinates were measured directly off tests/fixtures/agreement-template.pdf using pdfjs-dist (each text item's real transform-matrix
 * x/y/width/height, at the document's actual A4 page size, 595.3 x 841.9pt) — not guessed. The template's own wording is never covered or
 * replaced: values go only into its blanks (the cover's effective date is left blank for the investor to write), and the rows that print a
 * list of options (package and payout frequency on the execution page) get an outline round the chosen option's printed word (`choices`); the
 * cover's "Agreement Reference" is deliberately left blank. Re-run this after any change to scripts/lib/agreementTemplateFields.ts — a
 * published version never changes, so the change reaches a database only as a new version.
 *
 * Guarded (scripts/lib/localDbGuard.ts) — local dev database only, same as every other script in this family.
 */
import "./lib/noRealEmail";
import "dotenv/config";
import { assertLocalDatabaseUrl } from "./lib/localDbGuard";

assertLocalDatabaseUrl(process.env.DATABASE_URL);

import { prisma } from "../src/lib/prisma";
import { seedAgreementTemplate } from "./lib/agreementTemplateSeed";

async function main() {
  const outcome = await seedAgreementTemplate();
  if (outcome.kind === "refused") {
    console.error(outcome.message);
    process.exitCode = 1;
    return;
  }
  console.log(`Published master_investment_agreement v${outcome.version} (${outcome.templateId}) with ${outcome.fields} fields.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
