import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { putObject, headObject } from "../../src/lib/s3";
import { dispatchNotification } from "../../src/notifications/dispatch";
import { authHeaderFor } from "../helpers/auth";
import { sentEmails } from "../helpers/mailer";
import { storeSample } from "../helpers/uploads";
import { createAdmin, createUser } from "../factories/users";
import { createCategory, createDraftPackage, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";

type Mime = "application/pdf" | "image/jpeg" | "image/png";

const asAdmin = async (roles: string[] = ["admin"]) => {
  const { user } = await createAdmin({ roles });
  return { user, headers: authHeaderFor(user.id, { roles }) };
};
const open = (userId: string, body: Record<string, unknown> = {}) =>
  request(app).post("/tickets").set(authHeaderFor(userId)).send({ issueType: "general", subject: "I need help", message: "Hello, I have a question about my account.", ...body });
const reply = (userId: string, ticketId: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/tickets/${ticketId}/replies`).set(authHeaderFor(userId)).send({ message: "Here is more detail.", ...body });
const adminReply = (headers: object, ticketId: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/admin/tickets/${ticketId}/replies`).set(headers).send({ message: "Thanks, we are looking into it.", ...body });

/** Presigns, stores a real sample at the key the API handed out, and returns the attachment as the API expects it. */
async function attach(userId: string, mime: Mime = "application/pdf", fileName = "statement.pdf") {
  const res = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(userId)).send({ fileName, mimeType: mime, sizeBytes: 300 });
  expect(res.status).toBe(200);
  await storeSample(res.body.objectKey, mime);
  return { objectKey: res.body.objectKey as string, fileName };
}

const statusOf = async (id: string) => (await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).status;
const rowsFor = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type } });

describe("investor: opening a ticket", () => {
  it("opens one (201, status open), tells admin and super admin in the app and by email, tells nobody else, and keeps text out of the notices and the audit entry", async () => {
    const { user } = await createUser();
    const { user: admin } = await asAdmin(["admin"]);
    const { user: superAdmin } = await asAdmin(["super_admin"]);
    const { user: finance } = await asAdmin(["finance_admin"]);
    const secret = "my-secret-question-text-12345";

    const res = await open(user.id, { issueType: "payout", subject: "Where is my payout", message: secret });
    expect(res.status).toBe(201);
    expect(res.body.ticket).toMatchObject({
      issueType: "payout",
      subject: "Where is my payout",
      status: "open",
      investment: null,
      package: null,
      lastMessageFrom: "you",
      messages: [{ from: "you", body: secret, attachments: [] }],
    });

    for (const who of [admin, superAdmin]) {
      expect((await rowsFor(who.id, "tickets.created")).map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    }
    expect(await prisma.notification.count({ where: { userId: finance.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);

    // The email is fixed text: it says a ticket exists and nothing else.
    sentEmails.length = 0;
    const email = (await rowsFor(admin.id, "tickets.created")).find((r) => r.channel === "email")!;
    await dispatchNotification(email.id);
    const mail = sentEmails.find((e) => e.to === admin.email)!;
    expect(mail.subject).toBe("An investor has opened a support ticket");
    expect(mail.body).not.toContain(secret);
    expect(mail.body).not.toContain("Where is my payout");
    expect(JSON.stringify(email.payload)).toBe(JSON.stringify({ ticketId: res.body.ticket.id }));

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "ticket_created", entityId: res.body.ticket.id } });
    expect(audit.actor).toBe(user.id);
    expect(audit.details).not.toContain(secret);
    expect(audit.details).not.toContain("Where is my payout");
  });

  it("links one of the investor's own investments, or a visible package, but not both and not someone else's", async () => {
    const { user, investorProfile } = await createUser();
    const other = await createUser();
    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const draftPkg = await createDraftPackage();
    const mine = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id });
    const theirs = await createTestInvestment({ investorId: other.investorProfile.id, packageId: pkg.package.id });

    const withInvestment = await open(user.id, { investmentId: mine.id });
    expect(withInvestment.status).toBe(201);
    expect(withInvestment.body.ticket.investment).toEqual({ id: mine.id, internalRef: mine.internalRef });

    const withPackage = await open(user.id, { packageId: pkg.package.id });
    expect(withPackage.status).toBe(201);
    expect(withPackage.body.ticket.package).toEqual({ id: pkg.package.id, name: pkg.package.name });

    expect((await open(user.id, { investmentId: mine.id, packageId: pkg.package.id })).status).toBe(422);
    // Someone else's investment, a package nobody can see, and an id that does not exist all answer the same.
    expect((await open(user.id, { investmentId: theirs.id })).status).toBe(404);
    expect((await open(user.id, { packageId: draftPkg.id })).status).toBe(404);
    expect((await open(user.id, { investmentId: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);
    expect(await prisma.supportTicket.count({ where: { investorId: investorProfile.id } })).toBe(2);
  });

  it("validates the request: issue type, subject, message, attachment count, unknown fields", async () => {
    const { user } = await createUser();
    expect((await open(user.id, { issueType: "billing" })).status).toBe(422);
    expect((await open(user.id, { subject: "   " })).status).toBe(422);
    expect((await open(user.id, { subject: "x".repeat(201) })).status).toBe(422);
    expect((await open(user.id, { message: "" })).status).toBe(422);
    expect((await open(user.id, { message: "x".repeat(5001) })).status).toBe(422);
    expect((await open(user.id, { status: "resolved" })).status).toBe(422);
    expect((await open(user.id, { investorId: "00000000-0000-4000-8000-000000000000" })).status).toBe(422);
    const six = Array.from({ length: 6 }, (_, i) => ({ objectKey: `tickets/x/${i}`, fileName: `f${i}.pdf` }));
    expect((await open(user.id, { attachments: six })).status).toBe(422);
    expect(await prisma.supportTicket.count()).toBe(0);
  });

  it("allows 10 new tickets a day, then 429 with Retry-After; the limit holds when requests arrive together", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 9; i += 1) expect((await open(user.id)).status).toBe(201);
    const together = await Promise.all([open(user.id), open(user.id), open(user.id)]);
    expect(together.filter((r) => r.status === 201)).toHaveLength(1);
    expect(together.filter((r) => r.status === 429)).toHaveLength(2);
    const blocked = together.find((r) => r.status === 429)!;
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(await prisma.supportTicket.count({ where: { investor: { userId: user.id } } })).toBe(10);
    // Another investor is not affected.
    const { user: other } = await createUser();
    expect((await open(other.id)).status).toBe(201);
  });
});

describe("attachments", () => {
  it("takes up to 5 PDF/JPEG/PNG files through a presign, stores what was read back, and lets the owner and an admin download them by a short-lived link", async () => {
    const { user } = await createUser();
    const { headers } = await asAdmin();
    const files = [await attach(user.id, "application/pdf", "a.pdf"), await attach(user.id, "image/jpeg", "b.jpg"), await attach(user.id, "image/png", "c.png")];
    const res = await open(user.id, { attachments: files });
    expect(res.status).toBe(201);
    const first = res.body.ticket.messages[0];
    expect(first.attachments.map((a: { fileName: string; contentType: string }) => [a.fileName, a.contentType])).toEqual([
      ["a.pdf", "application/pdf"],
      ["b.jpg", "image/jpeg"],
      ["c.png", "image/png"],
    ]);
    expect(JSON.stringify(res.body)).not.toContain("objectKey");
    expect(JSON.stringify(res.body)).not.toContain("tickets/");

    const attachment = first.attachments[0];
    const own = await request(app).get(`/tickets/${res.body.ticket.id}/attachments/${attachment.id}/download`).set(authHeaderFor(user.id));
    expect(own.status).toBe(200);
    const bytes = await fetch(own.body.url);
    expect(bytes.status).toBe(200);
    expect((await bytes.text()).startsWith("%PDF-")).toBe(true);

    const adminGot = await request(app).get(`/admin/tickets/${res.body.ticket.id}/attachments/${attachment.id}/download`).set(headers);
    expect(adminGot.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "ticket_attachment_downloaded", entityId: res.body.ticket.id } })).toBe(1);
  });

  it("refuses the presign for a wrong type or a file over 10 MB", async () => {
    const { user } = await createUser();
    const presign = (body: object) => request(app).post("/tickets/attachments/presign").set(authHeaderFor(user.id)).send(body);
    expect((await presign({ fileName: "a.exe", mimeType: "application/x-msdownload", sizeBytes: 10 })).status).toBe(422);
    expect((await presign({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 * 1024 * 1024 + 1 })).status).toBe(422);
    expect((await presign({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 * 1024 * 1024 })).status).toBe(200);
  });

  it("a file name with two dots in a row (\"scan..pdf\", \"...pdf\", \"../x.pdf\") still mints a key the registration accepts, and the ticket is opened with it", async () => {
    const { user, investorProfile } = await createUser();
    for (const fileName of ["scan..pdf", "...pdf", "../../etc/passwd.pdf", "my....report...v2.pdf"]) {
      const res = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(user.id)).send({ fileName, mimeType: "application/pdf", sizeBytes: 300 });
      expect(res.status).toBe(200);
      expect(res.body.objectKey.startsWith(`tickets/${investorProfile.id}/`)).toBe(true);
      expect(res.body.objectKey).not.toContain("..");
      expect(res.body.objectKey).not.toContain("\\");
      await storeSample(res.body.objectKey, "application/pdf");
      const opened = await open(user.id, { attachments: [{ objectKey: res.body.objectKey, fileName }] });
      expect(opened.status, fileName).toBe(201);
      expect(opened.body.ticket.messages[0].attachments[0].contentType).toBe("application/pdf");
    }
  });

  it("reads the stored file back: a disguised file is refused and deleted; a missing one, one outside the investor's folder and a repeated one are refused", async () => {
    const { user, investorProfile } = await createUser();
    const other = await createUser();

    // A text file uploaded under a PDF's name and type.
    const fake = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(user.id)).send({ fileName: "fake.pdf", mimeType: "application/pdf", sizeBytes: 50 });
    await putObject(fake.body.objectKey, Buffer.from("this is not a pdf at all"), "application/pdf");
    const refused = await open(user.id, { attachments: [{ objectKey: fake.body.objectKey, fileName: "fake.pdf" }] });
    expect(refused.status).toBe(400);
    expect(await headObject(fake.body.objectKey)).toBeNull();

    // Never uploaded.
    const ghost = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(user.id)).send({ fileName: "g.pdf", mimeType: "application/pdf", sizeBytes: 50 });
    expect((await open(user.id, { attachments: [{ objectKey: ghost.body.objectKey, fileName: "g.pdf" }] })).status).toBe(400);

    // Another investor's folder, and a path trick.
    const theirs = await attach(other.user.id);
    expect((await open(user.id, { attachments: [theirs] })).status).toBe(400);
    expect(await headObject(theirs.objectKey)).not.toBeNull();
    expect((await open(user.id, { attachments: [{ objectKey: `tickets/${investorProfile.id}/../${other.investorProfile.id}/x.pdf`, fileName: "x.pdf" }] })).status).toBe(400);

    // The same file twice in one request.
    const one = await attach(user.id);
    expect((await open(user.id, { attachments: [one, one] })).status).toBe(400);

    // A file already sent on a message is not accepted again, and is not deleted by the refusal.
    expect((await open(user.id, { attachments: [one] })).status).toBe(201);
    const again = await open(user.id, { attachments: [one] });
    expect(again.status).toBe(400);
    expect(await headObject(one.objectKey)).not.toBeNull();
    expect(await prisma.supportTicket.count()).toBe(1);
  });

  it("another investor cannot download a file, even with both ids", async () => {
    const { user } = await createUser();
    const { user: other } = await createUser();
    const res = await open(user.id, { attachments: [await attach(user.id)] });
    const attachmentId = res.body.ticket.messages[0].attachments[0].id;
    expect((await request(app).get(`/tickets/${res.body.ticket.id}/attachments/${attachmentId}/download`).set(authHeaderFor(other.id))).status).toBe(404);
    // A real attachment under the wrong ticket is a 404 as well.
    const second = await open(user.id);
    expect((await request(app).get(`/tickets/${second.body.ticket.id}/attachments/${attachmentId}/download`).set(authHeaderFor(user.id))).status).toBe(404);
  });
});

describe("investor: reading, replying and closing", () => {
  it("lists only their own tickets (newest activity first, status filter), and a ticket that is not theirs is a 404 for every action", async () => {
    const { user } = await createUser();
    const { user: other } = await createUser();
    const a = await open(user.id, { subject: "first" });
    const b = await open(user.id, { subject: "second" });
    const foreign = await open(other.id, { subject: "not yours" });
    await reply(user.id, a.body.ticket.id);

    const list = await request(app).get("/tickets").set(authHeaderFor(user.id));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    expect(list.body.tickets.map((t: { subject: string }) => t.subject)).toEqual(["first", "second"]);
    expect((await request(app).get("/tickets?status=open").set(authHeaderFor(user.id))).body.tickets.map((t: { id: string }) => t.id)).toEqual([b.body.ticket.id]);
    expect((await request(app).get("/tickets?status=nonsense").set(authHeaderFor(user.id))).status).toBe(422);

    const id = foreign.body.ticket.id;
    expect((await request(app).get(`/tickets/${id}`).set(authHeaderFor(user.id))).status).toBe(404);
    expect((await reply(user.id, id)).status).toBe(404);
    expect((await request(app).post(`/tickets/${id}/close`).set(authHeaderFor(user.id))).status).toBe(404);
    expect(await statusOf(id)).toBe("open");
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(1);
  });

  it("moves the status with each reply: investor -> awaiting_admin, admin -> awaiting_investor, a resolved ticket is reopened by the investor; a closed one takes no reply", async () => {
    const { user } = await createUser();
    const { headers } = await asAdmin();
    const t = await open(user.id);
    const id = t.body.ticket.id;
    expect(await statusOf(id)).toBe("open");

    expect((await reply(user.id, id)).status).toBe(201);
    expect(await statusOf(id)).toBe("awaiting_admin");

    expect((await adminReply(headers, id)).status).toBe(201);
    expect(await statusOf(id)).toBe("awaiting_investor");

    await request(app).post(`/admin/tickets/${id}/status`).set(headers).send({ status: "resolved" });
    expect(await statusOf(id)).toBe("resolved");
    const reopened = await reply(user.id, id);
    expect(reopened.status).toBe(201);
    expect(reopened.body.ticket.status).toBe("awaiting_admin");
    expect(reopened.body.ticket.messages).toHaveLength(4);

    const closed = await request(app).post(`/tickets/${id}/close`).set(authHeaderFor(user.id));
    expect(closed.status).toBe(200);
    expect(closed.body.ticket.status).toBe("closed");
    expect((await reply(user.id, id)).status).toBe(409);
    expect((await adminReply(headers, id)).status).toBe(409);
    expect((await request(app).post(`/tickets/${id}/close`).set(authHeaderFor(user.id))).status).toBe(409);
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(4);
    expect(await prisma.auditLog.count({ where: { action: "ticket_closed_by_investor", entityId: id } })).toBe(1);
  });

  it("an investor reply tells every admin and super admin while unassigned, and only the assignee once assigned; in the app and by email, without the text", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const { user: admin2 } = await asAdmin(["admin"]);
    const { user: superAdmin } = await asAdmin(["super_admin"]);
    const { user: compliance } = await asAdmin(["compliance_admin"]);
    const t = await open(user.id);
    const id = t.body.ticket.id;
    await prisma.notification.deleteMany({});

    const text = "an-unmistakable-reply-text-98765";
    expect((await reply(user.id, id, { message: text })).status).toBe(201);
    for (const who of [admin, admin2, superAdmin]) {
      expect((await rowsFor(who.id, "tickets.investor_replied")).map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    }
    expect(await prisma.notification.count({ where: { userId: compliance.id } })).toBe(0);

    sentEmails.length = 0;
    const email = (await rowsFor(admin.id, "tickets.investor_replied")).find((r) => r.channel === "email")!;
    await dispatchNotification(email.id);
    const mail = sentEmails.find((e) => e.to === admin.email)!;
    expect(mail.subject).toBe("An investor has replied to a support ticket");
    expect(mail.body).not.toContain(text);

    // Assigned to admin2: only admin2 hears of the next reply.
    expect((await request(app).post(`/admin/tickets/${id}/assign`).set(headers).send({ assigneeId: admin2.id })).status).toBe(200);
    await prisma.notification.deleteMany({});
    expect((await reply(user.id, id)).status).toBe(201);
    expect((await rowsFor(admin2.id, "tickets.investor_replied")).map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    for (const who of [admin, superAdmin, compliance]) expect(await rowsFor(who.id, "tickets.investor_replied")).toHaveLength(0);

    // An assignee who can no longer act on tickets: back to everyone.
    await prisma.userRole.deleteMany({ where: { userId: admin2.id } });
    await prisma.notification.deleteMany({});
    expect((await reply(user.id, id)).status).toBe(201);
    expect(await rowsFor(admin.id, "tickets.investor_replied")).toHaveLength(2);
    expect(await rowsFor(superAdmin.id, "tickets.investor_replied")).toHaveLength(2);
    expect(await rowsFor(admin2.id, "tickets.investor_replied")).toHaveLength(0);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "ticket_reply_posted", entityId: id, actor: user.id } });
    expect(audit.details).not.toContain(text);
  });

  it("allows 30 replies an hour per investor, then 429 with Retry-After; replies on other investors' tickets are not counted against them", async () => {
    const { user } = await createUser();
    const { user: other } = await createUser();
    const t = await open(user.id);
    const id = t.body.ticket.id;
    for (let i = 0; i < 30; i += 1) expect((await reply(user.id, id)).status, `reply ${i + 1}`).toBe(201);
    const blocked = await reply(user.id, id);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(31);
    // Opening a ticket is not a reply, and another investor has their own allowance.
    expect((await open(user.id)).status).toBe(201);
    const o = await open(other.id);
    expect((await reply(other.id, o.body.ticket.id)).status).toBe(201);
  });

  it("a reply can carry attachments; a refused one writes nothing", async () => {
    const { user } = await createUser();
    const t = await open(user.id);
    const id = t.body.ticket.id;
    const ok = await reply(user.id, id, { attachments: [await attach(user.id, "image/png", "photo.png")] });
    expect(ok.status).toBe(201);
    expect(ok.body.ticket.messages[1].attachments).toMatchObject([{ fileName: "photo.png", contentType: "image/png" }]);

    const bad = await request(app).post("/tickets/attachments/presign").set(authHeaderFor(user.id)).send({ fileName: "x.jpg", mimeType: "image/jpeg", sizeBytes: 5 });
    await putObject(bad.body.objectKey, Buffer.from("plain text"), "image/jpeg");
    expect((await reply(user.id, id, { attachments: [{ objectKey: bad.body.objectKey, fileName: "x.jpg" }] })).status).toBe(400);
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(2);
    expect(await statusOf(id)).toBe("awaiting_admin");
  });
});

describe("investor responses never show the administrators' side", () => {
  it("carries no assignee, no admin identity, no internal note", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const { user: assignee } = await asAdmin(["admin"]);
    const t = await open(user.id);
    const id = t.body.ticket.id;
    const note = "internal-only-note-text-55555";
    await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: note });
    await request(app).post(`/admin/tickets/${id}/assign`).set(headers).send({ assigneeId: assignee.id });
    await adminReply(headers, id);

    const detail = await request(app).get(`/tickets/${id}`).set(authHeaderFor(user.id));
    const list = await request(app).get("/tickets").set(authHeaderFor(user.id));
    for (const body of [JSON.stringify(detail.body), JSON.stringify(list.body)]) {
      expect(body).not.toContain(note);
      expect(body).not.toContain(admin.id);
      expect(body).not.toContain(assignee.id);
      expect(body).not.toContain(admin.email);
      expect(body).not.toMatch(/assign|notes|sender|authorId/i);
    }
    expect(detail.body.ticket.messages.map((m: { from: string }) => m.from)).toEqual(["you", "support"]);
    expect(detail.body.ticket.lastMessageFrom).toBe("support");
  });
});

describe("access by role", () => {
  it("investor routes refuse admins and the signed-out; admin routes refuse investors and the signed-out", async () => {
    const { user } = await createUser();
    const { headers } = await asAdmin(["admin"]);
    const t = await open(user.id);
    const id = t.body.ticket.id;
    expect((await request(app).get("/tickets")).status).toBe(401);
    expect((await request(app).get("/tickets").set(headers)).status).toBe(403);
    expect((await request(app).post("/tickets").set(headers).send({ issueType: "general", subject: "s", message: "m" })).status).toBe(403);
    expect((await request(app).get("/admin/tickets")).status).toBe(401);
    expect((await request(app).get("/admin/tickets").set(authHeaderFor(user.id))).status).toBe(403);
    expect((await request(app).get(`/admin/tickets/${id}`).set(authHeaderFor(user.id))).status).toBe(403);
    expect((await request(app).post(`/admin/tickets/${id}/replies`).set(authHeaderFor(user.id)).send({ message: "hi" })).status).toBe(403);
  });
});

describe("admin: the queue and a ticket", () => {
  it("lists with filters (status, issue type, assigned to me, unassigned, investor), sorts, pages, and shows who wrote last", async () => {
    const { user: u1, investorProfile: p1 } = await createUser();
    const { user: u2 } = await createUser();
    const { user: me, headers } = await asAdmin(["admin"]);
    const { user: colleague } = await asAdmin(["admin"]);
    const a = (await open(u1.id, { issueType: "kyc", subject: "a" })).body.ticket.id;
    const b = (await open(u1.id, { issueType: "payout", subject: "b" })).body.ticket.id;
    const c = (await open(u2.id, { issueType: "kyc", subject: "c" })).body.ticket.id;
    await request(app).post(`/admin/tickets/${a}/assign`).set(headers).send({ assigneeId: me.id });
    await request(app).post(`/admin/tickets/${b}/assign`).set(headers).send({ assigneeId: colleague.id });
    await adminReply(headers, c);

    const ids = async (query: string) => ((await request(app).get(`/admin/tickets${query}`).set(headers)).body.tickets as { id: string }[]).map((t) => t.id).sort();
    expect(await ids("")).toEqual([a, b, c].sort());
    expect(await ids("?issueType=kyc")).toEqual([a, c].sort());
    expect(await ids("?status=awaiting_investor")).toEqual([c]);
    expect(await ids("?assignedToMe=true")).toEqual([a]);
    expect(await ids("?unassigned=true")).toEqual([c]);
    expect(await ids(`?investorId=${p1.id}`)).toEqual([a, b].sort());
    expect(await ids("?status=open&issueType=kyc&assignedToMe=true")).toEqual([a]);
    expect((await request(app).get("/admin/tickets?assignedToMe=true&unassigned=true").set(headers)).status).toBe(422);
    expect((await request(app).get("/admin/tickets?status=nope").set(headers)).status).toBe(422);

    const newest = (await request(app).get("/admin/tickets").set(headers)).body;
    expect(newest.tickets[0].id).toBe(c);
    expect(newest.tickets[0]).toMatchObject({ lastMessageFrom: "admin", assignedTo: null, investor: { email: u2.email } });
    expect(newest.tickets.find((t: { id: string }) => t.id === a)).toMatchObject({ lastMessageFrom: "investor", assignedTo: { id: me.id, email: me.email } });
    expect((await request(app).get("/admin/tickets?sort=oldest").set(headers)).body.tickets[0].id).toBe(a);
    const paged = (await request(app).get("/admin/tickets?pageSize=2&page=2").set(headers)).body;
    expect(paged).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(paged.tickets).toHaveLength(1);
  });

  it("opens one with its thread, files and internal notes; opening is audited; finance and compliance admins can read it but not act", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const t = await open(user.id, { attachments: [await attach(user.id)] });
    const id = t.body.ticket.id;
    await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: "Called the bank." });
    await adminReply(headers, id);

    const detail = await request(app).get(`/admin/tickets/${id}`).set(headers);
    expect(detail.status).toBe(200);
    expect(detail.body.ticket).toMatchObject({ canAct: true, status: "awaiting_investor" });
    expect(detail.body.ticket.messages.map((m: { from: string }) => m.from)).toEqual(["investor", "admin"]);
    expect(detail.body.ticket.messages[0].sender).toBeNull();
    expect(detail.body.ticket.messages[1].sender).toMatchObject({ id: admin.id, email: admin.email });
    expect(detail.body.ticket.messages[0].attachments).toHaveLength(1);
    expect(detail.body.ticket.notes).toMatchObject([{ body: "Called the bank.", author: { id: admin.id } }]);
    expect(await prisma.auditLog.count({ where: { action: "ticket_viewed", entityId: id, actor: admin.id } })).toBe(1);

    for (const role of ["finance_admin", "compliance_admin"]) {
      const { headers: readOnly } = await asAdmin([role]);
      expect((await request(app).get("/admin/tickets").set(readOnly)).status).toBe(200);
      const view = await request(app).get(`/admin/tickets/${id}`).set(readOnly);
      expect(view.status).toBe(200);
      expect(view.body.ticket.canAct).toBe(false);
      const attachmentId = view.body.ticket.messages[0].attachments[0].id;
      expect((await request(app).get(`/admin/tickets/${id}/attachments/${attachmentId}/download`).set(readOnly)).status).toBe(200);

      const before = { messages: await prisma.ticketMessage.count(), notes: await prisma.ticketInternalNote.count(), status: await statusOf(id), assigned: (await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).assignedTo };
      const attempts = [
        request(app).post(`/admin/tickets/${id}/replies`).set(readOnly).send({ message: "hi" }),
        request(app).post(`/admin/tickets/${id}/notes`).set(readOnly).send({ body: "hi" }),
        request(app).post(`/admin/tickets/${id}/assign`).set(readOnly).send({ assigneeId: admin.id }),
        request(app).post(`/admin/tickets/${id}/status`).set(readOnly).send({ status: "closed" }),
        request(app).post(`/admin/tickets/${id}/attachments/presign`).set(readOnly).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 }),
      ];
      for (const attempt of attempts) expect((await attempt).status, role).toBe(403);
      expect({ messages: await prisma.ticketMessage.count(), notes: await prisma.ticketInternalNote.count(), status: await statusOf(id), assigned: (await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).assignedTo }).toEqual(before);
    }
  });

  it("an unknown ticket is a 404 everywhere", async () => {
    const { headers } = await asAdmin(["super_admin"]);
    const ghost = "00000000-0000-4000-8000-000000000000";
    expect((await request(app).get(`/admin/tickets/${ghost}`).set(headers)).status).toBe(404);
    expect((await adminReply(headers, ghost)).status).toBe(404);
    expect((await request(app).post(`/admin/tickets/${ghost}/notes`).set(headers).send({ body: "x" })).status).toBe(404);
    expect((await request(app).post(`/admin/tickets/${ghost}/assign`).set(headers).send({ assigneeId: null })).status).toBe(404);
    expect((await request(app).post(`/admin/tickets/${ghost}/status`).set(headers).send({ status: "closed" })).status).toBe(404);
    expect((await request(app).post(`/admin/tickets/${ghost}/attachments/presign`).set(headers).send({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 })).status).toBe(404);
  });
});

describe("admin: replying, notes, assigning, status", () => {
  it("a reply tells the investor (bell, and an email with no text), sets awaiting_investor, leaves the assignment alone, and may carry files the investor can download", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const t = await open(user.id);
    const id = t.body.ticket.id;
    await prisma.notification.deleteMany({});

    const presign = await request(app).post(`/admin/tickets/${id}/attachments/presign`).set(headers).send({ fileName: "answer.pdf", mimeType: "application/pdf", sizeBytes: 300 });
    expect(presign.status).toBe(200);
    await storeSample(presign.body.objectKey, "application/pdf");
    const text = "the-admin-answer-text-24680";
    const res = await adminReply(headers, id, { message: text, attachments: [{ objectKey: presign.body.objectKey, fileName: "answer.pdf" }] });
    expect(res.status).toBe(201);
    expect(res.body.ticket.status).toBe("awaiting_investor");
    expect(res.body.ticket.assignedTo).toBeNull();
    expect(res.body.ticket.messages[1]).toMatchObject({ from: "admin", body: text, sender: { id: admin.id }, attachments: [{ fileName: "answer.pdf" }] });

    const rows = await prisma.notification.findMany({ where: { userId: user.id }, orderBy: { channel: "asc" } });
    expect(rows.map((r) => [r.type, r.channel])).toEqual([["investor.ticket_replied", "email"], ["investor.ticket_replied", "in_app"]]);
    expect(JSON.stringify(rows[0].payload)).toBe(JSON.stringify({ ticketId: id }));
    await dispatchNotification(rows[0].id);
    const mail = sentEmails.find((e) => e.to === user.email)!;
    expect(mail.subject).toBe("We have replied to your support request");
    expect(`${mail.body}${mail.html}`).not.toContain(text);
    // And it appears on the investor's bell with fixed copy.
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.body.items[0]).toMatchObject({ type: "investor.ticket_replied", title: "New reply on your support request", link: { type: "ticket", id } });

    const attachmentId = res.body.ticket.messages[1].attachments[0].id;
    const dl = await request(app).get(`/tickets/${id}/attachments/${attachmentId}/download`).set(authHeaderFor(user.id));
    expect(dl.status).toBe(200);
    expect((await fetch(dl.body.url)).status).toBe(200);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "ticket_reply_posted", entityId: id, actor: admin.id } });
    expect(audit.details).not.toContain(text);
    expect(JSON.parse(audit.details as string)).toMatchObject({ by: "admin", attachmentCount: 1, statusTo: "awaiting_investor" });
  });

  it("an admin's file must sit in the ticket's investor's folder and pass the same checks", async () => {
    const { user } = await createUser();
    const other = await createUser();
    const { headers } = await asAdmin(["admin"]);
    const id = (await open(user.id)).body.ticket.id;
    const foreign = await attach(other.user.id);
    expect((await adminReply(headers, id, { attachments: [foreign] })).status).toBe(400);

    const bad = await request(app).post(`/admin/tickets/${id}/attachments/presign`).set(headers).send({ fileName: "x.pdf", mimeType: "application/pdf", sizeBytes: 5 });
    await putObject(bad.body.objectKey, Buffer.from("nope"), "application/pdf");
    expect((await adminReply(headers, id, { attachments: [{ objectKey: bad.body.objectKey, fileName: "x.pdf" }] })).status).toBe(400);
    expect(await headObject(bad.body.objectKey)).toBeNull();
    expect((await request(app).post(`/admin/tickets/${id}/attachments/presign`).set(headers).send({ fileName: "x.exe", mimeType: "application/x-msdownload", sizeBytes: 5 })).status).toBe(422);
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(1);
  });

  it("internal notes are admin-only, audited by id, and an empty one is refused", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["super_admin"]);
    const id = (await open(user.id)).body.ticket.id;
    const text = "private-observation-13579";
    const res = await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: text });
    expect(res.status).toBe(201);
    expect(res.body.ticket.notes).toHaveLength(1);
    expect((await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: "  " })).status).toBe(422);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "ticket_note_added", entityId: id, actor: admin.id } });
    expect(audit.details).not.toContain(text);
    // A note changes neither status nor the investor's notices.
    expect(await statusOf(id)).toBe("open");
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(0);
  });

  it("assigning tells the new assignee in the app and by email (no text); self-assignment, the same assignee and unassigning tell nobody; only an active admin or super admin can be assigned", async () => {
    const { user } = await createUser();
    const { user: me, headers } = await asAdmin(["admin"]);
    const { user: colleague } = await asAdmin(["admin"]);
    const { user: finance } = await asAdmin(["finance_admin"]);
    const { user: gone } = await asAdmin(["admin"]);
    await prisma.user.update({ where: { id: gone.id }, data: { status: "inactive" } });
    const id = (await open(user.id, { message: "assign-me-secret-text" })).body.ticket.id;
    const assign = (assigneeId: string | null) => request(app).post(`/admin/tickets/${id}/assign`).set(headers).send({ assigneeId });
    await prisma.notification.deleteMany({});

    const res = await assign(colleague.id);
    expect(res.status).toBe(200);
    expect(res.body.ticket.assignedTo).toMatchObject({ id: colleague.id, email: colleague.email });
    // Work waiting on the assignee: the bell and an email (at once, or in their digest), fixed copy with no text, opening the ticket.
    expect((await rowsFor(colleague.id, "tickets.assigned")).map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    sentEmails.length = 0;
    await dispatchNotification((await rowsFor(colleague.id, "tickets.assigned")).find((r) => r.channel === "email")!.id);
    const mail = sentEmails.find((e) => e.to === colleague.email)!;
    expect(mail.subject).toBe("A support ticket was assigned to you");
    expect(mail.body).not.toContain("assign-me-secret-text");
    expect(mail.body).toContain(`/support?ticketId=${id}`);
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: "ticket_assigned", entityId: id } })).toMatchObject({ actor: me.id });

    // The same assignee again: nothing new.
    await prisma.notification.deleteMany({});
    expect((await assign(colleague.id)).status).toBe(200);
    expect(await prisma.notification.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "ticket_assigned", entityId: id } })).toBe(1);

    // Assigning to oneself tells nobody; unassigning clears it.
    expect((await assign(me.id)).status).toBe(200);
    expect(await prisma.notification.count()).toBe(0);
    const cleared = await assign(null);
    expect(cleared.status).toBe(200);
    expect(cleared.body.ticket.assignedTo).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: "ticket_assigned", entityId: id } })).toBe(3);

    // Not an admin who can act, deactivated, or not a user at all.
    for (const bad of [finance.id, gone.id, user.id, "00000000-0000-4000-8000-000000000000"]) {
      expect((await assign(bad)).status, bad).toBe(422);
    }
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).assignedTo).toBeNull();
  });

  it("changes the status (including reopening a closed ticket), audits each change, and does nothing for the status it already has", async () => {
    const { user } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const id = (await open(user.id)).body.ticket.id;
    const setStatus = (status: string) => request(app).post(`/admin/tickets/${id}/status`).set(headers).send({ status });
    expect((await setStatus("resolved")).body.ticket.status).toBe("resolved");
    expect((await setStatus("resolved")).status).toBe(200);
    expect((await setStatus("closed")).body.ticket.status).toBe("closed");
    expect((await setStatus("awaiting_investor")).body.ticket.status).toBe("awaiting_investor");
    expect((await setStatus("archived")).status).toBe(422);
    const audits = await prisma.auditLog.findMany({ where: { action: "ticket_status_changed", entityId: id, actor: admin.id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => JSON.parse(a.details as string))).toEqual([
      { from: "open", to: "resolved" },
      { from: "resolved", to: "closed" },
      { from: "closed", to: "awaiting_investor" },
    ]);
  });

  it("tells the investor in the app (and only there) when a ticket is first set to resolved or closed, with fixed copy and no message text", async () => {
    const { user } = await createUser();
    const other = await createUser();
    const { headers } = await asAdmin(["admin"]);
    const secret = "private-words-from-the-investor-13579";
    const id = (await open(user.id, { message: secret })).body.ticket.id;
    const setStatus = (status: string) => request(app).post(`/admin/tickets/${id}/status`).set(headers).send({ status });
    const told = () => prisma.notification.findMany({ where: { type: "investor.ticket_resolved" }, orderBy: { createdAt: "asc" } });
    await prisma.notification.deleteMany({});

    // Moving into resolved: one in-app notice to the ticket's investor, nobody else, no email.
    expect((await setStatus("resolved")).status).toBe(200);
    let rows = await told();
    expect(rows.map((r) => [r.userId, r.channel])).toEqual([[user.id, "in_app"]]);
    expect(JSON.stringify(rows[0].payload)).toBe(JSON.stringify({ ticketId: id }));
    expect(await prisma.notification.count({ where: { userId: other.user.id } })).toBe(0);
    expect(sentEmails.some((e) => e.to === user.email && e.body.includes(secret))).toBe(false);
    const bell = await request(app).get("/notifications").set(authHeaderFor(user.id));
    expect(bell.body.items[0]).toMatchObject({ type: "investor.ticket_resolved", title: "Support request resolved", link: { type: "ticket", id } });
    expect(JSON.stringify(bell.body)).not.toContain(secret);

    // The same status again, resolved -> closed, and reopening tell nothing more.
    await setStatus("resolved");
    await setStatus("closed");
    await setStatus("awaiting_investor");
    expect(await told()).toHaveLength(1);

    // Finishing it again after a reopen is a new event; closing a fresh ticket straight from open is too.
    await setStatus("closed");
    expect(await told()).toHaveLength(2);
    const second = (await open(user.id)).body.ticket.id;
    await request(app).post(`/admin/tickets/${second}/status`).set(headers).send({ status: "closed" });
    expect(await told()).toHaveLength(3);

    // An admin reply or any other status change tells the investor nothing of this kind, and the audit entry holds ids and statuses only.
    const audit = await prisma.auditLog.findMany({ where: { action: "ticket_status_changed", entityId: id } });
    expect(audit.every((a) => !String(a.details).includes(secret))).toBe(true);
  });
});

describe("history is kept", () => {
  it("a message, a file and a note can never be edited or deleted; the ticket cannot link both an investment and a package", async () => {
    const { user, investorProfile } = await createUser();
    const { user: admin, headers } = await asAdmin(["admin"]);
    const res = await open(user.id, { attachments: [await attach(user.id)] });
    const id = res.body.ticket.id;
    await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: "n" });

    const message = await prisma.ticketMessage.findFirstOrThrow({ where: { ticketId: id } });
    const file = await prisma.ticketAttachment.findFirstOrThrow({ where: { ticketId: id } });
    const note = await prisma.ticketInternalNote.findFirstOrThrow({ where: { ticketId: id } });
    await expect(prisma.ticketMessage.update({ where: { id: message.id }, data: { body: "edited" } })).rejects.toThrow();
    await expect(prisma.ticketMessage.delete({ where: { id: message.id } })).rejects.toThrow();
    await expect(prisma.ticketAttachment.update({ where: { id: file.id }, data: { fileName: "x" } })).rejects.toThrow();
    await expect(prisma.ticketAttachment.delete({ where: { id: file.id } })).rejects.toThrow();
    await expect(prisma.ticketInternalNote.update({ where: { id: note.id }, data: { body: "edited" } })).rejects.toThrow();
    await expect(prisma.ticketInternalNote.delete({ where: { id: note.id } })).rejects.toThrow();
    expect(admin.id).toBeTruthy();

    const category = await createCategory();
    const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
    const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id });
    await expect(prisma.supportTicket.update({ where: { id }, data: { investmentId: investment.id, packageId: pkg.package.id } })).rejects.toThrow();
  });

  it("the reply and note text is nowhere in the audit log", async () => {
    const { user } = await createUser();
    const { headers } = await asAdmin(["admin"]);
    const texts = ["alpha-first-message-text", "beta-investor-reply-text", "gamma-admin-reply-text", "delta-internal-note-text"];
    const id = (await open(user.id, { subject: "epsilon-subject-text", message: texts[0] })).body.ticket.id;
    await reply(user.id, id, { message: texts[1] });
    await adminReply(headers, id, { message: texts[2] });
    await request(app).post(`/admin/tickets/${id}/notes`).set(headers).send({ body: texts[3] });
    const everything = JSON.stringify(await prisma.auditLog.findMany()) + JSON.stringify(await prisma.notification.findMany());
    for (const text of [...texts, "epsilon-subject-text"]) expect(everything).not.toContain(text);
  });
});
