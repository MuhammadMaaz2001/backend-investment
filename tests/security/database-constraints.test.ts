import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";

// Migration 20261011100000: the database itself refuses what the application already refuses.

const insertUser = (email: string) =>
  prisma.$executeRaw`INSERT INTO users (id, email, password, status, email_verified, created_at, updated_at) VALUES (${randomUUID()}::uuid, ${email}, 'x', 'active'::"UserStatus", true, now(), now())`;

describe("users.email", () => {
  it("refuses an address that is not already trimmed and lower-case (CHECK users_email_normalised_chk)", async () => {
    for (const bad of ["Mixed@Example.com", " padded@example.com", "padded2@example.com ", "UPPER@EXAMPLE.COM"]) {
      await expect(insertUser(bad), bad).rejects.toThrow(/users_email_normalised_chk/);
    }
    await expect(insertUser("fine@example.com")).resolves.toBe(1);
  });

  it("an update cannot make it un-normalised either", async () => {
    const { user } = await createUser();
    await expect(prisma.$executeRaw`UPDATE users SET email = 'Changed@Example.com' WHERE id = ${user.id}::uuid`).rejects.toThrow(/users_email_normalised_chk/);
  });

  it("the unique index on lower(email) exists, and a plain duplicate is refused", async () => {
    const index = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE indexname = 'users_email_lower_key'`;
    expect(index[0].indexdef).toMatch(/CREATE UNIQUE INDEX users_email_lower_key ON public\.users .*lower\(/);
    await insertUser("twice@example.com");
    await expect(insertUser("twice@example.com")).rejects.toThrow();
  });
});

describe("user_roles: one super_admin", () => {
  it("a second super_admin row is refused by the database, even written around the application", async () => {
    const { user: first } = await createAdmin({ roles: ["super_admin"] });
    const { user: second } = await createAdmin({ roles: ["admin"] });
    await expect(prisma.userRole.create({ data: { userId: second.id, roleKey: "super_admin" } })).rejects.toThrow(/user_roles_single_super_admin_key|Unique constraint/);
    expect(await prisma.userRole.count({ where: { roleKey: "super_admin" } })).toBe(1);
    expect((await prisma.userRole.findFirstOrThrow({ where: { roleKey: "super_admin" } })).userId).toBe(first.id);
  });

  it("other roles can be held by many users", async () => {
    await createAdmin({ roles: ["admin"] });
    await createAdmin({ roles: ["admin"] });
    expect(await prisma.userRole.count({ where: { roleKey: "admin" } })).toBe(2);
  });
});
