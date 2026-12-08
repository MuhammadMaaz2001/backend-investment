import { describe, expect, it } from "vitest";
import { NOTIFICATION_LINK_TYPES, NOTIFICATION_RULES } from "../../src/notifications/rules";
import { getOpenApiDocument } from "../helpers/openapi";

// A bell item's link.type is one of the kinds the rules table can produce; the contract must list every one of them (it once lacked report,
// statement_batch, commission and agent, so a generated client could not type an admin's "report ready" item).

describe("notification link types in the contract", () => {
  it("every link type a rule uses is in NOTIFICATION_LINK_TYPES, and the contract lists exactly those", async () => {
    const used = new Set(Object.values(NOTIFICATION_RULES).flatMap((rule) => (rule.link ? [rule.link.type] : [])));
    for (const type of used) expect(NOTIFICATION_LINK_TYPES, type).toContain(type);
    expect(used.has("report")).toBe(true);

    const { body } = await getOpenApiDocument();
    const enums: string[][] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const n = node as Record<string, unknown>;
      const link = (n.properties as Record<string, any> | undefined)?.link;
      if (link && (n.properties as Record<string, unknown>).read !== undefined) {
        const linkSchema = link.anyOf ? link.anyOf.find((s: { type?: string }) => s.type === "object") : link;
        if (linkSchema?.properties?.type?.enum) enums.push(linkSchema.properties.type.enum);
      }
      for (const v of Object.values(n)) walk(v);
    };
    walk(body);
    expect(enums.length).toBeGreaterThan(0);
    for (const e of enums) expect([...e].sort()).toEqual([...NOTIFICATION_LINK_TYPES].sort());
  });
});
