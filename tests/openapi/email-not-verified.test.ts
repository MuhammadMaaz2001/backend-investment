import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { openApiDocument } from "../../src/openapi/document";
import { EMAIL_VERIFIED_OPERATIONS } from "../../src/openapi/emailVerifiedOperations";
import { createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// An investor with an unconfirmed email address is answered 403 EMAIL_NOT_VERIFIED, and the OpenAPI document says so on exactly the
// requests that do. Every investor route (from the reviewed route inventory) is really called.

type Method = "get" | "post" | "put" | "patch" | "delete";

const investorRoutes = readFileSync(path.resolve(__dirname, "../security/route-inventory.snapshot.txt"), "utf8")
  .split("\n")
  .map((line) => /^(GET|POST|PUT|PATCH|DELETE) (\S+)\s+investor,premium_investor\b/.exec(line))
  .filter((m): m is RegExpExecArray => m !== null)
  .map((m) => ({ method: m[1].toLowerCase() as Method, path: m[2].replace(/:(\w+)/g, "{$1}") }));

const listed = new Set(EMAIL_VERIFIED_OPERATIONS.map(([p, m]) => `${m} ${p}`));

// What a request needs to get past validation to the service. A write with a required body is refused by validation first.
const concrete = (route: string) =>
  route.replace("{kind}", "agreement").replace(/\{\w+\}/g, () => randomUUID()) + (route.endsWith("/bank-account/requirements") ? "?country=GB" : "");

describe("403 EMAIL_NOT_VERIFIED", () => {
  it("every listed request is an investor route (an empty or stale list would make the checks below vacuous)", () => {
    expect(investorRoutes.length).toBeGreaterThan(60);
    const routes = new Set(investorRoutes.map((r) => `${r.method} ${r.path}`));
    expect([...listed].filter((op) => !routes.has(op))).toEqual([]);
  });

  it("is what the routes answer an unverified investor, with the same message, on the listed requests and no other", async () => {
    const { user } = await createUser({ emailVerified: false, status: "pending_kyc" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const wrong: string[] = [];
    for (const { method, path: route } of investorRoutes) {
      const res = await request(app)[method](concrete(route)).set(headers).send(method === "get" ? undefined : {});
      const op = `${method} ${route}`;
      const code = res.body?.error?.code;
      if (code === "EMAIL_NOT_VERIFIED") {
        expect(res.status, op).toBe(403);
        expect(res.body.error.message, op).toBe("Verify your email before continuing");
        if (!listed.has(op)) wrong.push(`${op}: answers it but is not listed`);
      } else if (listed.has(op) && !(method !== "get" && res.status === 422)) {
        wrong.push(`${op}: listed but answered ${res.status} ${code ?? ""}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("is named in the 403 of exactly the listed operations in the OpenAPI document", () => {
    const named: string[] = [];
    for (const [route, item] of Object.entries(openApiDocument.paths ?? {})) {
      for (const [method, operation] of Object.entries(item as Record<string, { responses?: Record<string, { description?: string }> }>)) {
        if (operation?.responses?.["403"]?.description?.includes("EMAIL_NOT_VERIFIED")) named.push(`${method} ${route}`);
      }
    }
    expect(named.sort()).toEqual([...listed].sort());
  });
});
