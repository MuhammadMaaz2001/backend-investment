import { describe, expect, it } from "vitest";
import { openApiDocument } from "../../src/openapi/document";

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

// Guards against exactly the bug that broke gen:api for both frontends: /investments/{id}
// was registered in openapi/document.ts with a `{id}` path template but its `get`/`patch`
// operations never declared `requestParams: { path: ... }`, so the generated OpenAPI document
// had a path parameter in the URL template with no matching entry in that operation's
// `parameters` array — invalid per the OpenAPI spec, and both frontends' codegen (rtk-query-
// codegen-openapi / openapi-typescript) refused to produce a client from it. This test reads
// the SAME document object GET /openapi.json serves (not a hand-maintained list of paths — a
// route someone adds in the future is covered automatically) and fails loudly if any
// path-templated route is ever added without declaring every one of its parameters again.
describe("OpenAPI document — every path parameter is declared", () => {
  it("every {param} in a path template has a matching path-parameter entry on every operation", () => {
    const problems: string[] = [];

    for (const [path, pathItem] of Object.entries(openApiDocument.paths ?? {})) {
      const templateParams = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      if (templateParams.length === 0) continue;

      for (const method of HTTP_METHODS) {
        const op = (pathItem as Record<string, unknown>)[method] as
          | { parameters?: { in?: string; name?: string }[] }
          | undefined;
        if (!op) continue;

        const declared = (op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name);
        const missing = templateParams.filter((p) => !declared.includes(p));
        if (missing.length > 0) {
          problems.push(`${method.toUpperCase()} ${path} — missing path param(s): ${missing.join(", ")}`);
        }
      }
    }

    expect(problems).toEqual([]);
  });
});
