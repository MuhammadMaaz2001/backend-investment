import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertDocsConfig,
  assertOriginsConfigured,
  assertRedisUrlConfig,
  assertSecretStrength,
  missingEnvMessage,
  missingRequiredEnv,
  parseBooleanFlag,
  parseOriginList,
  parseTrustProxy,
  resolveAppEnv,
  resolveNodeEnv,
} from "../../src/config/startupChecks";
import { assertAirwallexEnvironment } from "../../src/config/airwallexEnvironment";

// H4, H3, JWT secret, TRUST_PROXY — the startup rules, first as pure functions and then through the real config module.

describe("NODE_ENV", () => {
  it.each(["development", "test", "production"])("accepts %s", (value) => {
    expect(resolveNodeEnv(value)).toBe(value);
  });

  it.each([undefined, "", "Production", "PRODUCTION", "prod", "staging", " production", "production ", "dev", "local"])("refuses %j", (value) => {
    expect(() => resolveNodeEnv(value)).toThrow(/NODE_ENV must be exactly/);
  });
});

describe("secret strength", () => {
  it("in production: at least 32 characters, and not the placeholder from .env.example", () => {
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "replace-with-a-long-random-secret", true)).toThrow(/example value/);
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "Replace-With-Another-Long-Random-Secret-xx", true)).toThrow(/example value/);
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "x".repeat(31), true)).toThrow(/at least 32 characters/);
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "x".repeat(32), true)).not.toThrow();
  });

  it("outside production nothing is enforced (development and tests use short fixed values)", () => {
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "replace-with-a-long-random-secret", false)).not.toThrow();
    expect(() => assertSecretStrength("JWT_ACCESS_SECRET", "short", false)).not.toThrow();
  });
});

describe("the CORS allowlist", () => {
  it("is each URL's origin: paths and trailing slashes dropped, duplicates removed, a comma-separated list allowed", () => {
    expect(parseOriginList("https://portal.example.com/", "https://admin.example.com/app")).toEqual(["https://portal.example.com", "https://admin.example.com"]);
    expect(parseOriginList("https://a.example.com, https://b.example.com:8443", "https://a.example.com")).toEqual(["https://a.example.com", "https://b.example.com:8443"]);
    expect(parseOriginList(undefined, "")).toEqual([]);
  });

  it("an entry that is not an http(s) URL stops the app instead of being skipped", () => {
    expect(() => parseOriginList("portal.example.com")).toThrow(/not a valid http\(s\) URL/);
    expect(() => parseOriginList("https://ok.example.com,ftp://files.example.com")).toThrow(/ftp:\/\/files/);
    expect(() => parseOriginList("*")).toThrow();
  });

  it("an empty list is fatal in production only", () => {
    expect(() => assertOriginsConfigured([], true)).toThrow(/name no allowed browser origin/);
    expect(() => assertOriginsConfigured([], false)).not.toThrow();
    expect(() => assertOriginsConfigured(["https://a.example.com"], true)).not.toThrow();
  });
});

describe("TRUST_PROXY", () => {
  it("is a hop count: unset is 0, a whole number is itself", () => {
    expect(parseTrustProxy(undefined)).toBe(0);
    expect(parseTrustProxy("")).toBe(0);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy(" 2 ")).toBe(2);
  });

  it("refuses true, a list of addresses, negatives and absurd values (trusting any client-supplied address defeats the per-address limits)", () => {
    for (const bad of ["true", "yes", "-1", "1.5", "10.0.0.1", "loopback", "11"]) expect(() => parseTrustProxy(bad), bad).toThrow(/TRUST_PROXY/);
  });
});

describe("APP_ENV (a staging server runs the production code)", () => {
  it("is read only in production: unset means production, staging is the one alternative", () => {
    expect(resolveAppEnv(undefined, "production")).toBe("production");
    expect(resolveAppEnv("", "production")).toBe("production");
    expect(resolveAppEnv("staging", "production")).toBe("staging");
    expect(resolveAppEnv("production", "production")).toBe("production");
    for (const value of ["Staging", "prod", "dev", "test"]) expect(() => resolveAppEnv(value, "production"), value).toThrow(/APP_ENV must be exactly/);
    expect(resolveAppEnv(undefined, "development")).toBeNull();
    expect(() => resolveAppEnv("staging", "development")).toThrow(/only read when NODE_ENV is production/);
  });

  it("holds a staging server to the Airwallex sandbox, so it can never send real money", () => {
    expect(() => assertAirwallexEnvironment("production", "https://api-demo.airwallex.com", "staging")).not.toThrow();
    expect(() => assertAirwallexEnvironment("production", "https://api.airwallex.com", "staging")).toThrow(/not an Airwallex sandbox host/);
    expect(() => assertAirwallexEnvironment("production", "https://api.airwallex.com", "production")).not.toThrow();
    expect(() => assertAirwallexEnvironment("production", "https://api-demo.airwallex.com", "production")).toThrow(/production must use the live Airwallex/);
  });
});

describe("true/false switches", () => {
  it("unset is the default; true/false in any case; anything else stops the app", () => {
    expect(parseBooleanFlag("X", undefined, true)).toBe(true);
    expect(parseBooleanFlag("X", " ", false)).toBe(false);
    expect(parseBooleanFlag("X", "FALSE", true)).toBe(false);
    expect(parseBooleanFlag("X", "True", false)).toBe(true);
    for (const value of ["1", "0", "yes", "no", "on"]) expect(() => parseBooleanFlag("X", value, true), value).toThrow(/X must be true or false/);
  });
});

describe("required variables", () => {
  const always = { DATABASE_URL: "x", JWT_ACCESS_SECRET: "x", RESEND_API_KEY: "x", EMAIL_FROM: "x", SUPPORT_EMAIL: "x", AWS_REGION: "x", S3_BUCKET_NAME: "x", AIRWALLEX_WEBHOOK_SECRET: "x" };

  it("are all named at once, more of them in production, values never in the message", () => {
    expect(missingRequiredEnv(always, false)).toEqual([]);
    expect(missingRequiredEnv({ ...always, DATABASE_URL: " ", S3_BUCKET_NAME: "" }, false)).toEqual(["DATABASE_URL", "S3_BUCKET_NAME"]);
    expect(missingRequiredEnv(always, true)).toEqual([
      "REDIS_URL",
      "PORTAL_URL",
      "ADMIN_PORTAL_URL",
      "AGENT_PORTAL_URL",
      "API_PUBLIC_URL",
      "OTP_HMAC_SECRET",
      "EMAIL_UNSUBSCRIBE_SECRET",
      "SECURITY_ALERT_EMAILS",
      "FIELD_ENCRYPTION_KEYS",
      "BLIND_INDEX_KEY",
    ]);
    expect(missingEnvMessage(["A"])).toBe("Missing required env var: A");
    expect(missingEnvMessage(["A", "B"])).toBe("Missing required env vars: A, B");
  });

  it("the docs' username and password, when the docs are on in production", () => {
    expect(missingRequiredEnv({ ...always, DOCS_ENABLED: "true" }, false)).toEqual([]);
    expect(missingRequiredEnv({ ...always, DOCS_ENABLED: "true" }, true)).toEqual(expect.arrayContaining(["DOCS_USERNAME", "DOCS_PASSWORD"]));
    expect(missingRequiredEnv({ ...always, DOCS_ENABLED: "false" }, true)).not.toContain("DOCS_PASSWORD");
  });
});

describe("the API docs outside development", () => {
  it("only on staging, with a real password and a username basic auth can carry", () => {
    expect(() => assertDocsConfig(false, "production", "", "")).not.toThrow();
    expect(() => assertDocsConfig(true, "staging", "mobile", "p".repeat(16))).not.toThrow();
    expect(() => assertDocsConfig(true, "production", "mobile", "p".repeat(16))).toThrow(/refused in production/);
    expect(() => assertDocsConfig(true, null, "mobile", "p".repeat(16))).toThrow(/Remove it/);
    expect(() => assertDocsConfig(true, "staging", "mobile", "p".repeat(15))).toThrow(/at least 16 characters/);
    expect(() => assertDocsConfig(true, "staging", "mo:bile", "p".repeat(16))).toThrow(/colon/);
    expect(() => assertDocsConfig(true, "staging", "mobile", "replace-with-a-docs-password")).toThrow(/example value/);
  });
});

describe("REDIS_URL in production", () => {
  const PASSWORD = "a1".repeat(48);

  it("anything outside production (development and tests use a local plain Redis)", () => {
    for (const url of ["redis://localhost:6379", "redis://127.0.0.1:6379/15", "not a url", undefined]) {
      expect(() => assertRedisUrlConfig(url, false, null), String(url)).not.toThrow();
    }
  });

  it("TLS (rediss://) to any host, on staging and production", () => {
    for (const appEnv of ["staging", "production"] as const) {
      expect(() => assertRedisUrlConfig("rediss://redis.example.test:6379", true, appEnv)).not.toThrow();
      expect(() => assertRedisUrlConfig(`rediss://:${PASSWORD}@cache.example.test:6379`, true, appEnv)).not.toThrow();
    }
  });

  it("plain redis:// only on staging, only to the host exactly 'redis', only with a real password", () => {
    expect(() => assertRedisUrlConfig(`redis://:${PASSWORD}@redis:6379`, true, "staging")).not.toThrow();
    expect(() => assertRedisUrlConfig(`redis://:${PASSWORD}@redis:6379`, true, "production")).toThrow(/must use rediss:\/\//);
    for (const host of ["localhost", "127.0.0.1", "[::1]", "redis.internal", "redis-1", "myredis", "cache.example.test", "10.0.0.5"]) {
      expect(() => assertRedisUrlConfig(`redis://:${PASSWORD}@${host}:6379`, true, "staging"), host).toThrow(/must use rediss:\/\//);
    }
    expect(() => assertRedisUrlConfig("redis://redis:6379", true, "staging")).toThrow(/must carry a password/);
    expect(() => assertRedisUrlConfig("redis://:short@redis:6379", true, "staging")).toThrow(/at least 32 characters/);
    expect(() => assertRedisUrlConfig("redis://:replace-with-a-long-random-redis-password@redis:6379", true, "staging")).toThrow(/example value/);
  });

  it("refuses another scheme or a malformed URL, and never repeats the URL or its password", () => {
    const secret = "s3cr3t".repeat(8);
    for (const url of [`http://:${secret}@redis:6379`, `:${secret}@redis`, "", undefined, `redis://:${secret}%zz@redis:6379`]) {
      let message = "";
      try {
        assertRedisUrlConfig(url, true, "staging");
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, String(url)).toMatch(/REDIS_URL/);
      expect(message).not.toContain(secret);
    }
  });
});

describe("the real config module", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const production: Record<string, string> = {
    NODE_ENV: "production",
    PORTAL_URL: "https://portal.example.test",
    ADMIN_PORTAL_URL: "https://admin.example.test",
    AGENT_PORTAL_URL: "https://agent.example.test",
    DEV_EMAIL_OUTBOX: "false",
    JWT_ACCESS_SECRET: "j".repeat(48),
    OTP_HMAC_SECRET: "o".repeat(48),
    EMAIL_UNSUBSCRIBE_SECRET: "u".repeat(48),
    API_PUBLIC_URL: "https://api.portal.example",
    AIRWALLEX_BASE_URL: "https://api.airwallex.com",
    // Production requires TLS to Redis; a .test host never resolves, and nothing here connects.
    REDIS_URL: "rediss://redis.example.test:6379",
  };
  const load = async (overrides: Record<string, string> = {}) => {
    vi.resetModules();
    for (const [key, value] of Object.entries({ ...production, ...overrides })) vi.stubEnv(key, value);
    return import("../../src/config/env");
  };

  it("refuses to start with a missing or misspelled NODE_ENV", async () => {
    await expect(load({ NODE_ENV: "" })).rejects.toThrow(/NODE_ENV must be exactly/);
    await expect(load({ NODE_ENV: "prod" })).rejects.toThrow(/NODE_ENV must be exactly/);
  });

  it("exports one isProduction, true only for production", async () => {
    expect((await load()).isProduction).toBe(true);
    const dev = await load({ NODE_ENV: "development", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" });
    expect(dev.isProduction).toBe(false);
    expect((dev as Record<string, unknown>).isProd).toBeUndefined();
    const test = await load({ NODE_ENV: "test", AIRWALLEX_BASE_URL: "https://api.sandbox.airwallex.com" });
    expect(test.isProduction).toBe(false);
  });

  it("in production: a JWT secret that is the example value, or short, stops the app", async () => {
    await expect(load({ JWT_ACCESS_SECRET: "replace-with-a-long-random-secret" })).rejects.toThrow(/JWT_ACCESS_SECRET is still the example value/);
    await expect(load({ JWT_ACCESS_SECRET: "short-secret" })).rejects.toThrow(/JWT_ACCESS_SECRET must be at least 32 characters/);
    expect((await load()).env.JWT_ACCESS_SECRET).toBe("j".repeat(48));
  });

  it("in production: the OTP secret may not be the example value either", async () => {
    await expect(load({ OTP_HMAC_SECRET: "replace-with-another-long-random-secret" })).rejects.toThrow(/OTP_HMAC_SECRET/);
  });

  it("in production: all three portal URLs are required, and an invalid one is fatal", async () => {
    await expect(load({ PORTAL_URL: "" })).rejects.toThrow(/Missing required env var: PORTAL_URL/);
    await expect(load({ ADMIN_PORTAL_URL: "" })).rejects.toThrow(/Missing required env var: ADMIN_PORTAL_URL/);
    await expect(load({ AGENT_PORTAL_URL: "" })).rejects.toThrow(/Missing required env var: AGENT_PORTAL_URL/);
    await expect(load({ ADMIN_PORTAL_URL: "not a url" })).rejects.toThrow(/not a valid http\(s\) URL/);
  });

  it("the allowlist comes from all three URLs; with a list, emails link to the first entry", async () => {
    const { env } = await load({ PORTAL_URL: "https://app.example.test,https://www.example.test/", ADMIN_PORTAL_URL: "https://admin.example.test" });
    expect(env.CORS_ALLOWED_ORIGINS).toEqual(["https://app.example.test", "https://www.example.test", "https://admin.example.test", "https://agent.example.test"]);
    expect(env.PORTAL_URL).toBe("https://app.example.test");
    expect(env.ADMIN_PORTAL_URL).toBe("https://admin.example.test");
  });

  it("TRUST_PROXY defaults to 0 and is read as a number; a bad value stops the app", async () => {
    expect((await load()).env.TRUST_PROXY).toBe(0);
    expect((await load({ TRUST_PROXY: "1" })).env.TRUST_PROXY).toBe(1);
    await expect(load({ TRUST_PROXY: "true" })).rejects.toThrow(/TRUST_PROXY/);
  });

  it("JSON_BODY_LIMIT and REQUEST_TIMEOUT_MS have explicit defaults", async () => {
    const { env } = await load();
    expect(env.JSON_BODY_LIMIT).toBe("100kb");
    expect(env.REQUEST_TIMEOUT_MS).toBe(60_000);
  });

  it("REDIS_URL is required in production: a server never quietly talks to localhost", async () => {
    await expect(load({ REDIS_URL: "" })).rejects.toThrow(/Missing required env var: REDIS_URL/);
  });

  it("REDIS_URL: plain redis:// stops production, and starts staging only for its own 'redis' container with a password", async () => {
    const staging = { APP_ENV: "staging", AIRWALLEX_BASE_URL: "https://api-demo.airwallex.com" };
    const password = "a1".repeat(48);
    await expect(load({ REDIS_URL: "redis://localhost:6379" })).rejects.toThrow(/must use rediss:\/\//);
    await expect(load({ REDIS_URL: `redis://:${password}@redis:6379` })).rejects.toThrow(/must use rediss:\/\//);
    await expect(load({ ...staging, REDIS_URL: `redis://:${password}@localhost:6379` })).rejects.toThrow(/must use rediss:\/\//);
    await expect(load({ ...staging, REDIS_URL: "redis://redis:6379" })).rejects.toThrow(/must carry a password/);
    expect((await load({ ...staging, REDIS_URL: `redis://:${password}@redis:6379` })).env.REDIS_URL).toBe(`redis://:${password}@redis:6379`);
  });

  it("names every missing variable in one error", async () => {
    await expect(load({ PORTAL_URL: "", API_PUBLIC_URL: "", SUPPORT_EMAIL: "" })).rejects.toThrow("Missing required env vars: SUPPORT_EMAIL, PORTAL_URL, API_PUBLIC_URL");
  });

  it("a staging server starts on the Airwallex sandbox and refuses the live one", async () => {
    const staging = await load({ APP_ENV: "staging", AIRWALLEX_BASE_URL: "https://api-demo.airwallex.com" });
    expect(staging.APP_ENV).toBe("staging");
    expect(staging.isProduction).toBe(true);
    await expect(load({ APP_ENV: "staging", AIRWALLEX_BASE_URL: "https://api.airwallex.com" })).rejects.toThrow(/not an Airwallex sandbox host/);
    // Stubs last until the test ends, so the default is asked for explicitly.
    expect((await load({ APP_ENV: "" })).APP_ENV).toBe("production");
  });

  it("the docs: on for a staging server that asks, with its credentials; refused in production", async () => {
    const docs = { APP_ENV: "staging", AIRWALLEX_BASE_URL: "https://api-demo.airwallex.com", DOCS_ENABLED: "true", DOCS_USERNAME: "mobile", DOCS_PASSWORD: "d".repeat(20) };
    const { env } = await load(docs);
    expect(env).toMatchObject({ DOCS_ENABLED: true, DOCS_USERNAME: "mobile", DOCS_PASSWORD: "d".repeat(20) });
    await expect(load({ ...docs, DOCS_PASSWORD: "" })).rejects.toThrow(/Missing required env var: DOCS_PASSWORD/);
    await expect(load({ APP_ENV: "", AIRWALLEX_BASE_URL: "https://api.airwallex.com", DOCS_PASSWORD: "d".repeat(20) })).rejects.toThrow(/refused in production/);
    expect((await load({ APP_ENV: "", AIRWALLEX_BASE_URL: "https://api.airwallex.com", DOCS_ENABLED: "" })).env.DOCS_ENABLED).toBe(false);
  });

  it("S3: AWS with the default credential chain unless a local endpoint (with its keys) is named", async () => {
    const aws = await load({ S3_ENDPOINT: "", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "" });
    expect(aws.env.S3_ENDPOINT).toBeUndefined();
    expect(aws.env.S3_STATIC_CREDENTIALS).toBeUndefined();
    const minio = await load({ S3_ENDPOINT: "http://localhost:9000", AWS_ACCESS_KEY_ID: "minio", AWS_SECRET_ACCESS_KEY: "minio-secret" });
    expect(minio.env.S3_ENDPOINT).toBe("http://localhost:9000");
    expect(minio.env.S3_STATIC_CREDENTIALS).toEqual({ accessKeyId: "minio", secretAccessKey: "minio-secret" });
    await expect(load({ S3_ENDPOINT: "http://localhost:9000", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "" })).rejects.toThrow(/S3_ENDPOINT is set/);
  });

  it("RUN_BACKGROUND_JOBS is on unless switched off, and a typo stops the app", async () => {
    expect((await load()).env.RUN_BACKGROUND_JOBS).toBe(true);
    expect((await load({ RUN_BACKGROUND_JOBS: "false" })).env.RUN_BACKGROUND_JOBS).toBe(false);
    await expect(load({ RUN_BACKGROUND_JOBS: "no" })).rejects.toThrow(/RUN_BACKGROUND_JOBS must be true or false/);
  });
});
