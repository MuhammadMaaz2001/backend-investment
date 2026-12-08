import { z } from "zod";
import { BlockType, MediaType, PackageStatus, PayoutFrequency } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";
import { containsDisallowedMedia, containsEmbeddedMedia, isRichTextEffectivelyEmpty, richTextVisibleLength, withDisclaimerLengthLimits } from "../lib/richText";
import { countrySchema, ibanSchema, routingNumberSchema, swiftBicSchema } from "../lib/bankFields";
import { PACKAGE_FAQ_ANSWER_HTML_MAX, PACKAGE_FAQ_ANSWER_TEXT_MAX, PACKAGE_FAQ_MAX_COUNT, PACKAGE_FAQ_QUESTION_MAX } from "../config/constants";
import { BRAND } from "../config/brand";

const packageStatusEnum = z.enum(Object.values(PackageStatus) as [PackageStatus, ...PackageStatus[]]);
const mediaTypeEnum = z.enum(Object.values(MediaType) as [MediaType, ...MediaType[]]);
const blockTypeEnum = z.enum(Object.values(BlockType) as [BlockType, ...BlockType[]]);
const payoutFrequencyEnum = z.enum(Object.values(PayoutFrequency) as [PayoutFrequency, ...PayoutFrequency[]]);

const moneyDecimalString = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount")
  .refine((v) => parseFloat(v) > 0, "Must be greater than 0");

// roi_min/roi_max are Decimal(5,2) — percentages, up to 2 decimal places
const percentDecimalString = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a valid percentage");

// The investor's default share of a profit (returns engine): 0 to 100, up to 2 decimal places.
const sharePctString = z
  .string()
  .regex(/^\d{1,3}(\.\d{1,2})?$/, "Must be a valid percentage")
  .refine((v) => parseFloat(v) <= 100, "Cannot be above 100");

// One annual ROI range per tenure, for a package whose tenure the investor chooses.
export const roiTierSchema = z.strictObject({
  tenureYears: z.number().int().min(1).max(30),
  roiMin: percentDecimalString,
  roiMax: percentDecimalString,
});
export type RoiTierBody = z.infer<typeof roiTierSchema>;

// weight is Decimal(5,4) — up to 4 decimal places
const weightDecimalString = z
  .string()
  .regex(/^\d(\.\d{1,4})?$/, "Must be a valid weight")
  .refine((v) => {
    const n = parseFloat(v);
    return n > 0 && n <= 1;
  }, "Must be greater than 0 and at most 1");

export const packageIdParamSchema = z.object({
  id: z.string().uuid(),
});

// disclaimerText — post-spec addition — now holds HTML, authored with the same rich-text
// editor as content sections (formatting/headings/lists/links), but images and video are
// disallowed here (unlike content sections). Two independent limits, for two independent
// reasons:
//   - DISCLAIMER_MAX_HTML_CHARS is a raw-markup anti-abuse ceiling only, generous enough that
//     normal formatting overhead never approaches it.
//   - DISCLAIMER_MAX_VISIBLE_CHARS is the actual author-facing budget, measured on the VISIBLE
//     text (tags/entities stripped via richTextVisibleLength) so formatting markup doesn't eat
//     into it. Both live in withDisclaimerLengthLimits (lib/richText.ts), shared with the pooling disclaimer.
// An empty-but-for-markup document (e.g. "<p></p>") is allowed to be SAVED (same as a
// whitespace-only plain-text value always was) — it's caught as "missing" at publish/commit
// time via isRichTextEffectivelyEmpty (packages/service.ts's assertPublishReady,
// investments/service.ts's commit()), not rejected here.
const disclaimerHtmlSchema = withDisclaimerLengthLimits(z.string()).refine((html) => !containsDisallowedMedia(html), {
  message: "Images and video are not allowed in the disclaimer",
});

// The package's receiving bank account — where an investor sends their money. Sent whole, never
// piecemeal: a PATCH carrying bankDetails replaces the stored account, so what is saved is always a
// complete, usable account (there is no half-filled state to publish by accident). The package
// builder reports it missing at publish time as "bank_details" until one has been saved.
//   - bankName/accountName/bankAddress: plain bounded strings — no international format to check.
//   - city/stateProvince/postalCode: optional; many countries have no state or postal code.
//   - country: required, an ISO 3166-1 alpha-2 code. currency: ISO 4217, three letters.
//   - accountNumber: free text, 1-64 characters — formats vary too much by country to check a shape.
//   - iban/swiftBic/routing numbers: validated by lib/bankFields.ts (loose by design — the routing
//     numbers have no format rule, only blank is refused).
//   - at least one of accountNumber/iban: an account with neither has nowhere to route money to.
// An optional field sent as "" is treated as omitted and stored as a real NULL, never an empty string.
export const packageBankDetailsSchema = z
  .object({
    bankName: z.string().trim().min(1).max(200),
    accountName: z.string().trim().min(1).max(200),
    accountNumber: optionalString(z.string().trim().min(1).max(64)),
    iban: optionalString(ibanSchema),
    swiftBic: optionalString(swiftBicSchema),
    bankAddress: z.string().trim().min(1).max(500),
    city: optionalString(z.string().trim().min(1).max(100)),
    stateProvince: optionalString(z.string().trim().min(1).max(100)),
    postalCode: optionalString(z.string().trim().min(1).max(20)),
    country: countrySchema,
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Must be an ISO 4217 currency code, e.g. USD"),
    achRoutingNumber: optionalString(routingNumberSchema),
    fedwireRoutingNumber: optionalString(routingNumberSchema),
  })
  .refine((d) => !!(d.accountNumber || d.iban), {
    message: "Provide either accountNumber or iban",
    path: ["accountNumber"],
  });
export type PackageBankDetailsInput = z.infer<typeof packageBankDetailsSchema>;

// B1
export const listPackagesQuerySchema = z.object({
  status: optionalString(packageStatusEnum),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListPackagesQueryInput = z.infer<typeof listPackagesQuerySchema>;

// B3
export const createPackageSchema = z
  .object({
    name: z.string().min(1).max(200),
    subtitle: optionalString(z.string().max(300)),
    roiMin: optionalString(percentDecimalString),
    roiMax: optionalString(percentDecimalString),
    // Package terms for the returns engine (admin-only). Apply to NEW investments only. roiTiers, when sent,
    // replaces the whole set (an empty list clears it) and is only for a package whose tenure the investor chooses.
    defaultInvestorSharePct: optionalString(sharePctString),
    roiTiers: z.array(roiTierSchema).max(10).optional(),
    minInvestment: moneyDecimalString,
    tenureYears: z.number().int().positive().optional(),
    isDynamic: z.boolean(),
    // Per-package investment disclaimer (Slice 3) — HTML from the same rich-text editor as
    // content sections, images/video disallowed — see disclaimerHtmlSchema above.
    disclaimerText: optionalString(disclaimerHtmlSchema),
    // The receiving bank account for this package — see packageBankDetailsSchema above.
    bankDetails: packageBankDetailsSchema.optional(),
  })
  .refine((d) => !d.roiMin || !d.roiMax || parseFloat(d.roiMin) <= parseFloat(d.roiMax), {
    message: "roiMin must be <= roiMax",
    path: ["roiMax"],
  })
  .refine((d) => d.isDynamic || d.tenureYears !== undefined, {
    message: "tenureYears is required unless isDynamic is true",
    path: ["tenureYears"],
  });
export type CreatePackageInput = z.infer<typeof createPackageSchema>;

// B4 — isDynamic/tenureYears is a partial update here, so the "tenureYears required unless
// isDynamic" invariant is checked in the service against the merged (existing + incoming)
// state, not here — this schema only sees what's actually present in this one request.
// `status` (post-spec addition — see CLAUDE.md's status-workflow-removal entry): optional,
// any PackageStatus value settable from any current status, no workflow restriction. Omitted
// -> status untouched. The one guard that survives is data-integrity, not workflow: targeting
// "published" still runs the completeness check (service-layer, since it needs DB reads).
export const updatePackageSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    subtitle: optionalString(z.string().max(300)),
    roiMin: optionalString(percentDecimalString),
    roiMax: optionalString(percentDecimalString),
    // Package terms for the returns engine (admin-only). Apply to NEW investments only. roiTiers, when sent,
    // replaces the whole set (an empty list clears it) and is only for a package whose tenure the investor chooses.
    defaultInvestorSharePct: optionalString(sharePctString),
    roiTiers: z.array(roiTierSchema).max(10).optional(),
    minInvestment: moneyDecimalString.optional(),
    tenureYears: z.number().int().positive().optional(),
    isDynamic: z.boolean().optional(),
    active: z.boolean().optional(),
    status: packageStatusEnum.optional(),
    disclaimerText: optionalString(disclaimerHtmlSchema),
    // Omitted -> the stored account is untouched; present -> it replaces it whole.
    bankDetails: packageBankDetailsSchema.optional(),
  })
  .refine((d) => !d.roiMin || !d.roiMax || parseFloat(d.roiMin) <= parseFloat(d.roiMax), {
    message: "roiMin must be <= roiMax",
    path: ["roiMax"],
  });
export type UpdatePackageInput = z.infer<typeof updatePackageSchema>;

// B5 — weights must sum to 1.0 (±0.001 tolerance) and no categoryId may repeat (package_
// allocations has a composite PK of packageId+categoryId — a duplicate would otherwise hit a
// raw DB unique-violation instead of a clean 422).
const allocationEntrySchema = z.object({
  categoryId: z.string().uuid(),
  weight: weightDecimalString,
});

export const setAllocationsSchema = z
  .object({
    allocations: z.array(allocationEntrySchema).min(1),
  })
  .refine(
    (d) => {
      const sum = d.allocations.reduce((acc, a) => acc + parseFloat(a.weight), 0);
      return Math.abs(sum - 1) <= 0.001;
    },
    { message: "Allocation weights must sum to 1.0 (±0.001 tolerance)", path: ["allocations"] },
  )
  .refine(
    (d) => {
      const ids = d.allocations.map((a) => a.categoryId);
      return new Set(ids).size === ids.length;
    },
    { message: "Duplicate categoryId in allocations", path: ["allocations"] },
  );
export type SetAllocationsInput = z.infer<typeof setAllocationsSchema>;

// B6 — every item's `id` is optional: present + belongs to this package -> update in place;
// present but unknown anywhere in the DB -> create using that (client-generated) id, so a
// client can create a new gallery and a new media row pointing at it in the SAME request
// (galleryId references the gallery's own client-generated id); present + belongs to a
// DIFFERENT package -> rejected (ownership check). Each top-level array is itself optional —
// an OMITTED key leaves that collection untouched, an explicit `[]` clears it. Only keys
// actually present in the request are diffed/replaced; this is what makes "just add one new
// section" possible without having to resend every gallery/media/etc row every time.
const galleryItemSchema = z.object({
  id: z.string().uuid().optional(),
  categoryId: optionalString(z.string().uuid()),
  title: optionalString(z.string().max(200)),
  displayOrder: z.number().int().optional(),
});

const mediaItemSchema = z.object({
  id: z.string().uuid().optional(),
  galleryId: optionalString(z.string().uuid()),
  type: mediaTypeEnum,
  url: z.string().min(1),
  fileName: optionalString(z.string().max(255)),
  caption: optionalString(z.string().max(500)),
  displayOrder: z.number().int().optional(),
});

const keyInfoItemSchema = z.object({
  id: z.string().uuid().optional(),
  label: z.string().min(1).max(200),
  value: z.string().min(1).max(500),
  displayOrder: z.number().int().optional(),
});

const resourceItemSchema = z.object({
  id: z.string().uuid().optional(),
  label: z.string().min(1).max(200),
  url: z.string().min(1),
});

const documentItemSchema = z.object({
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(200),
  fileUrl: z.string().min(1),
  fileName: optionalString(z.string().max(255)),
  displayOrder: z.number().int().optional(),
});

// Callout/metrics content blocks (post-spec addition — see CLAUDE.md's "package content
// blocks" entry). richtext/table keep the exact same free-string `content` shape they always
// had; callout/metrics are structured, so for those two blockTypes `content` in the request
// must be an OBJECT matching the shapes below, not a string. Modeled as a zod
// discriminatedUnion keyed on `blockType` — a richtext-shaped (string) payload sent for a
// metrics/callout section, or a metrics/callout object sent for a richtext/table section,
// fails validation with a clear "invalid type" error before it ever reaches the service.
//
// variant set is deliberately just 3 — info/warning/success — the same 3-way split most alert
// components use (info: neutral note, warning: caution/risk disclosure, success: positive
// highlight); a 4th ("danger"/"error") wasn't added since nothing in a package data room is a
// form-validation-style hard error, and a smaller set keeps the block genuinely simple. Body is
// PLAIN TEXT, not HTML — there's no sanitizer anywhere in this codebase (grepped before
// deciding this), and a callout's body is explicitly called out as potentially carrying user
// text, so the safe choice is to never let it be interpreted as markup at all: investor-web/
// admin-web must render it as text (escaped), never via dangerouslySetInnerHTML — unlike
// richtext's `content`, which the frontends already treat as trusted admin-authored HTML.
export const calloutVariantEnum = z.enum(["info", "warning", "success"]);

const calloutPayloadSchema = z.object({
  variant: calloutVariantEnum,
  title: optionalString(z.string().max(200)),
  body: z.string().min(1).max(2000),
});
export type CalloutPayload = z.infer<typeof calloutPayloadSchema>;

// Deliberately small — a metrics block is a short highlight strip (e.g. "70/30 profit split",
// "USD 50k minimum"), not a data table (table is its own blockType, unaffected by this change).
// 12 is a generous ceiling for that use case; anything larger belongs in its own richtext/table
// section instead of one oversized metrics block.
const MAX_METRICS_PER_BLOCK = 12;

const metricItemSchema = z.object({
  label: z.string().min(1).max(100),
  value: z.string().min(1).max(100),
  caption: optionalString(z.string().max(200)),
});

const metricsPayloadSchema = z.object({
  metrics: z.array(metricItemSchema).min(1).max(MAX_METRICS_PER_BLOCK),
});
export type MetricsPayload = z.infer<typeof metricsPayloadSchema>;

// A question and its answer (the data room's FAQ). The answer is HTML from the same editor, sanitised on write, with no images, video or
// embedded frames. The count and every length are capped.
export const faqAnswerHtmlSchema = z
  .string()
  .max(PACKAGE_FAQ_ANSWER_HTML_MAX, "The answer is too large")
  .refine((html) => !containsEmbeddedMedia(html), { message: "Images, video and embedded content are not allowed in an answer" })
  .refine((html) => !isRichTextEffectivelyEmpty(html), { message: "The answer cannot be empty" })
  .refine((html) => richTextVisibleLength(html) <= PACKAGE_FAQ_ANSWER_TEXT_MAX, { message: `An answer must be ${PACKAGE_FAQ_ANSWER_TEXT_MAX} characters or fewer` });

const faqItemSchema = z.object({
  id: z.string().uuid().optional(),
  question: z.string().trim().min(1).max(PACKAGE_FAQ_QUESTION_MAX),
  answerHtml: faqAnswerHtmlSchema,
  displayOrder: z.number().int().min(0).max(100000).optional(),
});

const sectionBaseFields = {
  id: z.string().uuid().optional(),
  heading: optionalString(z.string().max(200)),
  displayOrder: z.number().int().optional(),
};

const richtextSectionItemSchema = z.object({
  ...sectionBaseFields,
  blockType: z.literal("richtext"),
  content: optionalString(z.string()),
});

// table is explicitly out of scope for this change — left with the exact same free-string
// `content` shape it already had, not migrated to any structured payload.
const tableSectionItemSchema = z.object({
  ...sectionBaseFields,
  blockType: z.literal("table"),
  content: optionalString(z.string()),
});

const calloutSectionItemSchema = z.object({
  ...sectionBaseFields,
  blockType: z.literal("callout"),
  content: calloutPayloadSchema,
});

const metricsSectionItemSchema = z.object({
  ...sectionBaseFields,
  blockType: z.literal("metrics"),
  content: metricsPayloadSchema,
});

const sectionItemSchema = z.discriminatedUnion("blockType", [
  richtextSectionItemSchema,
  tableSectionItemSchema,
  calloutSectionItemSchema,
  metricsSectionItemSchema,
]);

// coverImageUrl (post-spec addition): a scalar field, not a collection, so the array
// omitted-vs-cleared trick above doesn't apply — instead this uses omitted-key (undefined) =
// untouched, explicit `null` (or `""`, normalized to `null`) = clear the cover image, a real
// object key string = set it. Same "presence of the key matters" principle, just with `null`
// standing in for a collection's `[]`.
export const upsertContentSchema = z.object({
  galleries: z.array(galleryItemSchema).optional(),
  media: z.array(mediaItemSchema).optional(),
  keyInfo: z.array(keyInfoItemSchema).optional(),
  resources: z.array(resourceItemSchema).optional(),
  documents: z.array(documentItemSchema).optional(),
  sections: z.array(sectionItemSchema).optional(),
  // Full replace like the others: omitted leaves the FAQs alone, [] clears them. At most PACKAGE_FAQ_MAX_COUNT.
  faqs: z.array(faqItemSchema).max(PACKAGE_FAQ_MAX_COUNT).optional(),
  coverImageUrl: z.preprocess(
    (v) => (v === "" ? null : v),
    z.string().min(1).nullable().optional(),
  ),
});
export type UpsertContentInput = z.infer<typeof upsertContentSchema>;

// B7 — cover_image (post-spec addition) reuses gallery_image's mime/size rules exactly, see
// config/constants.ts.
const presignKindEnum = z.enum(["gallery_image", "gallery_video", "document", "cover_image", "update_image"]);

export const packagePresignSchema = z.object({
  kind: presignKindEnum,
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive(),
});
export type PackagePresignInput = z.infer<typeof packagePresignSchema>;

// B8
export const publishPackageSchema = z.object({
  notes: optionalString(z.string().max(1000)),
});
export type PublishPackageInput = z.infer<typeof publishPackageSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

export const packageEntity = z.object({
  id: z.string().uuid(),
  name: z.string(),
  subtitle: z.string().nullable(),
  status: packageStatusEnum,
  roiMin: z.string().nullable(),
  roiMax: z.string().nullable(),
  minInvestment: z.string(),
  tenureYears: z.number().int().nullable(),
  isDynamic: z.boolean(),
  active: z.boolean(),
  payoutOptions: z
    .array(payoutFrequencyEnum)
    .meta({ description: "COMPUTED, not stored — the distinct set of payoutCadence values across this package's allocated categories. Not settable via B3/B4; changes automatically as allocations (B5) or a category's own payoutCadence change." }),
  coverImageUrl: z.string().nullable().meta({ description: "Raw S3 object key — not directly viewable, see coverImageViewUrl" }),
  coverImageViewUrl: z.string().nullable().meta({ description: "Pre-signed S3 GET url, short-lived — generated fresh on every response, not stored. Null if no cover image is set." }),
  disclaimerText: z.string().nullable().meta({ description: "Per-package investment disclaimer, authored by an admin with the same rich-text editor as content sections (HTML: formatting/headings/lists/links; images and video are rejected). Must be sanitized with the same DOMPurify profile used for content sections before rendering — never a separate, weaker allowlist. The investor accepts it with a checkbox on every investment; the accepted HTML is copied onto that investment verbatim (investments.disclaimerAcceptedText) so editing this field never changes what a past investor already accepted." }),
});

const bankAccountFields = {
  bankName: z.string(),
  accountName: z.string(),
  accountNumber: z.string().nullable(),
  iban: z.string().nullable(),
  swiftBic: z.string().nullable(),
  bankAddress: z.string(),
  city: z.string().nullable(),
  stateProvince: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: z.string().meta({ description: "ISO 3166-1 alpha-2 code, e.g. GB." }),
  currency: z.string(),
  achRoutingNumber: z.string().nullable(),
  fedwireRoutingNumber: z.string().nullable(),
};

export const packageBankDetailsEntity = z.object({
  ...bankAccountFields,
  countryName: z.string().meta({ description: "Readable English name derived from country." }),
});

// The package as the admin builder sees it: the shared entity plus the receiving bank account.
// Deliberately NOT part of packageEntity — that shape also reaches investors (the published-package
// responses), who must only ever see an account through their own investment's funding instructions.
const adminPackageEntity = packageEntity.extend({
  defaultInvestorSharePct: z.string().meta({
    description:
      "The investor's default share of a profit (percent), the starting point of every profit period entered for this package; a period with a different share needs a written reason. Applies to new periods only. Admin-only: never on an investor-facing response.",
  }),
  roiTiers: z
    .array(z.object({ tenureYears: z.number().int(), roiMin: z.string(), roiMax: z.string() }))
    .meta({
      description:
        `A package whose tenure the investor chooses (isDynamic) has one annual ROI range per tenure here, 1 to 5 years; it cannot be published or committed to without a range for every tenure. Each is the investor's return AFTER ${BRAND.company}'s share. roiMin/roiMax then hold the overall envelope, derived from these. Empty for a fixed-tenure package, whose single range is roiMin/roiMax. Terms apply to NEW investments only (each investment freezes its range at signing). Admin-only.`,
    }),
  bankDetails: packageBankDetailsEntity.nullable().meta({
    description:
      "The account investors are told to send their money to for this package. Null until one has been saved; a package can't be published without it (missing item \"bank_details\"). Admin-only — never returned on any investor-facing response. Editing it never changes what an investor who has already been shown payment instructions sees: each investment keeps the account it was first shown.",
  }),
});

const categoryNameSchema = z.object({ name: z.string() });

export const packageAllocationEntity = z.object({
  packageId: z.string().uuid(),
  categoryId: z.string().uuid(),
  weight: z.string(),
  category: categoryNameSchema,
});

// A package detail's allocation (B2, C2, a preview): its category with the category's profile, edited on /admin/categories/{id}.
const packageDetailAllocationEntity = packageAllocationEntity.extend({
  category: z.object({
    id: z.string().uuid(),
    name: z.string(),
    descriptionHtml: z.string().nullable().meta({ description: "The category's description: sanitised HTML with no media, null when there is none. Sanitise again before rendering." }),
    coverImageViewUrl: z.string().nullable().meta({ description: "The category's cover image: a short-lived signed link, made fresh on every response; null when there is none." }),
  }),
});

export const packageMediaEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  galleryId: z.string().uuid().nullable(),
  isContentMedia: z.boolean().meta({ description: "true for rich-text inline content media (always galleryId: null); false for gallery-attached media. Explicit discriminator." }),
  type: mediaTypeEnum,
  url: z.string().meta({ description: "Raw S3 object key — not directly viewable, see viewUrl" }),
  fileName: z.string().nullable().meta({ description: "Original uploaded file name (e.g. 'gold-trading-1.jpg'), captured at upload time. Null for media rows created before this field existed." }),
  caption: z.string().nullable(),
  displayOrder: z.number().int().nullable(),
  viewUrl: z.string().meta({ description: "Pre-signed S3 GET url, short-lived — generated fresh on every response, not stored" }),
});

export const packageGalleryEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  categoryId: z.string().uuid().nullable(),
  title: z.string().nullable(),
  displayOrder: z.number().int().nullable(),
  media: z.array(packageMediaEntity),
});

export const packageKeyInfoEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  label: z.string(),
  value: z.string(),
  displayOrder: z.number().int().nullable(),
});

export const packageResourceEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  label: z.string(),
  url: z.string(),
});

export const packageDocumentEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  title: z.string(),
  fileUrl: z.string().meta({ description: "Raw S3 object key — not directly viewable, see viewUrl" }),
  fileName: z.string().nullable().meta({ description: "Original uploaded file name (e.g. 'Investment Brochure.pdf'), captured at upload time. Null for document rows created before this field existed." }),
  displayOrder: z.number().int().nullable(),
  viewUrl: z.string().meta({ description: "Pre-signed S3 GET url, short-lived — generated fresh on every response, not stored" }),
});

export const packageSectionEntity = z.object({
  id: z.string().uuid(),
  packageId: z.string().uuid(),
  heading: z.string().nullable(),
  blockType: blockTypeEnum,
  content: z.string().nullable().meta({ description: "Richtext/table HTML/text content. Always null for callout/metrics blocks — see blockData." }),
  blockData: z
    .union([calloutPayloadSchema, metricsPayloadSchema])
    .nullable()
    .meta({ description: "Structured payload for callout ({variant, title?, body}) or metrics ({metrics: [{label, value, caption?}]}) blocks. Always null for richtext/table." }),
  displayOrder: z.number().int().nullable(),
});

// B1 — isDynamic included so the list can tell a genuinely dynamic package (no fixed tenure,
// investor chooses at investment time) apart from stale/legacy data without needing the B2
// detail fetch — see CLAUDE.md's "dynamic tenure" gotcha.
const packageListItemSchema = packageEntity.pick({
  id: true,
  name: true,
  status: true,
  minInvestment: true,
  roiMin: true,
  roiMax: true,
  tenureYears: true,
  isDynamic: true,
  active: true,
  payoutOptions: true,
  coverImageUrl: true,
  coverImageViewUrl: true,
});

export const listPackagesResponseSchema = z.object({
  items: z.array(packageListItemSchema),
  total: z.number().int(),
});

// GET /admin/packages/options — what a package picker needs (a finance admin drafting a profit period), for the payments roles. Nothing
// else on purpose: no content, no bank details, no default investor share.
export const packageOptionsResponseSchema = z
  .object({ packages: z.array(packageEntity.pick({ id: true, name: true, status: true, isDynamic: true })) })
  .meta({ id: "PackageOptions" });

// B2 — content arrays (galleries/keyInfo/resources/documents/sections) are always empty in
// this pass since B6 (content write endpoint) isn't built yet; the read shape is ready ahead
// of it regardless.
// `contentMedia` — Bug 2 fix (see CLAUDE.md): rich-text inline images/videos, tracked as
// `packageMedia` rows with `galleryId: null` rather than as `packageDocument` rows. Reuses
// packageMediaEntity (same shape as gallery media, just never nested under a gallery). Not
// needed to RENDER inline content (that resolves straight from `sections[].content`'s
// `data-object-key` attributes on every read) — this exists for admin-web's editor to read
// back a viewUrl right after uploading one.
export const packageFaqEntity = z.object({
  id: z.string().uuid(),
  question: z.string(),
  answerHtml: z.string().meta({ description: "HTML, sanitised when it was saved; carries no images, video or embedded frames. Sanitise again with the same DOMPurify profile before rendering." }),
  displayOrder: z.number().int(),
});

const updateStats = {
  updateCount: z.number().int().meta({ description: "How many updates have been published for this package." }),
  latestUpdateAt: z.string().nullable().meta({ description: "When the newest published update was published; null when there is none." }),
};

export const packageDetailResponseSchema = z.object({
  package: packageEntity.extend(updateStats),
  allocations: z.array(packageDetailAllocationEntity),
  galleries: z.array(packageGalleryEntity),
  keyInfo: z.array(packageKeyInfoEntity),
  resources: z.array(packageResourceEntity),
  documents: z.array(packageDocumentEntity),
  contentMedia: z.array(packageMediaEntity),
  sections: z.array(packageSectionEntity),
  faqs: z.array(packageFaqEntity).meta({ description: "In display order." }),
});

// The admin detail (B2, and B6's echo of it): the same shape the investor sees plus the bank account.
export const adminPackageDetailResponseSchema = packageDetailResponseSchema.extend({
  package: adminPackageEntity.extend(updateStats),
});

// B3, B4
export const packageResponseSchema = z.object({
  package: adminPackageEntity,
});

// B5
export const allocationsResponseSchema = z.object({
  allocations: z.array(packageAllocationEntity),
});

// B6
export const contentResponseSchema = adminPackageDetailResponseSchema;

// B7
export const packagePresignResponseSchema = z.object({
  uploadUrl: z.string().meta({ description: "Pre-signed S3 PUT url — upload the file directly to this, not to the API" }),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});

// B8, B9
export const packageStatusResponseSchema = z.object({
  status: packageStatusEnum,
});

// C1 — lighter than B1's list item: no status/active, investor-facing only ever sees
// published packages so a status field would be redundant. Carries coverImageViewUrl (needed
// for the card thumbnail) but deliberately not the raw coverImageUrl — same "no admin/
// internal fields" spirit as the rest of this shape, even though C2's full detail shape does
// expose raw object keys alongside their viewUrls (a data-room investor already has the full
// content anyway; the list card doesn't need the raw S3 key).
const packageListItemPublicSchema = packageEntity.pick({
  id: true,
  name: true,
  subtitle: true,
  roiMin: true,
  roiMax: true,
  minInvestment: true,
  tenureYears: true,
  isDynamic: true,
  payoutOptions: true,
  coverImageViewUrl: true,
});

export const listPublishedPackagesResponseSchema = z.object({
  packages: z.array(packageListItemPublicSchema),
});

// C2 — same shape as B2/B6.
export const publishedPackageResponseSchema = packageDetailResponseSchema;
