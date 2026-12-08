import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { app } from "../../src/app";
import { mountApiDocs } from "../../src/openapi/serve";
import { credentialsMatch } from "../../src/security/basicAuth";
import { errorHandler } from "../../src/errors/errorHandler";

// The API docs on a staging server (DOCS_ENABLED): every docs path behind HTTP basic auth. Under test, as in production, app.ts mounts none.

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const credentials = { username: "mobile-dev", password: "a-docs-password-for-tests" };

function protectedDocsApp() {
  const docs = express();
  docs.set("trust proxy", 0);
  mountApiDocs(docs, credentials);
  docs.use(errorHandler);
  return docs;
}

describe("basic auth for the API docs", () => {
  it("matches only the exact username and password", () => {
    expect(credentialsMatch(basic("mobile-dev", "a-docs-password-for-tests"), credentials.username, credentials.password)).toBe(true);
    expect(credentialsMatch(basic("mobile-dev", "a-docs-password-for-test"), credentials.username, credentials.password)).toBe(false);
    expect(credentialsMatch(basic("Mobile-dev", "a-docs-password-for-tests"), credentials.username, credentials.password)).toBe(false);
    expect(credentialsMatch(basic("", ""), credentials.username, credentials.password)).toBe(false);
    expect(credentialsMatch(undefined, credentials.username, credentials.password)).toBe(false);
    expect(credentialsMatch("Bearer abc", credentials.username, credentials.password)).toBe(false);
    expect(credentialsMatch("Basic !!!", credentials.username, credentials.password)).toBe(false);
    // A password containing a colon is fine: only the first colon separates the username.
    expect(credentialsMatch(basic("u", "p:with:colons-long"), "u", "p:with:colons-long")).toBe(true);
  });

  it("every docs path asks for credentials, refuses wrong ones, and serves the right ones", async () => {
    const docs = protectedDocsApp();
    for (const path of ["/openapi.json", "/openapi/investor.json", "/openapi/admin.json", "/openapi/agent.json", "/docs/"]) {
      const anonymous = await request(docs).get(path);
      expect(anonymous.status, path).toBe(401);
      expect(anonymous.headers["www-authenticate"], path).toMatch(/^Basic realm="Investment Portal API docs"/);
      expect((await request(docs).get(path).set("Authorization", basic("mobile-dev", "wrong-password-xxxx"))).status, path).toBe(401);
      expect((await request(docs).get(path).set("Authorization", basic(credentials.username, credentials.password))).status, path).toBe(200);
    }
    const investor = await request(docs).get("/openapi/investor.json").set("Authorization", basic(credentials.username, credentials.password));
    expect(investor.body.openapi).toMatch(/^3\./);
  });

  it("failed attempts are rate-limited per address", async () => {
    const docs = protectedDocsApp();
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await request(docs).get("/openapi.json").set("Authorization", basic("x", "y"))).status;
    expect(last).toBe(429);
  });

  it("the app itself serves no docs outside development", async () => {
    for (const path of ["/openapi.json", "/openapi/investor.json", "/docs/"]) expect((await request(app).get(path)).status, path).toBe(404);
  });
});
