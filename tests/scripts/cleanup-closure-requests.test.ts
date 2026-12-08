import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { deleteClosureRequestsFor } from "../../scripts/lib/cleanupClosureRequests";
import { createUser } from "../factories/users";

// cleanup-test-accounts must remove a test account's closure requests before the user (ON DELETE RESTRICT).

async function requestFor(userId: string, status: "pending" | "approved") {
  const now = new Date();
  return prisma.accountClosureRequest.create({
    data:
      status === "pending"
        ? { userId, requestedAt: now, createdAt: now, updatedAt: now }
        : { userId, status, requestedAt: now, decidedBy: userId, decidedAt: now, createdAt: now, updatedAt: now },
  });
}

describe("cleanup-test-accounts: account closure requests", () => {
  it("the user cannot be deleted while it has closure requests (the foreign key restricts it)", async () => {
    const { user, investorProfile } = await createUser();
    await requestFor(user.id, "pending");
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await prisma.investorProfile.delete({ where: { id: investorProfile.id } });
    await expect(prisma.user.delete({ where: { id: user.id } })).rejects.toThrow();
  });

  it("deleting them first, pending and decided alike, lets the user go; another account's requests stay", async () => {
    const { user, investorProfile } = await createUser();
    const { user: other } = await createUser();
    await requestFor(user.id, "approved");
    await requestFor(other.id, "pending");

    await prisma.$transaction(async (tx) => {
      expect(await deleteClosureRequestsFor(tx, user.id)).toBe(1);
      await tx.userRole.deleteMany({ where: { userId: user.id } });
      await tx.investorProfile.delete({ where: { id: investorProfile.id } });
      await tx.user.delete({ where: { id: user.id } });
    });
    expect(await prisma.user.count({ where: { id: user.id } })).toBe(0);
    expect(await prisma.accountClosureRequest.count({ where: { userId: other.id } })).toBe(1);
  });

  it("the script calls it before it deletes the user, and still sits behind the local-database guard", () => {
    const source = readFileSync("scripts/cleanup-test-accounts.ts", "utf8");
    const guard = source.indexOf("assertLocalDatabaseUrl(process.env.DATABASE_URL)");
    const closure = source.indexOf("deleteClosureRequestsFor(tx, userId)");
    const userDelete = source.indexOf("tx.user.delete(");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(closure);
    expect(closure).toBeGreaterThan(-1);
    expect(closure).toBeLessThan(userDelete);
  });
});
