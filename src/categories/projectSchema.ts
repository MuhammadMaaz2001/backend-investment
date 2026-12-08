import { z } from "zod";
import { MediaType, SiteStatus, SiteUpdateStatus } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { countrySchema } from "../lib/bankFields";
import { PROJECT_CITY_MAX, PROJECT_LATEST_UPDATES_MAX, PROJECT_MAX_MEDIA, PROJECT_NAME_MAX } from "../config/constants";
import { descriptionHtmlSchema } from "./schema";
import {
  createPackageUpdateSchema,
  editPackageUpdateSchema,
  listAdminUpdatesQuerySchema as packageAdminUpdatesQuery,
  listPublishedUpdatesQuerySchema,
} from "../packages/dataRoomSchema";

// Category projects and their updates. Request schemas are the ones the routes validate against; response shapes feed the OpenAPI
// document only. An update's request rules ARE the package update's (title, body with no media, at most six images).

const projectStatusEnum = z.enum(Object.values(SiteStatus) as [SiteStatus, ...SiteStatus[]]);
const projectUpdateStatusEnum = z.enum(Object.values(SiteUpdateStatus) as [SiteUpdateStatus, ...SiteUpdateStatus[]]);
const mediaTypeEnum = z.enum(Object.values(MediaType) as [MediaType, ...MediaType[]]);

export const categoryProjectParamsSchema = z.object({ id: z.string().uuid(), projectId: z.string().uuid() });
export const categoryProjectUpdateParamsSchema = z.object({ id: z.string().uuid(), projectId: z.string().uuid(), updateId: z.string().uuid() });
export const projectIdParamSchema = z.object({ id: z.string().uuid() });

const viewUrl = z.string().meta({ description: "Short-lived signed link, made fresh on every response, never stored." });
const SANITISED = "Sanitised HTML with no media. Sanitise again before rendering.";

// ---------- Projects (admin) ----------

const projectMediaSchema = z.strictObject({
  type: mediaTypeEnum,
  objectKey: z.string().min(1).max(1024),
  fileName: optionalString(z.string().max(255)),
  caption: optionalString(z.string().max(300)),
  displayOrder: z.number().int().min(0).max(1000).optional(),
});

const projectFields = {
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  descriptionHtml: descriptionHtmlSchema,
  city: z.string().trim().min(1).max(PROJECT_CITY_MAX).meta({ description: "A city only; never an exact address." }),
  country: countrySchema.meta({ description: "ISO 3166-1 alpha-2 code, e.g. AE." }),
  status: projectStatusEnum,
  startDate: z.iso.date().nullable().meta({ description: "YYYY-MM-DD; null when not known yet." }),
  displayOrder: z.number().int().min(0).max(100000),
  visible: z.boolean().meta({ description: "Whether the category's holders can see the project. A project is never deleted: hide it instead." }),
  media: z.array(projectMediaSchema).max(PROJECT_MAX_MEDIA).meta({
    description: `The project's whole set of photos and videos (at most ${PROJECT_MAX_MEDIA}), objectKeys from POST /admin/categories/{id}/presign with kind project_image or project_video. A file left out is deleted.`,
  }),
};

export const createProjectSchema = z.strictObject({
  ...projectFields,
  descriptionHtml: projectFields.descriptionHtml.optional(),
  status: projectFields.status.optional(),
  startDate: projectFields.startDate.optional(),
  displayOrder: projectFields.displayOrder.optional(),
  visible: projectFields.visible.optional(),
  media: projectFields.media.optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectSchema>;

// Omitted leaves a field alone; media, when sent, is the project's whole set (an empty list clears it).
export const editProjectSchema = z
  .strictObject({
    name: projectFields.name.optional(),
    descriptionHtml: projectFields.descriptionHtml.optional(),
    city: projectFields.city.optional(),
    country: projectFields.country.optional(),
    status: projectFields.status.optional(),
    startDate: projectFields.startDate.optional(),
    displayOrder: projectFields.displayOrder.optional(),
    visible: projectFields.visible.optional(),
    media: projectFields.media.optional(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: "Send at least one field to change" });
export type EditProjectInput = z.infer<typeof editProjectSchema>;

export type ProjectMediaInput = z.infer<typeof projectMediaSchema>;

const adminProjectMediaEntity = z.object({
  id: z.string().uuid(),
  type: mediaTypeEnum,
  objectKey: z.string().meta({ description: "Raw storage key; not viewable, see viewUrl." }),
  fileName: z.string().nullable(),
  caption: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl,
});

export const adminProjectEntity = z.object({
  id: z.string().uuid(),
  categoryId: z.string().uuid(),
  name: z.string(),
  descriptionHtml: z.string().meta({ description: SANITISED }),
  city: z.string(),
  country: z.string(),
  status: projectStatusEnum,
  startDate: z.string().nullable(),
  displayOrder: z.number().int(),
  visible: z.boolean(),
  createdBy: actorEntity,
  createdAt: z.string(),
  updatedAt: z.string(),
  media: z.array(adminProjectMediaEntity),
  publishedUpdateCount: z.number().int(),
});

export const adminProjectResponseSchema = z.object({ project: adminProjectEntity });
export const adminProjectsResponseSchema = z.object({ items: z.array(adminProjectEntity).meta({ description: "In display order, then name." }) });

// ---------- Project updates (admin) ----------

export const createProjectUpdateSchema = createPackageUpdateSchema;
export type CreateProjectUpdateInput = z.infer<typeof createProjectUpdateSchema>;
export const editProjectUpdateSchema = editPackageUpdateSchema;
export type EditProjectUpdateInput = z.infer<typeof editProjectUpdateSchema>;

export const listAdminProjectUpdatesQuerySchema = packageAdminUpdatesQuery.extend({ status: optionalString(projectUpdateStatusEnum) });
export type ListAdminProjectUpdatesQuery = z.infer<typeof listAdminProjectUpdatesQuerySchema>;

const updateImageAdminEntity = z.object({
  id: z.string().uuid(),
  objectKey: z.string().meta({ description: "Raw storage key; not viewable, see viewUrl." }),
  fileName: z.string().nullable(),
  altText: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl,
});

export const adminProjectUpdateEntity = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  title: z.string(),
  bodyHtml: z.string().meta({ description: SANITISED }),
  status: projectUpdateStatusEnum,
  publishedAt: z.string().nullable(),
  retractedAt: z.string().nullable(),
  retractedBy: actorEntity.nullable(),
  createdBy: actorEntity,
  createdAt: z.string(),
  updatedAt: z.string(),
  images: z.array(updateImageAdminEntity),
});

export const adminProjectUpdateResponseSchema = z.object({ update: adminProjectUpdateEntity });
export const adminProjectUpdatesResponseSchema = z.object({
  items: z.array(adminProjectUpdateEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
export const deleteProjectUpdateResponseSchema = z.object({ deleted: z.literal(true) });

// ---------- Investor ----------

export const listProjectUpdatesQuerySchema = listPublishedUpdatesQuerySchema;
export type ListProjectUpdatesQuery = z.infer<typeof listProjectUpdatesQuerySchema>;

export const latestProjectUpdatesQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(PROJECT_LATEST_UPDATES_MAX).default(3) });
export type LatestProjectUpdatesQuery = z.infer<typeof latestProjectUpdatesQuerySchema>;

export const investorCategoryResponseSchema = z.object({
  category: z.object({
    id: z.string().uuid(),
    name: z.string(),
    descriptionHtml: z.string().nullable().meta({ description: SANITISED }),
    coverImageViewUrl: viewUrl.nullable(),
    holdsCategory: z.boolean().meta({ description: "Whether the investor holds this category, so may open its projects (GET /categories/{id}/projects)." }),
  }),
});

const investorProjectMediaEntity = z.object({
  id: z.string().uuid(),
  type: mediaTypeEnum,
  fileName: z.string().nullable(),
  caption: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl,
});

const investorProjectSummaryEntity = z.object({
  id: z.string().uuid(),
  name: z.string(),
  city: z.string(),
  country: z.string().meta({ description: "ISO 3166-1 alpha-2 code." }),
  status: projectStatusEnum,
  startDate: z.string().nullable(),
  coverMedia: z
    .object({ type: mediaTypeEnum, viewUrl })
    .nullable()
    .meta({ description: "The project's first media item by display order (a photo or a video); null when it has none." }),
  latestUpdateAt: z.string().nullable(),
});

export const investorProjectsResponseSchema = z.object({
  category: z.object({ id: z.string().uuid(), name: z.string() }),
  items: z.array(investorProjectSummaryEntity).meta({ description: "In display order, then name." }),
});

export const investorProjectResponseSchema = z.object({
  project: z.object({
    id: z.string().uuid(),
    name: z.string(),
    descriptionHtml: z.string().meta({ description: SANITISED }),
    city: z.string(),
    country: z.string().meta({ description: "ISO 3166-1 alpha-2 code." }),
    status: projectStatusEnum,
    startDate: z.string().nullable(),
    category: z.object({ id: z.string().uuid(), name: z.string() }),
    media: z.array(investorProjectMediaEntity),
    updateCount: z.number().int(),
    latestUpdateAt: z.string().nullable(),
  }),
});

const investorUpdateImageEntity = z.object({
  id: z.string().uuid(),
  fileName: z.string().nullable(),
  altText: z.string().nullable(),
  displayOrder: z.number().int(),
  viewUrl,
});

export const investorProjectUpdatesResponseSchema = z.object({
  project: z.object({ id: z.string().uuid(), name: z.string() }),
  items: z
    .array(z.object({ id: z.string().uuid(), title: z.string(), bodyHtml: z.string().meta({ description: SANITISED }), publishedAt: z.string(), images: z.array(investorUpdateImageEntity) }))
    .meta({ description: "Newest first (by when it was published, then id)." }),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const latestProjectUpdatesResponseSchema = z.object({
  items: z
    .array(
      z.object({
        updateId: z.string().uuid(),
        projectId: z.string().uuid(),
        projectName: z.string(),
        categoryName: z.string(),
        title: z.string(),
        publishedAt: z.string(),
        firstImageViewUrl: viewUrl.nullable().meta({ description: "The update's first image; null when it has none." }),
      }),
    )
    .meta({ description: "Newest first, across every visible project of every category the investor holds." }),
});
