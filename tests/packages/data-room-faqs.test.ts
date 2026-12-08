import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createDraftPackage } from "../factories/catalog";
import { dataRoomAdmin, holder, publishedPackageId } from "../factories/dataRoom";

// FAQs are a content collection like the others: PUT /admin/packages/:id/content replaces the whole set (omitted = untouched, [] = cleared).

const put = (id: string, h: object, body: object) => request(app).put(`/admin/packages/${id}/content`).set(h).send(body);

describe("package FAQs", () => {
  it("are saved as a whole set, returned in display order to admins and investors, with the investor shape built field by field", async () => {
    const { h } = await dataRoomAdmin();
    const id = await publishedPackageId();
    const saved = await put(id, h, {
      faqs: [
        { question: "Third?", answerHtml: "<p>c</p>", displayOrder: 30 },
        { question: "First?", answerHtml: "<p><strong>a</strong></p>", displayOrder: 10 },
        { question: "Second?", answerHtml: "<p>b</p>", displayOrder: 20 },
      ],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.faqs.map((f: { question: string }) => f.question)).toEqual(["First?", "Second?", "Third?"]);

    const { h: investorHeaders } = await holder(id);
    const investor = await request(app).get(`/packages/${id}`).set(investorHeaders);
    expect(investor.status).toBe(200);
    expect(investor.body.faqs.map((f: { question: string }) => f.question)).toEqual(["First?", "Second?", "Third?"]);
    expect(Object.keys(investor.body.faqs[0]).sort()).toEqual(["answerHtml", "displayOrder", "id", "question"]);
  });

  it("without a displayOrder, keep the order they were sent in", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const saved = await put(pkg.id, h, { faqs: [{ question: "B", answerHtml: "<p>b</p>" }, { question: "A", answerHtml: "<p>a</p>" }, { question: "C", answerHtml: "<p>c</p>" }] });
    expect(saved.status).toBe(200);
    expect(saved.body.faqs.map((f: { question: string }) => f.question)).toEqual(["B", "A", "C"]);
  });

  it("omitting faqs leaves them alone, an id updates in place, a missing one is deleted and [] clears them all", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const first = await put(pkg.id, h, { faqs: [{ question: "Keep?", answerHtml: "<p>1</p>" }, { question: "Drop?", answerHtml: "<p>2</p>" }] });
    const keepId = first.body.faqs[0].id as string;

    const other = await put(pkg.id, h, { keyInfo: [{ label: "L", value: "V" }] });
    expect(other.body.faqs).toHaveLength(2);

    const edited = await put(pkg.id, h, { faqs: [{ id: keepId, question: "Kept?", answerHtml: "<p>1b</p>" }] });
    expect(edited.body.faqs).toHaveLength(1);
    expect(edited.body.faqs[0]).toMatchObject({ id: keepId, question: "Kept?" });

    const cleared = await put(pkg.id, h, { faqs: [] });
    expect(cleared.body.faqs).toEqual([]);
    expect(await prisma.packageFaq.count({ where: { packageId: pkg.id } })).toBe(0);
  });

  it("an id that belongs to another package is refused whole", async () => {
    const { h } = await dataRoomAdmin();
    const a = await createDraftPackage({ name: "A" });
    const b = await createDraftPackage({ name: "B" });
    const created = await put(a.id, h, { faqs: [{ question: "Mine?", answerHtml: "<p>a</p>" }] });
    const res = await put(b.id, h, { faqs: [{ id: created.body.faqs[0].id, question: "Stolen?", answerHtml: "<p>x</p>" }] });
    expect(res.status).toBe(400);
    expect((await prisma.packageFaq.findUniqueOrThrow({ where: { id: created.body.faqs[0].id } })).question).toBe("Mine?");
  });

  it("answers are sanitised on write", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const res = await put(pkg.id, h, { faqs: [{ question: "Q?", answerHtml: '<p onclick="x()">Hi <a href="javascript:alert(1)">there</a></p><script>alert(1)</script>' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.faqs[0].answerHtml).toBe("<p>Hi <a>there</a></p>");
  });

  it("an answer with images, video or an embedded frame is refused, as is an empty one", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const refused = [
      '<p>x</p><img src="http://x/y.png">',
      '<video src="http://x/y.mp4"></video>',
      '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
      "<p></p>",
      "<p>&nbsp;</p>",
    ];
    for (const answerHtml of refused) {
      const res = await put(pkg.id, h, { faqs: [{ question: "Q?", answerHtml }] });
      expect({ answerHtml, status: res.status }).toEqual({ answerHtml, status: 422 });
    }
    // Text that is only markup the sanitiser removes is empty once clean: a 422 with a message, never a database error.
    const scriptOnly = await put(pkg.id, h, { faqs: [{ question: "Q?", answerHtml: "<script>alert(1)</script>" }] });
    expect(scriptOnly.status).toBe(422);
    expect(await prisma.packageFaq.count({ where: { packageId: pkg.id } })).toBe(0);
  });

  it("the count and every length are capped", async () => {
    const { h } = await dataRoomAdmin();
    const pkg = await createDraftPackage();
    const one = (over: object) => ({ question: "Q?", answerHtml: "<p>a</p>", ...over });
    expect((await put(pkg.id, h, { faqs: [one({ question: "" })] })).status).toBe(422);
    expect((await put(pkg.id, h, { faqs: [one({ question: "q".repeat(301) })] })).status).toBe(422);
    expect((await put(pkg.id, h, { faqs: [one({ answerHtml: `<p>${"a".repeat(3001)}</p>` })] })).status).toBe(422);
    expect((await put(pkg.id, h, { faqs: [one({ answerHtml: `<p>${"a".repeat(10001)}</p>` })] })).status).toBe(422);
    expect((await put(pkg.id, h, { faqs: Array.from({ length: 51 }, (_, i) => one({ question: `Q${i}?` })) })).status).toBe(422);
    expect((await put(pkg.id, h, { faqs: Array.from({ length: 50 }, (_, i) => one({ question: `Q${i}?` })) })).status).toBe(200);
    expect((await put(pkg.id, h, { faqs: [one({ id: randomUUID(), displayOrder: -1 })] })).status).toBe(422);
  });
});
