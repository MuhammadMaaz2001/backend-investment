import { z } from "zod";
import { Jurisdiction, PayoutFrequency } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { containsEmbeddedMedia, richTextVisibleLength } from "../lib/richText";
import { CATEGORY_DESCRIPTION_HTML_MAX, CATEGORY_DESCRIPTION_TEXT_MAX, CATEGORY_MEDIA_KINDS } from "../config/constants";

const jurisdictionEnum = z.enum(Object.values(Jurisdiction) as [Jurisdiction, ...Jurisdiction[]]);
const payoutCadenceEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);

export const categoryIdParamSchema = z.object({
  id: z.string().uuid(),
});

// A2 — payoutCadence RESTORED here (correction to the prior post-spec revision, which had
// moved this to Package.payoutOptions — see CLAUDE.md's "payout cadence moved back to
// Category" entry). Matches the original reference data: each category has exactly one fixed
// cadence (Gold Trading -> half_yearly, Gold Mining -> yearly, Commodity Trading -> quarterly,
// etc). Required — every category has a real cadence, no "not yet decided" state. Reuses the
// existing PayoutFrequency enum rather than recreating the dropped PayoutCadence enum.
export const createCategorySchema = z.object({
  spvId: z.string().uuid(),
  name: z.string().min(1).max(200),
  payoutCadence: payoutCadenceEnum,
  displayOrder: z.number().int().optional(),
});
export type CreateCategoryInput = z.infer<typeof createCategorySchema>;

// A3 — a category in use is deactivated via active:false (categories are referenced by packages/investments); only one never
// used can be deleted, through deletion/.
// A category's (or project's) description: editor HTML, sanitised on write, with no images, video or embedded frames (pictures go in the
// cover and the project's media). Exported for categories/projectSchema.ts.
export const descriptionHtmlSchema = z
  .string()
  .max(CATEGORY_DESCRIPTION_HTML_MAX, "The description is too large")
  .refine((html) => !containsEmbeddedMedia(html), { message: "Images, video and embedded content are not allowed in the description" })
  .refine((html) => richTextVisibleLength(html) <= CATEGORY_DESCRIPTION_TEXT_MAX, { message: `A description must be ${CATEGORY_DESCRIPTION_TEXT_MAX} characters or fewer` });

export const updateCategorySchema = z.object({
  spvId: z.string().uuid().optional().meta({ description: "Moves the category to another existing SPV." }),
  name: optionalString(z.string().min(1).max(200)),
  payoutCadence: payoutCadenceEnum.optional(),
  active: z.boolean().optional(),
  displayOrder: z.number().int().optional(),
  // The profile investors read on package pages. null (or an empty editor) clears the description; null removes the cover.
  descriptionHtml: descriptionHtmlSchema.nullable().optional(),
  coverImageKey: z.string().min(1).max(1024).nullable().optional().meta({ description: "An objectKey from POST /admin/categories/{id}/presign with kind cover_image; null removes the cover." }),
});
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;

export const categoryPresignSchema = z.object({
  kind: z.enum(CATEGORY_MEDIA_KINDS),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive(),
});
export type CategoryPresignInput = z.infer<typeof categoryPresignSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

export const categoryEntity = z.object({
  id: z.string().uuid(),
  spvId: z.string().uuid(),
  name: z.string(),
  payoutCadence: payoutCadenceEnum,
  active: z.boolean(),
  displayOrder: z.number().int().nullable(),
  descriptionHtml: z.string().nullable().meta({ description: "Sanitised HTML with no media. Sanitise again before rendering." }),
  coverImageKey: z.string().nullable().meta({ description: "Raw storage key; not viewable, see coverImageViewUrl where given." }),
});

const spvSummarySchema = z.object({
  name: z.string(),
  jurisdiction: jurisdictionEnum,
});

// A1
export const listCategoriesResponseSchema = z.object({
  categories: z.array(categoryEntity.extend({ spv: spvSummarySchema })),
});

// A2, A3
export const categoryResponseSchema = z.object({
  category: categoryEntity,
});

// GET /admin/categories/{id}
export const categoryDetailResponseSchema = z.object({
  category: categoryEntity.extend({
    coverImageViewUrl: z.string().nullable().meta({ description: "Short-lived signed link, made fresh on every response, never stored." }),
    projectCount: z.number().int(),
  }),
});

// POST /admin/categories/{id}/presign
export const categoryPresignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "Pre-signed PUT url: upload the file directly to this, not to the API." }),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});
