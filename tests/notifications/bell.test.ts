import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { notify, notifyMany } from "../../src/notifications/service";
import { authHeaderFor } from "../helpers/auth";
import { createAdmin, createUser } from "../factories/users";

const LINK_ID = "11111111-1111-4111-8111-111111111111";

async function tell(userId: string, type: "investment.activated" | "kyc.approved" | "investor.payout_paid", payload: Record<string, unknown> = {}) {
  await prisma.$transaction((tx) => notify(tx, { type, userId, payload }));
}

describe("the investor bell: /notifications", () => {
  it("lists the caller's items newest first with a type, title, short text and link target, and never the payload", async () => {
    const { user } = await createUser();
    await tell(user.id, "kyc.approved", { kycId: LINK_ID, secret: "should never be shown" });
    await new Promise((r) => setTimeout(r, 5));
    await tell(user.id, "investment.activated", { investmentId: LINK_ID, amount: "123456.00" });

    const res = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(res.status).toBe(200);
    expect(res.body.unreadCount).toBe(2);
    expect(res.body.items.map((i: { type: string }) => i.type)).toEqual(["investment.activated", "kyc.approved"]);
    expect(res.body.items[0]).toEqual({
      id: expect.any(String),
      type: "investment.activated",
      title: "Investment activated",
      text: expect.any(String),
      link: { type: "investment", id: LINK_ID },
      read: false,
      createdAt: expect.any(String),
    });
    expect(res.body.items[1].link).toEqual({ type: "kyc", id: LINK_ID });
    expect(JSON.stringify(res.body)).not.toMatch(/should never be shown|123456/);
  });

  it("pages with a cursor and keeps the unread count", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 5; i += 1) {
      await tell(user.id, "investor.payout_paid", { investmentId: LINK_ID });
      await new Promise((r) => setTimeout(r, 3));
    }
    const first = await request(app).get("/notifications?limit=2").set(authHeaderFor(user.id));
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await request(app).get(`/notifications?limit=2&before=${first.body.nextCursor}`).set(authHeaderFor(user.id));
    const third = await request(app).get(`/notifications?limit=2&before=${second.body.nextCursor}`).set(authHeaderFor(user.id));
    const ids = [...first.body.items, ...second.body.items, ...third.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(5);
    expect(third.body.nextCursor).toBeNull();
    expect(third.body.unreadCount).toBe(5);
  });

  it("unread count, mark one read (audited), mark all read (audited)", async () => {
    const { user } = await createUser();
    await tell(user.id, "kyc.approved");
    await tell(user.id, "investment.activated", { investmentId: LINK_ID });
    await tell(user.id, "investor.payout_paid", { investmentId: LINK_ID });

    expect((await request(app).get("/notifications/unread-count").set(authHeaderFor(user.id))).body).toEqual({ unreadCount: 3 });
    const list = await request(app).get("/notifications").set(authHeaderFor(user.id));
    const one = list.body.items[0].id as string;

    const marked = await request(app).post(`/notifications/${one}/read`).set(authHeaderFor(user.id));
    expect(marked.status).toBe(200);
    expect(marked.body.notification).toMatchObject({ id: one, read: true });
    expect(marked.body.unreadCount).toBe(2);
    // Again: still 200, and no second audit entry.
    expect((await request(app).post(`/notifications/${one}/read`).set(authHeaderFor(user.id))).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "notification_read", entityId: one, actor: user.id } })).toBe(1);

    const all = await request(app).post("/notifications/read-all").set(authHeaderFor(user.id));
    expect(all.body).toEqual({ marked: 2, unreadCount: 0 });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "notifications_all_read", actor: user.id } });
    expect(JSON.parse(audit.details!)).toEqual({ count: 2 });
    expect((await request(app).get("/notifications/unread-count").set(authHeaderFor(user.id))).body.unreadCount).toBe(0);
  });

  it("is ownership-scoped: another investor's item is a 404 and is untouched; their list never shows it", async () => {
    const { user: mine } = await createUser();
    const { user: theirs } = await createUser();
    await tell(theirs.id, "kyc.approved");
    const theirRow = await prisma.notification.findFirstOrThrow({ where: { userId: theirs.id } });

    expect((await request(app).post(`/notifications/${theirRow.id}/read`).set(authHeaderFor(mine.id))).status).toBe(404);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirRow.id } })).read).toBe(false);
    expect((await request(app).get("/notifications").set(authHeaderFor(mine.id))).body.items).toEqual([]);
    // Mark-all by someone else touches only their own.
    await request(app).post("/notifications/read-all").set(authHeaderFor(mine.id));
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirRow.id } })).read).toBe(false);
  });

  it("shows only in-app rows (an email row is never a bell item)", async () => {
    const { user } = await createUser();
    await prisma.notification.create({ data: { userId: user.id, type: "investor.bank_details_changed", channel: "email", createdAt: new Date(), updatedAt: new Date() } });
    expect((await request(app).get("/notifications").set(authHeaderFor(user.id))).body.items).toEqual([]);
  });

  it("refuses a request with no token, a malformed id, and a role that is not an investor", async () => {
    const { user } = await createUser();
    const { user: admin } = await createAdmin();
    expect((await request(app).get("/notifications")).status).toBe(401);
    expect((await request(app).post("/notifications/not-a-uuid/read").set(authHeaderFor(user.id))).status).toBe(422);
    expect((await request(app).get("/notifications").set(authHeaderFor(admin.id, { roles: ["admin"] }))).status).toBe(403);
    expect((await request(app).get("/notifications").set(authHeaderFor(user.id, { roles: ["agent"] }))).status).toBe(403);
  });
});

describe("the admin bell: /admin/notifications", () => {
  it("shows an admin their own in-app items, linked to the thing they open, and keeps investors out", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { user: investor } = await createUser();
    await prisma.$transaction((tx) => notifyMany(tx, { type: "kyc.case_awaiting_review", userIds: [admin.id], payload: { kycId: LINK_ID } }));

    const res = await request(app).get("/admin/notifications").set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ type: "kyc.case_awaiting_review", title: "A KYC case is awaiting review", link: { type: "kyc", id: LINK_ID }, read: false });
    expect(res.body.items[0].text).toBe("A KYC case needs compliance review.");

    expect((await request(app).get("/admin/notifications").set(authHeaderFor(investor.id))).status).toBe(403);
    expect((await request(app).get("/admin/notifications")).status).toBe(401);

    const marked = await request(app).post(`/admin/notifications/${res.body.items[0].id}/read`).set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }));
    expect(marked.status).toBe(200);
    expect(marked.body.unreadCount).toBe(0);
  });

  it("an admin cannot read another admin's items", async () => {
    const { user: a } = await createAdmin();
    const { user: b } = await createAdmin();
    await prisma.$transaction((tx) => notifyMany(tx, { type: "kyc.case_awaiting_review", userIds: [a.id] }));
    const row = await prisma.notification.findFirstOrThrow({ where: { userId: a.id, channel: "in_app" } });
    expect((await request(app).post(`/admin/notifications/${row.id}/read`).set(authHeaderFor(b.id, { roles: ["admin"] }))).status).toBe(404);
  });
});
