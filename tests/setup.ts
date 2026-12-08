import path from "node:path";
import dotenv from "dotenv";

// Loaded before any app module (prisma.ts, config/env.ts, etc.) — those each do their own
// `import "dotenv/config"`, which loads plain `.env` (dev) but does NOT override a variable
// that's already set in process.env. Setting (with override:true) every variable from
// .env.test here FIRST means those later dotenv/config() calls become no-ops for these keys
// regardless of what .env, or the ambient shell environment, happens to contain — this is the
// mechanism that makes the test-database guard below actually trustworthy.
dotenv.config({ path: path.resolve(__dirname, "..", ".env.test"), override: true });

import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { assertTestBucketName, assertTestDatabaseUrl, assertTestRedisUrl } from "./helpers/guard";

assertTestDatabaseUrl(process.env.DATABASE_URL);
assertTestRedisUrl(process.env.REDIS_URL);
assertTestBucketName(process.env.S3_BUCKET_NAME);

// Tests must never send a real email through Resend. This mock is hoisted by vitest above the
// imports below (standard vi.mock hoisting) and applies to every module in this test file that
// imports src/lib/mailer, however deep — e.g. auth/service.ts and kyc/service.ts both call
// sendEmail() directly, and neither needs to know it's running under test.
vi.mock("../src/lib/mailer", async () => {
  const stub = await import("./helpers/mailer");
  return { sendEmail: stub.sendEmail };
});

// Likewise the Airwallex API client: nothing in the suite may send money, even to the sandbox. The
// fake (tests/helpers/fakeAirwallex.ts) behaves as the real sandbox was observed to. A test that
// really wants the sandbox says so explicitly (tests/refunds/live-sandbox.test.ts).
vi.mock("../src/lib/airwallex", async () => {
  const fake = await import("./helpers/fakeAirwallex");
  const { AirwallexError } = await import("../src/lib/airwallexError");
  return {
    AirwallexError,
    createTransfer: fake.createTransfer,
    findTransferByRequestId: fake.findTransferByRequestId,
    getTransfer: fake.getTransfer,
    listDeposits: fake.listDeposits,
    getDeposit: fake.getDeposit,
    generateBeneficiarySchema: fake.generateBeneficiarySchema,
    validateBeneficiary: fake.validateBeneficiary,
    __resetAirwallexTokenForTests: () => undefined,
  };
});

import { prisma } from "../src/lib/prisma";
import { closeRedis } from "../src/lib/redis";
import { closeNotificationQueue } from "../src/jobs/notificationQueue";
import { closePaymentChecksQueue } from "../src/jobs/paymentChecks";
import { closeProfitAccrualQueue } from "../src/jobs/profitAccrual";
import { closeStatementsQueue } from "../src/jobs/statements";
import { resetDatabase } from "./helpers/db";
import { resetRedis } from "./helpers/redis";
import { clearSentEmails } from "./helpers/mailer";
import { resetFakeAirwallex } from "./helpers/fakeAirwallex";
import { settleBankValidations } from "../src/investors/bank/changes";

beforeEach(async () => {
  // A bank-details save starts Airwallex's check in the background; one still running must not touch the next test's database.
  await settleBankValidations();
  await resetDatabase();
  await resetRedis();
  clearSentEmails();
  resetFakeAirwallex();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await settleBankValidations();
});

afterAll(async () => {
  // Redis, the notification queue and the payment-checks queue are opened on first use (never on import),
  // so a file that never touched one has nothing to close here. A queue is closed only after it has
  // finished starting, or its in-flight start-up commands reject with "Connection is closed" and fail
  // the file. A worker created directly by a test file (e.g. tests/notifications/*.test.ts) is that
  // file's own responsibility to close.
  await closeNotificationQueue();
  await closePaymentChecksQueue();
  await closeProfitAccrualQueue();
  await closeStatementsQueue();
  await prisma.$disconnect();
  await closeRedis();
});
