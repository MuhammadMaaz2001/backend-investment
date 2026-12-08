import { afterEach, describe, expect, it, vi } from "vitest";
import { redisVersionWarning } from "../../src/lib/redis";

// Batch B configuration: SECURITY_ALERT_EMAILS is required in production, and the Redis server version is checked at startup
// (a warning, never a stop).

const BASE = {
  DEV_EMAIL_OUTBOX: "false",
  OTP_HMAC_SECRET: "o".repeat(48),
  EMAIL_UNSUBSCRIBE_SECRET: "u".repeat(48),
  API_PUBLIC_URL: "https://api.portal.example",
  PORTAL_URL: "https://portal.example.test",
  ADMIN_PORTAL_URL: "https://admin.example.test",
  AGENT_PORTAL_URL: "https://agent.example.test",
  LOG_LEVEL: "silent",
  // Production requires TLS to Redis; a .test host never resolves, and nothing here connects.
  REDIS_URL: "rediss://redis.example.test:6379",
};

async function loadEnv(extra: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries({ ...BASE, ...extra })) vi.stubEnv(key, value);
  return (await import("../../src/config/env")).env;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("SECURITY_ALERT_EMAILS", () => {
  const production = { NODE_ENV: "production", AIRWALLEX_BASE_URL: "https://api.airwallex.com" };

  it("is required in production", async () => {
    await expect(loadEnv({ ...production, SECURITY_ALERT_EMAILS: "" })).rejects.toThrow(/SECURITY_ALERT_EMAILS/);
  });

  it("is a comma list, trimmed and lower-cased", async () => {
    const env = await loadEnv({ ...production, SECURITY_ALERT_EMAILS: " Security@Example.Test , cto@example.test " });
    expect(env.SECURITY_ALERT_EMAILS).toEqual(["security@example.test", "cto@example.test"]);
  });

  it("refuses something that is not an address, in any environment", async () => {
    await expect(loadEnv({ ...production, SECURITY_ALERT_EMAILS: "security@example.test, not-an-address" })).rejects.toThrow(/comma-separated list of email addresses/);
    await expect(loadEnv({ NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com", SECURITY_ALERT_EMAILS: "nope" })).rejects.toThrow(/email addresses/);
  });

  it("may be empty outside production (no alert is sent)", async () => {
    const env = await loadEnv({ NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com", SECURITY_ALERT_EMAILS: "" });
    expect(env.SECURITY_ALERT_EMAILS).toEqual([]);
  });
});

describe("the Redis server version warning", () => {
  it("warns below 6.2 (where GETDEL does not exist) and says what production needs", () => {
    for (const version of ["5.0.14.1", "5.0.0", "6.0.20", "6.1.9", "4.0.1"]) {
      expect(redisVersionWarning(version), version).toMatch(/older than 6\.2.*Redis 7.*noeviction/);
    }
  });

  it("is quiet from 6.2 on, and for a version it cannot read", () => {
    for (const version of ["6.2.0", "6.2.14", "7.0.0", "7.4.1", "8.0.0", "", undefined, "unknown"]) {
      expect(redisVersionWarning(version), String(version)).toBeNull();
    }
  });
});
