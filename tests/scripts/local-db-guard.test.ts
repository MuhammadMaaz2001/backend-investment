import { describe, expect, it } from "vitest";
import { assertLocalDatabaseUrl } from "../../scripts/lib/localDbGuard";

// scripts/lib/localDbGuard.ts: the dev scripts' guard. Whatever it refuses, its message never carries the connection string or its password.

const PASSWORD = "Sup3r-Secret-Pw";
const USER = "guard_user";

function refusal(url: string | undefined): string {
  try {
    assertLocalDatabaseUrl(url);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected the guard to refuse");
}

describe("assertLocalDatabaseUrl", () => {
  it("accepts the local dev database", () => {
    expect(() => assertLocalDatabaseUrl(`postgresql://${USER}:${PASSWORD}@localhost:5432/bricketx_portal_dev`)).not.toThrow();
    expect(() => assertLocalDatabaseUrl(`postgresql://${USER}:${PASSWORD}@127.0.0.1:5432/bricketx_portal_dev`)).not.toThrow();
  });

  it("refuses a connection string it cannot parse with a generic message, never the value or its password", () => {
    const url = `postgresql://${USER}:${PASSWORD}@local host:5432/bricketx_portal_dev`;
    const message = refusal(url);
    expect(message).toBe("[local-db-guard] DATABASE_URL is not a valid connection string. Refusing to run.");
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain(USER);
    expect(message).not.toContain("postgresql://");
  });

  it("refuses a missing value, a remote host and another database without naming the password", () => {
    expect(refusal(undefined)).toContain("DATABASE_URL is not set");
    for (const url of [
      `postgresql://${USER}:${PASSWORD}@db.example.com:5432/bricketx_portal_dev`,
      `postgresql://${USER}:${PASSWORD}@localhost:5432/bricketx_portal_staging`,
    ]) {
      const message = refusal(url);
      expect(message).toContain("Refusing to run against");
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain(USER);
    }
  });
});
