import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { deleteTicketsFor } from "../../scripts/lib/cleanupTickets";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";
import { createAdmin, createUser } from "../factories/users";

// cleanup-test-accounts must remove a test account's tickets before the investor and the user (RESTRICT foreign keys), although the
// thread tables refuse UPDATE and DELETE.

async function openWithFile(userId: string) {
  const presign = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(userId)).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 100 });
  await storeSample(presign.body.objectKey, "application/pdf");
  const res = await request(app)
    .post("/tickets")
    .set(authHeaderFor(userId))
    .send({ issueType: "general", subject: "s", message: "m", attachments: [{ objectKey: presign.body.objectKey, fileName: "a.pdf" }] });
  expect(res.status).toBe(201);
  return res.body.ticket.id as string;
}

describe("cleanup-test-accounts: support tickets", () => {
  it("removes an investor's tickets with their messages, files and notes; leaves another investor's, and puts the append-only triggers back", async () => {
    const { user, investorProfile } = await createUser();
    const other = await createUser();
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const mine = await openWithFile(user.id);
    const theirs = await openWithFile(other.user.id);
    await request(app).post(`/admin/tickets/${mine}/notes`).set(authHeaderFor(admin.id, { roles: ["admin"] })).send({ body: "n" });

    await prisma.$transaction(async (tx) => {
      expect(await deleteTicketsFor(tx, user.id, investorProfile.id)).toBe(1);
      await tx.userRole.deleteMany({ where: { userId: user.id } });
      await tx.investorProfile.delete({ where: { id: investorProfile.id } });
      await tx.user.delete({ where: { id: user.id } });
    });
    expect(await prisma.user.count({ where: { id: user.id } })).toBe(0);
    expect(await prisma.supportTicket.count({ where: { id: mine } })).toBe(0);
    expect(await prisma.supportTicket.count({ where: { id: theirs } })).toBe(1);
    expect(await prisma.ticketMessage.count({ where: { ticketId: mine } })).toBe(0);
    expect(await prisma.ticketAttachment.count({ where: { ticketId: mine } })).toBe(0);
    expect(await prisma.ticketInternalNote.count({ where: { ticketId: mine } })).toBe(0);
    expect(await prisma.ticketMessage.count({ where: { ticketId: theirs } })).toBe(1);
    // The triggers are on again.
    await expect(prisma.ticketMessage.delete({ where: { id: (await prisma.ticketMessage.findFirstOrThrow({ where: { ticketId: theirs } })).id } })).rejects.toThrow();
  });

  it("for an admin: what they wrote on other tickets goes, tickets assigned to them are unassigned, nothing else changes", async () => {
    const { user } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["admin"] });
    const headers = authHeaderFor(admin.id, { roles: ["admin"] });
    const id = await openWithFile(user.id);
    await request(app).post(`/admin/tickets/${id}/assign`).set(headers).send({ assigneeId: admin.id });
    await request(app).post(`/admin/tickets/${id}/replies`).set(headers).send({ message: "hello" });
    await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: "n" });

    await prisma.$transaction(async (tx) => {
      await tx.notification.deleteMany({ where: { userId: admin.id } }); // the script does this earlier (step 7)
      expect(await deleteTicketsFor(tx, admin.id, null)).toBe(0);
      await tx.userRole.deleteMany({ where: { userId: admin.id } });
      await tx.user.delete({ where: { id: admin.id } });
    });
    const ticket = await prisma.supportTicket.findUniqueOrThrow({ where: { id } });
    expect(ticket.assignedTo).toBeNull();
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(1);
    expect(await prisma.ticketInternalNote.count({ where: { ticketId: id } })).toBe(0);
  });

  it("the script calls it before it deletes the investor and the user", () => {
    const source = readFileSync("scripts/cleanup-test-accounts.ts", "utf8");
    const tickets = source.indexOf("deleteTicketsFor(tx, userId");
    expect(tickets).toBeGreaterThan(-1);
    expect(tickets).toBeLessThan(source.indexOf("tx.investorProfile.delete("));
    expect(tickets).toBeLessThan(source.indexOf("tx.user.delete("));
  });
});
