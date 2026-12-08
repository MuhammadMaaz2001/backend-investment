import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { authHeaderFor } from "../helpers/auth";
import { createUser } from "../factories/users";
import { createAdminWith, poolApi, POOLING_HTML } from "../factories/pools";

describe("pooling settings and disclaimer", () => {
  it("start at their defaults: no disclaimer, $1,000 per member, 14 days then 7", async () => {
    const admin = await createAdminWith(["admin"]);
    const res = await poolApi.settings(admin);
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ disclaimerHtml: null, disclaimerAuthored: false, version: 0, minMemberAmount: "1000.00", waitingAlertAfterDays: 14, waitingAlertRepeatDays: 7, updatedAt: null, updatedBy: null });
  });

  it.each(["admin", "super_admin"])("%s writes the disclaimer; the first save is version 1 and is audited by version, never by text", async (role) => {
    const admin = await createAdminWith([role]);
    const html = "<h2>Pooling</h2><p>Your money is <strong>pooled</strong> with others.</p>";
    const res = await poolApi.saveDisclaimer(admin, html);
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ disclaimerAuthored: true, version: 1, updatedBy: { id: admin.user.id } });
    expect(res.body.settings.disclaimerHtml).toContain("pooled");
    const audit = await prisma.auditLog.findMany({ where: { action: "pooling_disclaimer_changed" } });
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].details!)).toEqual({ version: 1, first: true });
    expect(audit[0].details).not.toContain("pooled");
  });

  it("finance and compliance admins can read the settings but not change them; an investor can do neither", async () => {
    const finance = await createAdminWith(["finance_admin"]);
    const compliance = await createAdminWith(["compliance_admin"]);
    expect((await poolApi.settings(finance)).status).toBe(200);
    expect((await poolApi.settings(compliance)).status).toBe(403);
    expect((await poolApi.saveDisclaimer(finance, POOLING_HTML)).status).toBe(403);
    expect((await poolApi.saveSettings(finance, { minMemberAmount: "500.00" })).status).toBe(403);
    const { user } = await createUser();
    expect((await request(app).get("/admin/pools/settings").set(authHeaderFor(user.id))).status).toBe(403);
    expect(await prisma.poolingSettings.count()).toBe(0);
  });

  it("a changed text raises the version; the same text again changes nothing", async () => {
    const admin = await createAdminWith(["admin"]);
    await poolApi.saveDisclaimer(admin, "<p>One</p>");
    expect((await poolApi.saveDisclaimer(admin, "<p>One</p>")).body.settings.version).toBe(1);
    expect((await poolApi.saveDisclaimer(admin, "<p>Two</p>")).body.settings.version).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: "pooling_disclaimer_changed" } })).toBe(2);
  });

  it("is sanitised on write and refuses an empty text", async () => {
    const admin = await createAdminWith(["admin"]);
    const res = await poolApi.saveDisclaimer(admin, '<p>Safe</p><script>alert(1)</script><img src="x" onerror="alert(1)">');
    expect(res.status).toBe(200);
    expect(res.body.settings.disclaimerHtml).not.toMatch(/<script|onerror/);
    expect((await poolApi.saveDisclaimer(admin, "<p></p>")).status).toBe(400);
    expect((await poolApi.saveDisclaimer(admin, "")).status).toBe(422);
  });

  it("holds up to 50,000 characters of visible text and refuses more, naming that limit", async () => {
    const admin = await createAdminWith(["admin"]);
    const long = Array.from({ length: 500 }, () => `<p><a href="https://example.com/${"x".repeat(200)}">${"a".repeat(100)}</a></p>`).join("");
    expect(long.length).toBeGreaterThan(100 * 1024); // past the global JSON body limit
    expect((await poolApi.saveDisclaimer(admin, long)).status).toBe(200);
    const tooLong = await poolApi.saveDisclaimer(admin, `<p>${"a".repeat(50001)}</p>`);
    expect(tooLong.status).toBe(422);
    expect(JSON.stringify(tooLong.body)).toContain("50,000 characters or fewer");
    const bloated = await poolApi.saveDisclaimer(admin, `<span data-junk="${"x".repeat(200050)}">hi</span>`);
    expect(bloated.status).toBe(422);
  });

  it("the numbers change on their own, validate, and are audited with the old and new figures", async () => {
    const admin = await createAdminWith(["admin"]);
    const res = await poolApi.saveSettings(admin, { minMemberAmount: "2500.50", waitingAlertAfterDays: 10 });
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ minMemberAmount: "2500.50", waitingAlertAfterDays: 10, waitingAlertRepeatDays: 7 });
    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: "pooling_settings_changed" } });
    expect(JSON.parse(entry.details!)).toEqual({
      from: { minMemberAmount: "1000.00", waitingAlertAfterDays: 14, waitingAlertRepeatDays: 7 },
      to: { minMemberAmount: "2500.50", waitingAlertAfterDays: 10, waitingAlertRepeatDays: 7 },
    });
    for (const bad of [{}, { minMemberAmount: "0" }, { minMemberAmount: "-5" }, { minMemberAmount: "abc" }, { waitingAlertAfterDays: 0 }, { waitingAlertRepeatDays: 400 }, { waitingAlertAfterDays: 1.5 }, { unknown: 1 }]) {
      expect({ bad, status: (await poolApi.saveSettings(admin, bad)).status }).toEqual({ bad, status: 422 });
    }
    // Changing the numbers never touches the disclaimer.
    await poolApi.saveDisclaimer(admin, "<p>Kept</p>");
    await poolApi.saveSettings(admin, { waitingAlertRepeatDays: 3 });
    expect((await poolApi.settings(admin)).body.settings).toMatchObject({ version: 1, waitingAlertRepeatDays: 3, minMemberAmount: "2500.50" });
  });

  it("investors read the disclaimer, its version and the member minimum; before it is written it says not available", async () => {
    const { user } = await createUser();
    const read = () => request(app).get("/investments/pooling-disclaimer").set(authHeaderFor(user.id));
    expect((await read()).body).toEqual({ available: false, html: null, version: 0, minMemberAmount: "1000.00" });
    const admin = await createAdminWith(["admin"]);
    await poolApi.saveDisclaimer(admin, "<p>Terms</p>");
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, version: 1, minMemberAmount: "1000.00" });
    expect(res.body.html).toContain("Terms");
    expect((await request(app).get("/investments/pooling-disclaimer")).status).toBe(401);
    expect((await request(app).get("/investments/pooling-disclaimer").set(authHeaderFor(admin.user.id, { roles: ["admin"] }))).status).toBe(403);
  });
});
