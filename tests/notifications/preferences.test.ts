import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { unsubscribeToken } from "../../src/notifications/unsubscribe";
import { createAdmin, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";

// Email settings (notifications/preferences.ts) and the update email's "stop these emails" link (notifications/unsubscribe.ts).

describe("investor email settings", () => {
  it("starts with update emails on, turns them off and on, and audits each real change once", async () => {
    const { user } = await createUser();
    const headers = authHeaderFor(user.id);

    const initial = await request(app).get("/notifications/preferences").set(headers);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ updatesByEmail: true, alwaysEmailed: ["Sign-in and security codes", "Changes to your payout bank details", "The closing of your account"] });

    const off = await request(app).patch("/notifications/preferences").set(headers).send({ updatesByEmail: false });
    expect(off.status).toBe(200);
    expect(off.body.updatesByEmail).toBe(false);
    expect((await request(app).patch("/notifications/preferences").set(headers).send({ updatesByEmail: false })).status).toBe(200);
    expect((await request(app).patch("/notifications/preferences").set(headers).send({ updatesByEmail: true })).body.updatesByEmail).toBe(true);

    const audits = await prisma.auditLog.findMany({ where: { action: "notification_preferences_changed", actor: user.id }, orderBy: { createdAt: "asc" } });
    expect(audits).toHaveLength(2);
    expect(JSON.parse(audits[0].details!)).toEqual({ setting: "investorUpdatesEmail", from: true, to: false, via: "settings" });
  });

  it("refuses anything but a boolean, and is the investor's alone", async () => {
    const { user } = await createUser();
    expect((await request(app).patch("/notifications/preferences").set(authHeaderFor(user.id)).send({ updatesByEmail: "no" })).status).toBe(422);
    expect((await request(app).get("/notifications/preferences")).status).toBe(401);
    const { user: admin } = await createAdmin();
    expect((await request(app).get("/notifications/preferences").set(authHeaderFor(admin.id, { roles: ["admin"] }))).status).toBe(403);
  });
});

describe("admin email settings", () => {
  it("starts immediate, switches to the daily digest, and names the digest time", async () => {
    const { user } = await createAdmin({ roles: ["finance_admin"] });
    const headers = authHeaderFor(user.id, { roles: ["finance_admin"] });

    expect((await request(app).get("/admin/notifications/preferences").set(headers)).body).toEqual({ emailDelivery: "immediate", digestTimeUtc: "04:00" });
    const changed = await request(app).patch("/admin/notifications/preferences").set(headers).send({ emailDelivery: "daily_digest" });
    expect(changed.status).toBe(200);
    expect(changed.body.emailDelivery).toBe("daily_digest");
    expect((await prisma.notificationPreference.findUniqueOrThrow({ where: { userId: user.id } })).adminEmailDelivery).toBe("daily_digest");
    expect(await prisma.auditLog.count({ where: { action: "notification_preferences_changed", actor: user.id } })).toBe(1);

    expect((await request(app).patch("/admin/notifications/preferences").set(headers).send({ emailDelivery: "never" })).status).toBe(422);
  });

  it("is not open to an investor", async () => {
    const { user } = await createUser();
    expect((await request(app).get("/admin/notifications/preferences").set(authHeaderFor(user.id))).status).toBe(403);
  });
});

describe("the update email's stop link", () => {
  it("turns update emails off from the page and from a mail client's one-click button, audited as from the email", async () => {
    const { user } = await createUser();
    const token = unsubscribeToken(user.id);

    const fromPage = await request(app).post("/email/unsubscribe").send({ token });
    expect(fromPage.status).toBe(204);
    expect((await prisma.notificationPreference.findUniqueOrThrow({ where: { userId: user.id } })).investorUpdatesEmail).toBe(false);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "notification_preferences_changed", actor: user.id } });
    expect(JSON.parse(audit.details!)).toMatchObject({ via: "email_link", to: false });

    await prisma.notificationPreference.update({ where: { userId: user.id }, data: { investorUpdatesEmail: true } });
    const oneClick = await request(app)
      .post(`/email/unsubscribe/one-click?token=${encodeURIComponent(token)}`)
      .type("form")
      .send("List-Unsubscribe=One-Click");
    expect(oneClick.status).toBe(204);
    expect((await prisma.notificationPreference.findUniqueOrThrow({ where: { userId: user.id } })).investorUpdatesEmail).toBe(false);
  });

  it("answers a forged, altered or non-investor token the same way and changes nothing", async () => {
    const { user } = await createUser();
    const { user: admin } = await createAdmin();
    const good = unsubscribeToken(user.id);
    const [idPart] = good.split(".");
    for (const token of ["nonsense", `${idPart}.AAAA`, `${good}x`, unsubscribeToken(admin.id), unsubscribeToken("00000000-0000-4000-8000-000000000000")]) {
      expect((await request(app).post("/email/unsubscribe").send({ token })).status, token).toBe(204);
    }
    expect(await prisma.notificationPreference.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "notification_preferences_changed" } })).toBe(0);
    expect((await request(app).post("/email/unsubscribe").send({})).status).toBe(422);
  });

  it("is rate-limited", async () => {
    let last = 0;
    for (let n = 0; n < 31; n += 1) last = (await request(app).post("/email/unsubscribe").send({ token: "nonsense" })).status;
    expect(last).toBe(429);
  });
});
