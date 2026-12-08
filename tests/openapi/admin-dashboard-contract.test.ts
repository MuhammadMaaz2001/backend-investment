import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { openApiDocument } from "../../src/openapi/document";
import { getOpenApiDocument } from "../helpers/openapi";

// The contract frontends generate their clients from must describe the dashboard, the investor
// directory, the new list filters and the links on stuck records and findings.

type Operation = { parameters?: { in?: string; name?: string }[]; responses?: Record<string, { content?: Record<string, { schema?: unknown }> }> };
const operation = (path: string, method: "get" | "post" = "get") => ((openApiDocument.paths as Record<string, Record<string, Operation>>)[path] ?? {})[method];
const queryNames = (path: string) => (operation(path)?.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name);

describe("OpenAPI describes the admin dashboard and investor directory", () => {
  it("documents the three new endpoints", () => {
    expect(operation("/admin/dashboard")).toBeDefined();
    expect(operation("/admin/investors")).toBeDefined();
    expect(operation("/admin/investors/{investorId}")).toBeDefined();
    for (const path of ["/admin/dashboard", "/admin/investors", "/admin/investors/{investorId}"]) {
      expect(operation(path)?.responses?.["200"]?.content?.["application/json"]?.schema, path).toBeDefined();
    }
  });

  it("lists every query parameter of the directory and every new list filter", () => {
    expect(queryNames("/admin/investors")).toEqual(expect.arrayContaining(["search", "kycStatus", "premium", "bankStatus", "sort", "order", "page", "pageSize"]));
    expect(queryNames("/admin/compliance/queue")).toContain("awaitingReview");
    expect(queryNames("/admin/payments/reconciliations")).toContain("needsReview");
    expect(queryNames("/admin/refunds")).toContain("needsAttention");
    expect(queryNames("/admin/investments")).toEqual(expect.arrayContaining(["waitingOverDays", "bankNotValidated"]));
  });

  it("puts links on every stuck record and every finding", () => {
    const text = JSON.stringify(openApiDocument);
    // RecordLinks is one shared component, referenced by both responses.
    const components = (openApiDocument.components?.schemas ?? {}) as Record<string, { properties?: Record<string, unknown> }>;
    expect(Object.keys(components.RecordLinks?.properties ?? {}).sort()).toEqual(
      ["investmentId", "investmentRef", "paymentTransactionId", "reconciliationId", "refundId", "settlesId", "settlesType"].sort(),
    );
    expect((text.match(/#\/components\/schemas\/RecordLinks/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it("is part of the API description, with those paths in it", async () => {
    const res = await getOpenApiDocument();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.paths)).toEqual(expect.arrayContaining(["/admin/dashboard", "/admin/investors", "/admin/investors/{investorId}"]));
  });
});
