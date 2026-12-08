import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { sanitizeRichHtml } from "../../src/lib/sanitizeRichHtml";
import { createAdmin } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

// M2 - admin-authored HTML (content sections, the disclaimer) is sanitized when it is written, with an allowlist that matches
// what the editor produces and the frontends render.

describe("sanitizeRichHtml", () => {
  it("drops scripts, event handlers, javascript: links and unknown tags", () => {
    expect(sanitizeRichHtml('<p onclick="x()">Hi</p><script>alert(1)</script>')).toBe("<p>Hi</p>");
    expect(sanitizeRichHtml('<img src="http://x/y.png" onerror="alert(1)">')).toBe('<img src="http://x/y.png" />');
    expect(sanitizeRichHtml('<a href="javascript:alert(1)">go</a>')).toBe("<a>go</a>");
    expect(sanitizeRichHtml('<a href="data:text/html;base64,AAAA">go</a>')).toBe("<a>go</a>");
    expect(sanitizeRichHtml('<form action="/x"><input name="a"><button>b</button></form>')).not.toMatch(/<form|<input|<button/);
    expect(sanitizeRichHtml('<svg onload="alert(1)"><circle/></svg><style>p{}</style>')).toBe("");
    expect(sanitizeRichHtml('<img src="javascript:alert(1)">')).not.toContain("javascript");
  });

  it("keeps what the editor produces: formatting, headings, lists, links, tables", () => {
    const html =
      '<h2>Title</h2><p><strong>bold</strong> <em>it</em> <u>u</u> <s>s</s> <code>c</code></p><ul><li>a</li></ul><ol start="2"><li>b</li></ol>' +
      '<blockquote>q</blockquote><hr><a href="https://example.com/a?b=1&amp;c=2">link</a><a href="mailto:a@b.co">m</a>' +
      '<table><colgroup><col style="width: 50%"></colgroup><thead><tr><th colspan="2">H</th></tr></thead><tbody><tr><td rowspan="2" colwidth="100">x</td><td>y</td></tr></tbody></table>';
    expect(sanitizeRichHtml(html).replace(/ \/>/g, ">")).toContain('<th colspan="2">H</th>');
    const out = sanitizeRichHtml(html);
    for (const part of ["<h2>Title</h2>", "<strong>bold</strong>", "<ol start=\"2\">", "<blockquote>q</blockquote>", '<a href="https://example.com/a?b=1&amp;c=2">link</a>', '<a href="mailto:a@b.co">m</a>', '<td rowspan="2" colwidth="100">x</td>']) {
      expect(out, part).toContain(part);
    }
  });

  it("keeps editor media: src, size, style width and data-object-key, untouched, so the media refresh still finds its key", () => {
    const src = "http://localhost:9000/bucket/packages/p1/gallery_image/k-i.png?X-Amz-Algorithm=AWS4&amp;X-Amz-Expires=300";
    const img = `<img src="${src}" alt="a" width="300" style="width: 300px" data-object-key="packages/p1/gallery_image/k-i.png">`;
    const out = sanitizeRichHtml(`<p>${img}</p>`);
    expect(out).toContain(`src="${src}"`);
    expect(out).toContain('data-object-key="packages/p1/gallery_image/k-i.png"');
    expect(out).toContain('style="width:300px"');
    const video = sanitizeRichHtml('<video src="http://localhost:9000/b/v.mp4" controls width="400" data-object-key="packages/p1/v.mp4"></video>');
    expect(video).toContain("controls");
    expect(video).toContain('data-object-key="packages/p1/v.mp4"');
  });

  it("limits inline style to font-size, font-family and a plain width", () => {
    const out = sanitizeRichHtml('<span style="font-size: 18px; font-family: \'Open Sans\', sans-serif; position: fixed; color: red; background: url(http://evil/x.png)">t</span>');
    expect(out).toContain("font-size:18px");
    expect(out).toContain("font-family:");
    expect(out).not.toMatch(/position|color:|background|url\(/);
    expect(sanitizeRichHtml('<span style="font-family: url(http://evil/x)">t</span>')).toBe("<span>t</span>");
    expect(sanitizeRichHtml('<img src="http://x/i.png" style="width: calc(100vw)">')).not.toContain("style");
  });

  it("allows only YouTube embeds in an iframe", () => {
    const ok = '<div data-youtube-video=""><iframe src="https://www.youtube.com/embed/abc123" width="640" height="480" allowfullscreen="true" frameborder="0"></iframe></div>';
    expect(sanitizeRichHtml(ok)).toContain('src="https://www.youtube.com/embed/abc123"');
    expect(sanitizeRichHtml(ok)).toContain("data-youtube-video");
    expect(sanitizeRichHtml('<iframe src="https://www.youtube-nocookie.com/embed/abc"></iframe>')).toContain("youtube-nocookie.com/embed/abc");
    expect(sanitizeRichHtml('<iframe src="https://evil.example.com/embed/abc"></iframe>')).toBe("");
    expect(sanitizeRichHtml('<iframe src="https://www.youtube.com/watch?v=abc"></iframe>')).toBe("");
    expect(sanitizeRichHtml('<iframe src="http://www.youtube.com/embed/abc"></iframe>')).toBe("");
    expect(sanitizeRichHtml('<iframe srcdoc="<script>alert(1)</script>"></iframe>')).toBe("");
  });

  it("makes a new-tab link safe, and is idempotent", () => {
    expect(sanitizeRichHtml('<a href="https://x.test" target="_blank">x</a>')).toBe('<a href="https://x.test" target="_blank" rel="noopener noreferrer">x</a>');
    const messy = '<p style="font-size: 12px" onclick="x">a <b>b</b><script>1</script> <a href="javascript:1">c</a></p>';
    const once = sanitizeRichHtml(messy);
    expect(sanitizeRichHtml(once)).toBe(once);
  });
});

describe("written through the API", () => {
  it("content sections and the disclaimer are stored sanitized; callouts and metrics are plain text and untouched", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const h = authHeaderFor(user.id, { roles: ["admin"] });
    const pkg = await createDraftPackage();

    const content = await request(app)
      .put(`/admin/packages/${pkg.id}/content`)
      .set(h)
      .send({
        sections: [
          { blockType: "richtext", heading: "A", content: '<p onclick="x()">Hello</p><script>alert(1)</script><img src="x" onerror="y()">' },
          { blockType: "table", content: '<table><tr><td onmouseover="z()">c</td></tr></table>' },
          { blockType: "callout", content: { variant: "info", body: "<b>plain</b> text" } },
        ],
      });
    expect(content.status, JSON.stringify(content.body)).toBe(200);
    const rows = await prisma.packageSection.findMany({ where: { packageId: pkg.id }, orderBy: { displayOrder: "asc" } });
    const richtext = rows.find((r) => r.blockType === "richtext")!;
    expect(richtext.content).not.toMatch(/script|onclick|onerror/);
    expect(richtext.content).toContain("Hello");
    expect(rows.find((r) => r.blockType === "table")!.content).not.toContain("onmouseover");
    expect(JSON.stringify(rows.find((r) => r.blockType === "callout")!.blockData)).toContain("<b>plain</b> text");

    const patched = await request(app).patch(`/admin/packages/${pkg.id}`).set(h).send({ disclaimerText: '<p onclick="x()">Risk <a href="javascript:alert(1)">link</a></p><script>1</script>' });
    expect(patched.status).toBe(200);
    const stored = (await prisma.package.findUniqueOrThrow({ where: { id: pkg.id } })).disclaimerText!;
    expect(stored).toBe("<p>Risk <a>link</a></p>");

    const created = await request(app)
      .post("/admin/packages")
      .set(h)
      .send({ name: "Sanitised", subtitle: "s", minInvestment: "50000.00", tenureYears: 3, isDynamic: false, disclaimerText: "<p>Fine</p><script>x</script>", roiMin: "14", roiMax: "17" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.package.disclaimerText).toBe("<p>Fine</p>");
  });
});
