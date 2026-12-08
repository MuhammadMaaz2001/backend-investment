import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { auditEntriesFor, auditHistoryRefusal } from "../../scripts/lib/cleanupAuditGuard";
import { auditLog } from "../../src/lib/auditLog";
import { createUser } from "../factories/users";

// The cleanup script refuses an account that has audit-log entries unless told to keep them; an account with none is unaffected.

describe("cleanup-test-accounts: audit history", () => {
  it("counts entries naming the account as actor or subject, and none for an untouched account", async () => {
    const { user: busy } = await createUser();
    const { user: quiet } = await createUser();
    await auditLog(prisma, { actor: busy.id, action: "probe_actor", entity: "user", entityId: busy.id });
    await auditLog(prisma, { actor: null, action: "probe_subject", entity: "user", entityId: busy.id });
    expect(await auditEntriesFor(prisma, busy.id)).toBe(2);
    expect(await auditEntriesFor(prisma, quiet.id)).toBe(0);
  });

  it("says plainly what happened and how to proceed, without leaking anything else", () => {
    const text = auditHistoryRefusal("someone@test.example.local", 3);
    expect(text).toContain("3 audit-log entries");
    expect(text).toContain("--keep-audit-history");
    expect(text).toContain("Nothing was deleted");
  });

  it("deleting the account itself never touches its audit rows: there is no foreign key to fail on", async () => {
    const { user, investorProfile } = await createUser();
    await auditLog(prisma, { actor: user.id, action: "probe_kept", entity: "user", entityId: user.id });
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await prisma.investorProfile.delete({ where: { id: investorProfile.id } });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.auditLog.count({ where: { action: "probe_kept" } })).toBe(1);
  });
});
