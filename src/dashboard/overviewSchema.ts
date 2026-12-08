import { z } from "zod";
import {
  DASHBOARD_OVERVIEW_BODY_MAX_VISIBLE_CHARS,
  DASHBOARD_OVERVIEW_IMAGE_MAX_BYTES,
  DASHBOARD_OVERVIEW_TITLE_MAX,
} from "../config/constants";
import { actorEntity } from "../lib/actors";
import { containsDisallowedMedia, isRichTextEffectivelyEmpty, richTextVisibleLength } from "../lib/richText";

// The investor dashboard's "what the company does" panel: one title, one block of rich text and an optional image, shared by every investor.

export const saveOverviewSchema = z.strictObject({
  title: z.string().trim().min(1, "Enter a title").max(DASHBOARD_OVERVIEW_TITLE_MAX, `Keep the title to ${DASHBOARD_OVERVIEW_TITLE_MAX} characters`),
  bodyHtml: z
    .string()
    .max(200_000)
    .refine((html) => !isRichTextEffectivelyEmpty(html), "Write some text for the panel")
    .refine((html) => !containsDisallowedMedia(html), "Images and video do not go inside the text: use the panel's image instead")
    .refine((html) => richTextVisibleLength(html) <= DASHBOARD_OVERVIEW_BODY_MAX_VISIBLE_CHARS, `Keep the text to ${DASHBOARD_OVERVIEW_BODY_MAX_VISIBLE_CHARS} characters`)
    .meta({ description: "Rich text (the editor's HTML). Sanitised when saved: what comes back may differ from what was sent." }),
  imageKey: z
    .string()
    .min(1)
    .max(1024)
    .nullable()
    .optional()
    .meta({ description: "The `objectKey` from the image presign, after uploading the file to its `uploadUrl`. Leave out to keep the current image; null to remove it." }),
});
export type SaveOverviewInput = z.infer<typeof saveOverviewSchema>;

export const overviewPresignSchema = z.strictObject({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive().max(DASHBOARD_OVERVIEW_IMAGE_MAX_BYTES, "That image is too large"),
});
export type OverviewPresignInput = z.infer<typeof overviewPresignSchema>;

// --- Response shapes (openapi only) ---

export const investorOverviewEntity = z.object({
  title: z.string(),
  bodyHtml: z.string().meta({ description: "Sanitised HTML. Render it through your own sanitiser as well." }),
  imageUrl: z.string().nullable().meta({ description: "A short-lived link to the image (about five minutes); fetch the overview again for a fresh one. Null when there is no image." }),
  updatedAt: z.string(),
});
export const investorOverviewResponseSchema = z.object({ overview: investorOverviewEntity.nullable().meta({ description: "Null until an administrator has written it: show nothing." }) });

export const adminOverviewEntity = investorOverviewEntity.extend({
  imageKey: z.string().nullable(),
  updatedBy: actorEntity.nullable(),
});
export const adminOverviewResponseSchema = z.object({ overview: adminOverviewEntity.nullable() });
export const overviewPresignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "PUT the file here with the same Content-Type as `mimeType`." }),
  objectKey: z.string().meta({ description: "Send as `imageKey` when saving the panel." }),
  expiresIn: z.number().int(),
});
