import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createAdmin } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

// Locks in disclaimerHtmlSchema (packages/schema.ts) — the disclaimer is now HTML from the same
// rich-text editor as content sections, but images/video are disallowed (unlike content
// sections) and the length budget is measured on visible text, not raw markup. See CLAUDE.md's
// "rich text for the package disclaimer" entry.
describe("Package disclaimer HTML validation", () => {
  async function patchDisclaimer(disclaimerText: unknown) {
    const { user } = await createAdmin({ roles: ["admin"] });
    const pkg = await createDraftPackage();
    return request(app)
      .patch(`/admin/packages/${pkg.id}`)
      .set(authHeaderFor(user.id, { roles: ["admin"] }))
      .send({ disclaimerText });
  }

  it("accepts formatting HTML — headings, bold, lists, links", async () => {
    const html =
      "<h2>Risk Disclosure</h2><p>By investing you accept the <strong>risks</strong> described here.</p>" +
      "<ul><li>Capital is at risk</li></ul><p><a href=\"https://example.com/risks\">Full policy</a></p>";
    const res = await patchDisclaimer(html);
    expect(res.status).toBe(200);
    expect(res.body.package.disclaimerText).toBe(html);
  });

  it("rejects an <img> tag", async () => {
    const res = await patchDisclaimer("<p>See the chart below.</p><img src=\"https://example.com/chart.png\">");
    expect(res.status).toBe(422);
  });

  it("rejects a <video> tag", async () => {
    const res = await patchDisclaimer('<p>Watch this.</p><video src="https://example.com/v.mp4"></video>');
    expect(res.status).toBe(422);
  });

  it("rejects a <picture>/<source> wrapper around an image", async () => {
    const res = await patchDisclaimer(
      '<picture><source srcset="https://example.com/chart.webp" type="image/webp"></picture>',
    );
    expect(res.status).toBe(422);
  });

  it("rejects disclaimer text over the visible-text budget", async () => {
    const res = await patchDisclaimer(`<p>${"a".repeat(50001)}</p>`);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("50,000 characters or fewer");
  });

  it("accepts disclaimer text at exactly the visible-text budget even with markup overhead pushing raw length higher", async () => {
    // 50,000 visible characters, but the surrounding <p> tags and repeated <br> separators push
    // the raw HTML length past 50,000 — proving the limit is measured on stripped text, not
    // on the raw markup string. (Longer than the old 5,000 and 20,000 limits, and past the global JSON body limit.)
    const paragraphs = Array.from({ length: 500 }, () => "a".repeat(100));
    const html = paragraphs.map((p) => `<p>${p}</p>`).join("<br>");
    expect(html.length).toBeGreaterThan(50000);
    const res = await patchDisclaimer(html);
    expect(res.status).toBe(200);
  });

  it("rejects raw HTML over the anti-abuse ceiling even if visible text is short", async () => {
    // Visible text is tiny (a handful of characters) but the markup itself is bloated past the
    // 200,000-character raw ceiling — the anti-abuse cap catches this even though the visible-text
    // budget alone would not.
    const bloatedHtml = `<span data-junk="${"x".repeat(200050)}">hi</span>`;
    const res = await patchDisclaimer(bloatedHtml);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("50,000 characters");
  });

  it("accepts markup-heavy text just under the HTML ceiling", async () => {
    const html = `<span data-junk="${"x".repeat(150000)}">legal text</span>`;
    expect(html.length).toBeLessThan(200000);
    expect((await patchDisclaimer(html)).status).toBe(200);
  });

  it("allows saving a markup-only empty document (caught as missing at publish/commit time instead)", async () => {
    const res = await patchDisclaimer("<p></p>");
    expect(res.status).toBe(200);
    expect(res.body.package.disclaimerText).toBe("<p></p>");
  });
});
