import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { ADMIN_ROLES } from "../../src/config/constants";
import { REPORT_ACCESS_ROLES, REPORT_KINDS } from "../../src/reports/kinds";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createAgent } from "../factories/agents";
import { createAdminWith } from "../factories/refunds";
import { madeReport, reportApi, thisMonth, today } from "../factories/reports";

// Every report kind, every role: inside the kind's roles a report is asked for, listed, opened and downloaded; outside them each of those is 403.

describe("each kind's roles, for every kind", () => {
  it("a role outside the kind gets 403 asking for it, listing it by name, opening it and downloading it, and never sees it in the list", async () => {
    const { user } = await createUser();
    const agent = await createAgent();
    // One admin per role (there is only ever one super admin).
    const adminOf = new Map<string, Awaited<ReturnType<typeof createAdminWith>>>();
    for (const role of ADMIN_ROLES) adminOf.set(role, await createAdminWith([role]));
    for (const def of REPORT_KINDS) {
      const body = def.input === "as_of" ? { kind: def.kind, asOf: today() } : { kind: def.kind, month: thisMonth() };
      // A fresh maker per kind (each admin may ask for ten an hour); a kind's first role is never the super admin.
      expect(def.roles[0], def.kind).not.toBe("super_admin");
      const { id } = await madeReport(body, await createAdminWith([def.roles[0]]));
      const file = await prisma.reportFile.findFirstOrThrow({ where: { reportId: id } });
      for (const role of def.roles) {
        const who = adminOf.get(role)!;
        expect((await reportApi.get(who, id)).status, `${def.kind} ${role}`).toBe(200);
        expect((await reportApi.download(who, id, file.id)).status, `${def.kind} ${role}`).toBe(200);
      }
      for (const role of ADMIN_ROLES.filter((r) => !def.roles.includes(r))) {
        const who = adminOf.get(role)!;
        const label = `${def.kind} ${role}`;
        expect((await reportApi.request(who, body)).status, label).toBe(403);
        expect((await reportApi.list(who, { kind: def.kind })).status, label).toBe(403);
        expect((await reportApi.get(who, id)).status, label).toBe(403);
        expect((await reportApi.download(who, id, file.id)).status, label).toBe(403);
        expect((await reportApi.list(who)).body.reports.map((r: { id: string }) => r.id), label).not.toContain(id);
      }
      for (const who of [{ headers: authHeaderFor(user.id) }, agent]) {
        expect((await reportApi.get(who, id)).status, def.kind).toBe(403);
        expect((await reportApi.download(who, id, file.id)).status, def.kind).toBe(403);
      }
    }
    expect([...REPORT_ACCESS_ROLES].sort()).toEqual(["admin", "compliance_admin", "finance_admin", "super_admin"]);
  }, 120_000);
});
