import { describe, expect, it } from "vitest";
import * as packagesService from "../../src/packages/service";
import { createDraftPackage } from "../factories/catalog";

// Locks in a real data-loss bug fix: B6's `documents[]` reconciliation used to delete every
// row not present in the current request. Content-media rows (admin-web's rich-text inline
// image/video convention — a `documents[]` item titled "__content_image__:..."/
// "__content_video__:...") are never echoed back into `documents[]` on a later save, so ANY
// unrelated documents[] write (e.g. registering one ordinary PDF) silently wiped out every
// other already-existing content-media row. Fixed via reconcileCollection's
// `deleteMissing: false` for that one collection (packages/service.ts) — this test fails if
// that flag is ever removed or defaulted back to true for content-media.
describe("Saving an unrelated document does not wipe a package's inline content media", () => {
  it("keeps an existing content-media row after a later, unrelated documents[] save", async () => {
    const pkg = await createDraftPackage();

    const first = await packagesService.upsertContent(pkg.id, {
      documents: [
        {
          title: "__content_image__:diagram.png",
          fileUrl: `packages/${pkg.id}/cover_image/test-diagram.png`,
        },
      ],
    });

    expect(first.contentMedia).toHaveLength(1);
    expect(first.documents).toHaveLength(0);
    const contentMediaId = first.contentMedia[0].id;

    const second = await packagesService.upsertContent(pkg.id, {
      documents: [
        {
          title: "Investment Fact Sheet.pdf",
          fileUrl: `packages/${pkg.id}/document/test-factsheet.pdf`,
        },
      ],
    });

    expect(second.contentMedia).toHaveLength(1);
    expect(second.contentMedia[0].id).toBe(contentMediaId);
    expect(second.documents).toHaveLength(1);
    expect(second.documents[0].title).toBe("Investment Fact Sheet.pdf");
  });
});
