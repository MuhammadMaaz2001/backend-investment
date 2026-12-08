import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");

// Directories that are allowed to write to ledger_accounts / ledger_transactions / ledger_
// postings. Everything else under src/, scripts/ and prisma/ is scanned and must not.
const ALLOWED_DIRS = [path.join(ROOT, "src", "ledger")];

// Excluded outright: generated code (not hand-written — the Prisma Client's own delegate
// implementation legitimately contains these method names) and node_modules.
const EXCLUDED_DIRS = [path.join(ROOT, "src", "generated"), path.join(ROOT, "node_modules")];

// Scans application code and one-off scripts (both real ways a rogue write could sneak in —
// the task explicitly calls out "no other module, no script, no migration, ever inserts into
// ledger_postings directly") — not tests/, which legitimately writes rows directly as
// fixtures/assertions for THIS test suite's own use, and not migrations, which are raw SQL
// files, not TypeScript, and are guarded separately by the DEFERRED constraint trigger (see
// tests/ledger/balance-invariant.test.ts).
const SCAN_ROOTS = [path.join(ROOT, "src"), path.join(ROOT, "scripts"), path.join(ROOT, "prisma", "seed.ts")];

// Matches a direct Prisma write call against any of the 3 ledger tables — create/createMany/
// createManyAndReturn/update/updateMany/upsert/delete/deleteMany, on `.ledgerAccount`,
// `.ledgerTransaction`, or `.ledgerPosting`, however the receiver is spelled (`prisma.`, `tx.`,
// `client.`, ...). This is deliberately a textual scan, not a type-aware one — cheap, has no
// build step of its own, and is exactly as hard to quietly bypass as the rule it's guarding:
// nobody accidentally writes `.ledgerPosting.create(` without meaning to create a posting.
const WRITE_CALL_PATTERN = /\.(ledgerAccount|ledgerTransaction|ledgerPosting)\.(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\s*\(/;

function isExcluded(filePath: string): boolean {
  return EXCLUDED_DIRS.some((dir) => filePath.startsWith(dir + path.sep));
}

function isAllowed(filePath: string): boolean {
  return ALLOWED_DIRS.some((dir) => filePath === dir || filePath.startsWith(dir + path.sep));
}

function walk(entry: string, files: string[]): void {
  const stat = fs.statSync(entry);
  if (stat.isDirectory()) {
    if (isExcluded(entry)) return;
    for (const child of fs.readdirSync(entry)) {
      walk(path.join(entry, child), files);
    }
    return;
  }
  if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
    files.push(entry);
  }
}

describe("ledger single-writer rule — the permanent guard", () => {
  it("nothing outside src/ledger/ writes directly to ledger_accounts, ledger_transactions or ledger_postings", () => {
    const files: string[] = [];
    for (const root of SCAN_ROOTS) {
      if (!fs.existsSync(root)) continue;
      walk(root, files);
    }

    const violations: string[] = [];
    for (const file of files) {
      if (isAllowed(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split("\n");
      lines.forEach((line, index) => {
        if (WRITE_CALL_PATTERN.test(line)) {
          violations.push(`${path.relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("src/ledger/service.ts really is the only place that writes a ledger_postings row (sanity check on the guard itself)", () => {
    // If this ever fails, the guard above is scanning the wrong thing or postTransaction moved
    // — either way, the test suite should fail loudly rather than the guard silently checking
    // nothing.
    const serviceFile = path.join(ROOT, "src", "ledger", "service.ts");
    const content = fs.readFileSync(serviceFile, "utf8");
    expect(WRITE_CALL_PATTERN.test(content)).toBe(true);
  });
});
