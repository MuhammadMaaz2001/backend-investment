import { describe, expect, it } from "vitest";
import { assertLocalS3, bucketCorsRules } from "../../scripts/lib/bucketSetup";

// The bucket setup script is local-only and allows the app's own origins, never "*".

describe("setup-s3-bucket guards", () => {
  it("runs only against a local endpoint outside production", () => {
    expect(() => assertLocalS3("http://localhost:9000", false)).not.toThrow();
    expect(() => assertLocalS3("http://127.0.0.1:9000", false)).not.toThrow();
    expect(() => assertLocalS3("http://localhost:9000", true)).toThrow(/production/);
    expect(() => assertLocalS3("https://s3.eu-west-2.amazonaws.com", false)).toThrow(/local endpoint/);
    expect(() => assertLocalS3("https://portal.s3.amazonaws.com", false)).toThrow(/local endpoint/);
    expect(() => assertLocalS3(undefined, false)).toThrow(/not set/);
    expect(() => assertLocalS3("not a url", false)).toThrow(/not a valid URL/);
  });

  it("takes the CORS origins from the allowlist and never uses a wildcard", () => {
    const rules = bucketCorsRules(["http://localhost:3000", "http://localhost:3001"]);
    expect(rules).toHaveLength(1);
    expect(rules[0].AllowedOrigins).toEqual(["http://localhost:3000", "http://localhost:3001"]);
    expect(rules[0].AllowedOrigins).not.toContain("*");
    expect(rules[0].AllowedHeaders).not.toContain("*");
    expect(() => bucketCorsRules([])).toThrow(/nothing to allow/);
    expect(() => bucketCorsRules(["*"])).toThrow(/wildcard/);
  });
});
