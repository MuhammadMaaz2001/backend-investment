import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { followLink, listSize } from "../factories/dashboard";
import { activeInvestor, approveRequest, builtBatch, createAdminWith, pendingRequest, rejectRequest } from "../factories/statements";
import type { TestAdmin } from "../factories/refunds";

// The dashboard's "statement batches awaiting approval": for the roles that approve them only, linking to the batch list filtered to
// pending_approval, and always the size of that list (a batch whose request was rejected stops counting, as it leaves the list).

const dashboard = async (admin: TestAdmin) => (await request(app).get("/admin/dashboard").set(admin.headers)).body as { workQueue: { key: string; count: number; link: { path: string; query: Record<string, string> } }[] };
const queueItem = async (admin: TestAdmin) => (await dashboard(admin)).workQueue.find((i) => i.key === "statement_batches_awaiting_approval");

describe("statement batches awaiting approval on the admin dashboard", () => {
  it("counts the batches waiting, links to exactly that list, and drops a batch once it is approved or rejected", async () => {
    await activeInvestor();
    const waiting = await builtBatch();
    const admin = await createAdminWith(["admin"]);

    let item = await queueItem(admin);
    expect(item).toMatchObject({ count: 1, link: { method: "GET", path: "/admin/statement-batches", query: { status: "pending_approval" } } });
    const list = await followLink(admin, item!.link);
    expect(list.status).toBe(200);
    expect(listSize(list.body)).toBe(1);
    expect(list.body.batches[0].id).toBe(waiting.id);

    // Rejected: settles lazily, and the dashboard settles it the same way the list does, so it is not counted as waiting.
    expect((await rejectRequest(await createAdminWith(["admin"]), (await pendingRequest(waiting.id)).id)).status).toBe(200);
    item = await queueItem(admin);
    expect(item!.count).toBe(0);
    expect(listSize((await followLink(admin, item!.link)).body)).toBe(0);
  });

  it("approved batches are not counted either", async () => {
    await activeInvestor();
    const batch = await builtBatch();
    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(batch.id)).id)).status).toBe(200);
    expect((await queueItem(await createAdminWith(["super_admin"])))!.count).toBe(0);
  });

  it("only the admin and the super admin see it; the finance and compliance admins do not", async () => {
    await activeInvestor();
    await builtBatch();
    expect((await queueItem(await createAdminWith(["admin"])))!.count).toBe(1);
    expect((await queueItem(await createAdminWith(["super_admin"])))!.count).toBe(1);
    expect(await queueItem(await createAdminWith(["finance_admin"]))).toBeUndefined();
    expect(await queueItem(await createAdminWith(["compliance_admin"]))).toBeUndefined();
  });
});
