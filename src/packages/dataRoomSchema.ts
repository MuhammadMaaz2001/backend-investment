import { z } from "zod";
import { PackageUpdateStatus, PackageVersionTrigger } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { containsEmbeddedMedia, isRichTextEffectivelyEmpty, richTextVisibleLength } from "../lib/richText";
import {
  PACKAGE_NOTE_MAX,
  PACKAGE_UPDATE_BODY_HTML_MAX,
  PACKAGE_UPDATE_BODY_TEXT_MAX,
  PACKAGE_UPDATE_MAX_IMAGES,
  PACKAGE_UPDATE_TITLE_MAX,
} from "../config/constants";
import { packageDetailResponseSchema } from "./schema";

// Package data room: the updates feed, version history, internal notes and preview links. Request schemas are the ones the routes validate
// against; response shapes feed the OpenAPI document only.

const updateStatusEnum = z.enum(Object.values(PackageUpdateStatus) as [PackageUpdateStatus, ...PackageUpdateStatus[]]);
const versionTriggerEnum = z.enum(Object.values(PackageVersionTrigger) as [PackageVersionTrigger, ...PackageVersionTrigger[]]);

const pageFields = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10),
};

export const packageUpdateParamsSchema = z.object({ id: z.string().uuid(), updateId: z.string().uuid() });
export const packageVersionParamsSchema = z.object({ id: z.string().uuid(), versionNumber: z.coerce.number().int().min(1).max(1_000_000) });

// ---------- Updates ----------

const updateTitleSchema = z.string().trim().min(1).max(PACKAGE_UPDATE_TITLE_MAX);

// The body is HTML from the editor, sanitised on write, with no images, video or embedded frames (a post's pictures are its images).
const updateBodySchema = z
  .string()
  .max(PACKAGE_UPDATE_BODY_HTML_MAX, "The update is too large")
  .refine((html) => !containsEmbeddedMedia(html), { message: "Images, video and embedded content are not allowed in the text; add pictures as images" })
  .refine((html) => !isRichTextEffectivelyEmpty(html), { message: "The update cannot be empty" })
  .refine((html) => richTextVisibleLength(html) <= PACKAGE_UPDATE_BODY_TEXT_MAX, { message: `An update's text must be ${PACKAGE_UPDATE_BODY_TEXT_MAX} characters or fewer` });

const updateImageSchema = z.strictObject({
  objectKey: z.string().min(1).max(1024),
  fileName: optionalString(z.string().max(255)),
  altText: optionalString(z.string().max(300)),
  displayOrder: z.number().int().min(0).max(1000).optional(),
});

const imagesSchema = z.array(updateImageSchema).max(PACKAGE_UPDATE_MAX_IMAGES);

export const createPackageUpdateSchema = z.strictObject({
  title: updateTitleSchema,
  bodyHtml: updateBodySchema,
  images: imagesSchema.optional(),
});
export type CreatePackageUpdateInput = z.infer<typeof createPackageUpdateSchema>;

// Omitted leaves a field alone; images, when sent, is the post's whole set (an empty list clears it).
export const editPackageUpdateSchema = z
  .strictObject({
    title: updateTitleSchema.optional(),
    bodyHtml: updateBodySchema.optional(),
    images: imagesSchema.optional(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: "Send at least one field to change" });
export type EditPackageUpdateInput = z.infer<typeof editPackageUpdateSchema>;

export const listAdminUpdatesQuerySchema = z.object({
  status: optionalString(updateStatusEnum),
  ...pageFields,
});
export type ListAdminUpdatesQuery = z.infer<typeof listAdminUpdatesQuerySchema>;

export const listPublishedUpdatesQuerySchema = z.object(pageFields);
export type ListPublishedUpdatesQuery = z.infer<typeof listPublishedUpdatesQuerySchema>;

const adminUpdateImageEntity = z.object({
  id: z.string().uuid(),
  objectKey: z.string().meta({ description: "Raw storage key; not viewable, see viewUrl." }),
  fileName: z.string().nullable(),
  altText: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl: z.string().meta({ description: "Short-lived signed link, made fresh on every response, never stored." }),
});

export const adminPackageUpdateEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  title: z.string(),
  bodyHtml: z.string().meta({ description: "Sanitised HTML with no media. Sanitise again before rendering." }),
  status: updateStatusEnum,
  publishedAt: z.string().nullable(),
  createdBy: actorEntity,
  createdAt: z.string(),
  updatedAt: z.string(),
  images: z.array(adminUpdateImageEntity),
});

export const adminPackageUpdateResponseSchema = z.object({ update: adminPackageUpdateEntity });

export const adminPackageUpdatesResponseSchema = z.object({
  items: z.array(adminPackageUpdateEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const deletePackageUpdateResponseSchema = z.object({ deleted: z.literal(true) });

const investorUpdateImageEntity = z.object({
  id: z.string().uuid(),
  fileName: z.string().nullable(),
  altText: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl: z.string().meta({ description: "Short-lived signed link, made fresh on every response, never stored." }),
});

export const investorPackageUpdateEntity = z.object({
  id: z.string().uuid(),
  title: z.string(),
  bodyHtml: z.string().meta({ description: "Sanitised HTML with no media. Sanitise again before rendering." }),
  publishedAt: z.string(),
  images: z.array(investorUpdateImageEntity),
});

const investorPackageUpdatesPageSchema = z.object({
  items: z.array(investorPackageUpdateEntity).meta({ description: "Newest first (by when it was published, then id)." }),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const investorPackageUpdatesResponseSchema = investorPackageUpdatesPageSchema.extend({
  package: z.object({ id: z.string().uuid(), name: z.string() }).meta({ description: "The package these updates belong to, so an updates page has a title even when GET /packages/{id} is a 404 (an archived package a holder still holds)." }),
});

// ---------- Version history ----------

export const listVersionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListVersionsQuery = z.infer<typeof listVersionsQuerySchema>;

const versionChangeEntity = z.object({
  area: z.string().meta({ description: "Which part of the package: details, allocations, galleries, gallery_media, content_media, key_info, resources, documents, sections or faqs." }),
  action: z.enum(["added", "removed", "changed", "reordered"]),
  label: z.string().nullable().meta({ description: "The item's name in words (a heading, a question, a file name); null for the package's own details." }),
  fields: z.array(z.string()).optional().meta({ description: "For a change, which fields differ." }),
});

const versionSummaryEntity = z.object({
  versionNumber: z.number().int(),
  createdAt: z.string(),
  createdBy: actorEntity.nullable(),
  trigger: versionTriggerEnum,
  changes: z.array(versionChangeEntity).meta({ description: "What differs from the version before it; empty for the first version." }),
  contentHash: z.string(),
});

export const packageVersionsResponseSchema = z.object({
  items: z.array(versionSummaryEntity).meta({ description: "Newest first." }),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const packageVersionResponseSchema = z.object({
  version: versionSummaryEntity.extend({
    snapshot: z.record(z.string(), z.unknown()).meta({
      description:
        "The investor-visible content as it stood: package details, allocations, galleries and media, key information, resources, documents, sections and FAQs. Media and documents are storage keys, never signed links. It holds no bank details, default investor share, internal notes or updates.",
    }),
  }),
});

// ---------- Internal notes ----------

export const createPackageNoteSchema = z.strictObject({
  body: z.string().trim().min(1).max(PACKAGE_NOTE_MAX),
});
export type CreatePackageNoteInput = z.infer<typeof createPackageNoteSchema>;

export const listNotesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListNotesQuery = z.infer<typeof listNotesQuerySchema>;

const packageNoteEntity = z.object({
  id: z.string().uuid(),
  body: z.string().meta({ description: "Plain text. Render it as text, never as HTML." }),
  author: actorEntity,
  createdAt: z.string(),
});

export const packageNoteResponseSchema = z.object({ note: packageNoteEntity });
export const packageNotesResponseSchema = z.object({
  items: z.array(packageNoteEntity).meta({ description: "Newest first." }),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

// ---------- Preview ----------

export const previewLinkResponseSchema = z.object({
  token: z.string().meta({ description: "Shown once. Send it as the X-Preview-Token header to GET /packages/{id}/preview; never put it in a URL. It works for this package only, is read-only, and stops working at expiresAt or as soon as the package is published." }),
  expiresAt: z.string(),
});

export const packagePreviewResponseSchema = packageDetailResponseSchema.extend({
  updates: investorPackageUpdatesPageSchema.meta({ description: "The first page of published updates." }),
  previewExpiresAt: z.string(),
});
