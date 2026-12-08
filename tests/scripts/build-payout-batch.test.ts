import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import request from "supertest";
import { app } from "../../src/app";
import { assertPayoutBuildAsOfAllowed, parseAsOf } from "../../scripts/lib/buildPayoutBatchAsOf";
import { createReturnsPackage, publishAndAccrue } from "../factories/returns";
import { activeInvestor, payoutAdmins, payoutApi } from "../factories/payouts";

// scripts/dev-build-payout-batch.ts is the only place a payout clock override exists: dev database, sandbox
// host, never production. No API takes a date.

const DEV_URL = "postgresql://user:pass@localhost:5432/bricketx_portal_dev";
const SANDBOX = "https://api.sandbox.airwallex.com";

describe("the dev build script is guarded", () => {
  it("accepts local development against the sandbox", () => {
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "development", AIRWALLEX_BASE_URL: SANDBOX })).not.toThrow();
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "https://api-demo.airwallex.com" })).not.toThrow();
  });

  it("refuses production, the test database, a remote database, a live host and a missing host", () => {
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: DEV_URL, NODE_ENV: "production", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/NODE_ENV=production/);
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/bricketx_portal_dev/);
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: "postgresql://u:p@db.example.com:5432/bricketx_portal_dev", AIRWALLEX_BASE_URL: SANDBOX })).toThrow(/local/);
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "https://api.airwallex.com" })).toThrow(/not an Airwallex sandbox host/);
    expect(() => assertPayoutBuildAsOfAllowed({ DATABASE_URL: DEV_URL })).toThrow(/AIRWALLEX_BASE_URL is not set/);
    expect(() => assertPayoutBuildAsOfAllowed({ DAT_BASE_URL: DEV_URL } as never)).toThrow();
  });

  it("needs a real date", () => {
    expect(parseAsOf(["--as-of", "2027-01-01"]).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    for (const bad of [[], ["--as-of"], ["--as-of", "tomorrow"], ["--as-of", "2027-02-30"], ["--as-of", "2027-1-1"]]) expect(() => parseAsOf(bad)).toThrow(/--as-of/);
  });

  const tsNode = path.resolve(__dirname, "../../node_modules/ts-node/dist/bin.js");
  const script = path.resolve(__dirname, "../../scripts/dev-build-payout-batch.ts");
  const run = (extraEnv: Record<string, string>) =>
    spawnSync(process.execPath, [tsNode, "--transpile-only", script, "--as-of", "2027-01-01"], { cwd: path.resolve(__dirname, "../.."), env: { PATH: process.env.PATH ?? "", ...extraEnv }, encoding: "utf8", timeout: 90_000 });

  it("the command line exits non-zero for production, the test database and a live host, before touching anything", () => {
    expect(run({ DATABASE_URL: DEV_URL, NODE_ENV: "production", AIRWALLEX_BASE_URL: SANDBOX })).toMatchObject({ status: 1 });
    expect(run({ DATABASE_URL: "postgresql://u:p@localhost:5432/bricketx_portal_test", AIRWALLEX_BASE_URL: SANDBOX }).stderr).toMatch(/bricketx_portal_dev/);
    expect(run({ DATABASE_URL: DEV_URL, AIRWALLEX_BASE_URL: "https://api.airwallex.com" }).stderr).toMatch(/sandbox/);
  }, 120_000);
});

describe("no API parameter moves the date", () => {
  it("a date in the body, the query or a header changes nothing: the build is always as of today", async () => {
    const people = await payoutAdmins();
    const { pkg } = await createReturnsPackage();
    await activeInvestor(pkg.id, { start: "2026-07-01", frequency: "yearly" }); // due only after 31 December
    await publishAndAccrue(people.maker, people.checker, pkg.id, { periodStart: "2026-07-01", periodEnd: "2026-09-30" }, "22");
    const res = await request(app)
      .post("/admin/payouts/batches/build")
      .query({ today: "2027-01-01", asOf: "2027-01-01" })
      .set(people.maker.headers)
      .set("x-today", "2027-01-01")
      .send({ today: "2027-01-01", asOf: "2027-01-01" });
    expect(res.status).toBe(200);
    expect(res.body.batch).toBeNull(); // nothing is due today
    expect(res.body.result).toMatchObject({ linesCreated: 0 });
    expect((await payoutApi.listBatches(people.maker)).body.total).toBe(0);
  });
});
