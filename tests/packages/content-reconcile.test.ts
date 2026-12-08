import { describe, expect, it } from "vitest";
import * as packagesService from "../../src/packages/service";
import { createCategory, createDraftPackage } from "../factories/catalog";

// Locks in reconcileCollection's upsert-by-id semantics (packages/service.ts) — B6 has had a
// real data-loss bug in this exact area before (content-media rows silently deleted by an
// unrelated save, see tests/packages/content-media-regression.test.ts for that one). This test
// covers the more basic guarantee: re-saving the SAME content by id must not duplicate or
// re-mint ids, since callers (admin-web) rely on ids staying stable across saves.
describe("Package content re-save (B6) keeps ids stable and loses nothing", () => {
  it("keeps the same ids and item counts across an identical re-save", async () => {
    const category = await createCategory();
    const pkg = await createDraftPackage();

    const first = await packagesService.upsertContent(pkg.id, {
      galleries: [{ categoryId: category.id, title: "Aerial Shots" }],
      keyInfo: [{ label: "Minimum", value: "USD 50,000" }],
      sections: [{ blockType: "richtext", content: "<p>About</p>" }],
    });

    expect(first.galleries).toHaveLength(1);
    expect(first.keyInfo).toHaveLength(1);
    expect(first.sections).toHaveLength(1);

    const galleryId = first.galleries[0].id;
    const keyInfoId = first.keyInfo[0].id;
    const sectionId = first.sections[0].id;

    const second = await packagesService.upsertContent(pkg.id, {
      galleries: [{ id: galleryId, categoryId: category.id, title: "Aerial Shots" }],
      keyInfo: [{ id: keyInfoId, label: "Minimum", value: "USD 50,000" }],
      sections: [{ id: sectionId, blockType: "richtext", content: "<p>About</p>" }],
    });

    expect(second.galleries).toHaveLength(1);
    expect(second.galleries[0].id).toBe(galleryId);
    expect(second.keyInfo).toHaveLength(1);
    expect(second.keyInfo[0].id).toBe(keyInfoId);
    expect(second.sections).toHaveLength(1);
    expect(second.sections[0].id).toBe(sectionId);
  });

  it("re-saving the same section three times in a row does not duplicate or lose it", async () => {
    const pkg = await createDraftPackage();

    let result = await packagesService.upsertContent(pkg.id, {
      sections: [{ blockType: "richtext", content: "<p>v1</p>" }],
    });
    const sectionId = result.sections[0].id;

    for (let i = 0; i < 3; i++) {
      result = await packagesService.upsertContent(pkg.id, {
        sections: [{ id: sectionId, blockType: "richtext", content: "<p>v1</p>" }],
      });
    }

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0].id).toBe(sectionId);
  });

  it("removes a row that's dropped from the array (the array is the full desired state)", async () => {
    const pkg = await createDraftPackage();

    const first = await packagesService.upsertContent(pkg.id, {
      keyInfo: [
        { label: "Minimum", value: "USD 50,000" },
        { label: "Tenure", value: "3 years" },
      ],
    });
    expect(first.keyInfo).toHaveLength(2);
    const keepId = first.keyInfo[0].id;

    const second = await packagesService.upsertContent(pkg.id, {
      keyInfo: [{ id: keepId, label: "Minimum", value: "USD 50,000" }],
    });

    expect(second.keyInfo).toHaveLength(1);
    expect(second.keyInfo[0].id).toBe(keepId);
  });
});
