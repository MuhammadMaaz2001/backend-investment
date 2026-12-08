import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { AUDIT_ACTIONS, RETIRED_AUDIT_ACTIONS } from "../../src/auditLogs/actions";

/**
 * auditLogs/actions.ts is a hand-kept list, so this reads the source and fails when it drifts: an audit call that writes a name the list does
 * not have (the filter menu would be missing it), or a listed name nothing writes (a dead entry). A call site is `auditLog(` or
 * `recordSecurityEvent(` followed by an `action:` that is a string literal or a `cond ? "a" : "b"` of two; the one raw SQL insert is named too.
 */

const ROOT = join(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function writtenActions(): { names: Set<string>; callSites: number; unreadable: string[] } {
  const names = new Set<string>();
  const unreadable: string[] = [];
  let callSites = 0;
  for (const file of [...sourceFiles(join(ROOT, "src")), ...sourceFiles(join(ROOT, "scripts"))]) {
    if (file.endsWith(join("lib", "auditLog.ts"))) continue; // the helper itself passes `entry.action` through
    const text = readFileSync(file, "utf8");
    for (const call of text.matchAll(/\b(?:auditLog|recordSecurityEvent)\(/g)) {
      const segment = text.slice(call.index! + call[0].length, call.index! + call[0].length + 900);
      const action = /\baction:\s*/.exec(segment);
      if (!action) continue; // a mention in a comment, not a call with an action
      callSites += 1;
      const rest = segment.slice(action.index + action[0].length);
      const literal = /^"([a-z_0-9]+)"\s*[,}\n]/.exec(rest);
      const ternary = /^[^,\n]+?\?\s*"([a-z_0-9]+)"\s*:\s*"([a-z_0-9]+)"\s*[,}\n]/.exec(rest);
      if (literal) names.add(literal[1]);
      else if (ternary) [ternary[1], ternary[2]].forEach((n) => names.add(n));
      else unreadable.push(`${file}: ${rest.slice(0, 60).replace(/\s+/g, " ")}`);
    }
    for (const insert of text.matchAll(/INSERT INTO audit_logs[^`]*?VALUES \([^']*'([a-z_]+)'/g)) names.add(insert[1]);
  }
  return { names, callSites, unreadable };
}

describe("the audit action list", () => {
  const { names, callSites, unreadable } = writtenActions();

  it("finds the call sites (guards the scanner itself: an empty scan would make the checks below vacuous)", () => {
    expect(callSites).toBeGreaterThan(150);
    expect(names.size).toBeGreaterThan(150);
    expect(names.has("login_failed")).toBe(true);
    expect(names.has("payout_sending_enabled")).toBe(true); // a ternary
    expect(names.has("approval_payload_redacted")).toBe(true); // the raw SQL insert
  });

  it("every call writes an action the scanner can read (a computed name must be added to the scanner, not skipped)", () => {
    expect(unreadable).toEqual([]);
  });

  it("every action the code writes is in the list", () => {
    expect([...names].filter((n) => !AUDIT_ACTIONS.includes(n)).sort()).toEqual([]);
  });

  it("every listed action is written by the code, unless it is named as retired (older entries carry it)", () => {
    expect(AUDIT_ACTIONS.filter((n) => !names.has(n) && !RETIRED_AUDIT_ACTIONS.includes(n))).toEqual([]);
  });

  it("a retired name is in the list, and nothing writes it any more (a name written again is not retired)", () => {
    for (const name of RETIRED_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS, name).toContain(name);
      expect(names.has(name), name).toBe(false);
    }
    expect(RETIRED_AUDIT_ACTIONS).toContain("agent_mfa_reset");
  });

  it("is sorted and has no duplicates", () => {
    expect([...AUDIT_ACTIONS]).toEqual([...AUDIT_ACTIONS].sort());
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });
});
