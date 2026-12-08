import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// A dev script (a seed, a scenario builder, a replay, an account tool) runs services that send mail, and must never reach the real email
// provider, even if the environment opts in to real email from development. Each imports scripts/lib/noRealEmail first.

const ROOT = path.resolve(__dirname, "../..");
const SCRIPTS = path.join(ROOT, "scripts");
const tsNode = path.resolve(ROOT, "node_modules/ts-node/dist/bin.js");

// The scripts that send no mail and are not dev tools of that kind: the outbox reader, and the ones for staging, production and one-off data fixes.
const NOT_DEV_MAIL_SCRIPTS = new Set(["dev-last-email.ts"]);

describe("every dev script bans real email", () => {
  const dev = readdirSync(SCRIPTS).filter((f) => (/^dev-.*\.ts$/.test(f) || f === "create-test-admin.ts" || f === "cleanup-test-accounts.ts") && !NOT_DEV_MAIL_SCRIPTS.has(f));

  it("finds the scripts (an empty scan would make the check below vacuous)", () => {
    expect(dev.length).toBeGreaterThan(15);
    expect(dev).toContain("dev-seed-real-demo.ts");
    expect(dev).toContain("dev-seed-test-accounts.ts");
  });

  it("each imports ./lib/noRealEmail before any service or src module", () => {
    for (const file of dev) {
      const text = readFileSync(path.join(SCRIPTS, file), "utf8");
      const ban = text.indexOf('import "./lib/noRealEmail"');
      expect(ban, `${file} must import "./lib/noRealEmail"`).toBeGreaterThan(-1);
      const firstSrc = text.search(/^import .*["']\.\.\/src\//m);
      if (firstSrc >= 0) expect(ban, `${file} must import the ban before anything from src/`).toBeLessThan(firstSrc);
    }
  });

  it("the ban holds in a real process: opted in to real email, it is still off", () => {
    const code = [
      'import "./scripts/lib/noRealEmail";',
      'import { realEmailAllowed } from "./src/lib/mailPolicy";',
      'import { env } from "./src/config/env";',
      'console.log(JSON.stringify({ configured: env.EMAIL_SEND_REAL, allowed: realEmailAllowed(true) }));',
    ].join("\n");
    // Everything the process needs to start is given here, with no Airwallex setting at all, and DOTENV_CONFIG_PATH names a file that does
    // not exist: the developer's own .env is never read. Nothing is connected to; the values only have to be present.
    const childEnv = {
      PATH: process.env.PATH ?? "",
      DOTENV_CONFIG_PATH: path.join(ROOT, "tests/scripts/no-such-file.env"),
      NODE_ENV: "development",
      DEV_EMAIL_SEND_REAL: "true",
      DATABASE_URL: "postgresql://nobody@localhost:1/none",
      JWT_ACCESS_SECRET: "test-only-not-a-real-secret",
      RESEND_API_KEY: "re_test",
      EMAIL_FROM: "dev@example.test",
      SUPPORT_EMAIL: "support@example.test",
      AWS_REGION: "us-east-1",
      S3_BUCKET_NAME: "no-such-bucket",
    };
    const result = spawnSync(process.execPath, [tsNode, "--transpile-only", "-e", code], {
      cwd: ROOT,
      env: childEnv,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").pop()!)).toEqual({ configured: false, allowed: false });
  }, 150_000);
});
