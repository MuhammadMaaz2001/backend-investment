/**
 * Regression guard for the B9 completeness-check bug where the business branch compared
 * document category against "identity" instead of "company", permanently blocking every
 * correctly-tagged business submission (see CLAUDE.md's B9 audit note).
 *
 * COMPLETENESS_DOC_REQUIREMENTS (kyc/service.ts) already references the KycDocCategory and
 * KycDocumentType enum objects directly rather than string literals, so a typo/rename there
 * fails the TypeScript build on its own — this script is a second, explicit line of defense:
 * it asserts every `category` and `documentTypes[]` entry is still a real enum member, and
 * prints the full requirement table so a reviewer (or the frontend team wiring up matching
 * upload slots) can eyeball it against the schema.
 *
 * Usage: npm run verify:kyc-categories
 */
import { KycDocCategory, KycDocumentType } from "../src/generated/prisma/client";
import { COMPLETENESS_DOC_REQUIREMENTS } from "../src/kyc/service";

function main() {
  const validCategories = new Set<string>(Object.values(KycDocCategory));
  const validDocumentTypes = new Set<string>(Object.values(KycDocumentType));
  const problems: string[] = [];

  for (const [key, requirement] of Object.entries(COMPLETENESS_DOC_REQUIREMENTS)) {
    if (!validCategories.has(requirement.category)) {
      problems.push(`${key}.category = "${requirement.category}" is not a KycDocCategory member`);
      continue;
    }

    const types = requirement.documentTypes;
    const typeLabel = types ? types.join("|") : "(any)";
    let typesOk = true;
    for (const t of types ?? []) {
      if (!validDocumentTypes.has(t)) {
        problems.push(`${key}.documentTypes includes "${t}", not a KycDocumentType member`);
        typesOk = false;
      }
    }

    if (typesOk) {
      console.log(`OK  ${key.padEnd(24)} category=${requirement.category.padEnd(16)} documentTypes=${typeLabel}`);
    }
  }

  if (problems.length) {
    console.error("\nFAIL:");
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }

  console.log("\nAll completeness-check requirements reference valid KycDocCategory/KycDocumentType members.");
}

main();
