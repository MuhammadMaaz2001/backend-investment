import { z } from "zod";
import { EsignFieldFillMode, EsignFieldType, EsignRoleKey, EsignTemplateStatus } from "../generated/prisma/client";
import { esignFieldPositionSchema } from "./fieldPosition";
import { FIELD_FORMATS, FORMATS_FOR_TYPE, PALETTE_FIELD_TYPES, SIGNING_DATE_BINDING, SUPPORTED_ROLE_KEYS, fitsPage } from "./palette";
import { FIELD_PRESET_GROUPS, FIELD_PRESET_KEYS } from "./fieldPresets";
import { PREVIEW_SAMPLE_KINDS } from "./previewKinds";
import { optionalString } from "../lib/zod";
import { INVESTOR_SIGNER_KEY, SIGNER_KEY_PATTERN } from "../lib/esignSigners";
import { actorEntity } from "../lib/actors";
import {
  ESIGN_COUNTERSIGNATURE_ALLOWED_MIME_TYPES,
  ESIGN_COUNTERSIGNATURE_MAX_SIZE_BYTES,
  ESIGN_TEMPLATE_MAX_SIZE_BYTES,
} from "../config/constants";

const fieldTypeEnum = z.enum(Object.values(EsignFieldType) as [EsignFieldType, ...EsignFieldType[]]);
const fillModeEnum = z.enum(Object.values(EsignFieldFillMode) as [EsignFieldFillMode, ...EsignFieldFillMode[]]);
const roleKeyEnum = z.enum(Object.values(EsignRoleKey) as [EsignRoleKey, ...EsignRoleKey[]]);
const templateStatusEnum = z.enum(Object.values(EsignTemplateStatus) as [EsignTemplateStatus, ...EsignTemplateStatus[]]);

const paletteTypeEnum = z.enum(PALETTE_FIELD_TYPES);
const supportedRoleKeyEnum = z.enum(SUPPORTED_ROLE_KEYS);
const TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;

/** A field's position on its page, which must lie inside the page. */
const placedPositionSchema = esignFieldPositionSchema.refine(fitsPage, { message: "The box must lie inside the page", path: ["widthFrac"] });

export const templateIdParamSchema = z.object({ id: z.string().uuid() });
export const fieldIdParamSchema = z.object({ id: z.string().uuid(), fieldId: z.string().uuid() });
export const roleIdParamSchema = z.object({ id: z.string().uuid(), roleId: z.string().uuid() });
export const investmentIdParamSchema = z.object({ investmentId: z.string().uuid() });

// --- Template upload (presign + register — same two-step pattern as every other upload in
// this codebase: documents/schema.ts, packages/schema.ts) ---

export const templatePresignSchema = z.object({
  fileName: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive().max(ESIGN_TEMPLATE_MAX_SIZE_BYTES),
});
export type TemplatePresignInput = z.infer<typeof templatePresignSchema>;

export const registerTemplateSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(TEMPLATE_NAME_REGEX, "Lowercase letters, digits, underscore only — this is a stable machine key, not a display title")
    .meta({ description: 'Stable key grouping versions of "the same" template, e.g. "master_investment_agreement". A new upload with an existing name becomes the next version (name+version auto-increments); status starts as draft.' }),
  displayName: optionalString(z.string().min(1).max(200)).meta({
    description: "The agreement's title, shown to investors (their documents list, the signing certificate). Required to publish. A later version takes the name's current title when this is left out.",
  }),
  objectKey: z.string().min(1),
});
export type RegisterTemplateInput = z.infer<typeof registerTemplateSchema>;

/** A new draft copied from an existing version: its roles and fields, on the same PDF or a newly uploaded one (presign first). */
export const copyTemplateVersionSchema = z.object({
  objectKey: optionalString(z.string().min(1)).meta({ description: "A newly uploaded PDF (POST /admin/esign/templates/presign first). Left out: the new version uses the same PDF." }),
  displayName: optionalString(z.string().min(1).max(200)).meta({ description: "The new version's title, shown to investors. Left out: the source version's title." }),
});
export type CopyTemplateVersionInput = z.infer<typeof copyTemplateVersionSchema>;

/** A draft's own details. */
export const updateTemplateSchema = z.object({
  displayName: z.string().trim().min(1).max(200).meta({ description: "The agreement's title, shown to investors." }),
});
export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>;

export const templatePreviewSchema = z.object({
  sample: z.enum(PREVIEW_SAMPLE_KINDS).default("typical").meta({
    description: "typical: everyday values. long: the longest realistic values (a long name with a middle name, a 12-digit amount, the longest package name we have, a long address), to show where text would be cut short.",
  }),
  presentRoles: z
    .union([z.literal("all"), z.array(z.string().max(40)).max(20)])
    .optional()
    .meta({ description: "Which optional signers are shown as signing (their keys), or \"all\". Required signers always are. Left out: none of the optional ones (or the witness, with witness: true)." }),
  witness: z.boolean().default(false).meta({ description: "Fill the witness's boxes too. Kept for older callers: the same as presentRoles [\"witness\"]." }),
});
export type TemplatePreviewInput = z.infer<typeof templatePreviewSchema>;

/** Which agreement a package's investors sign. */
export const packageAgreementTemplateSchema = z.object({
  templateName: z
    .string()
    .max(100)
    .regex(TEMPLATE_NAME_REGEX, "Lowercase letters, digits, underscore only")
    .nullable()
    .meta({ description: "A template name with a published version. null: the default agreement." }),
});
export type PackageAgreementTemplateInput = z.infer<typeof packageAgreementTemplateSchema>;

// --- Roles ---

const signerLabel = z.string().trim().min(1).max(60);
const signerPrompt = z.string().trim().min(1).max(200);

export const createTemplateRoleSchema = z
  .object({
    roleKey: supportedRoleKeyEnum.optional().meta({
      description: "investor: sets the investor's details (every version has the investor, made with it). witness: adds a witness, the same as key \"witness\". Give roleKey or key.",
    }),
    key: optionalString(z.string().regex(SIGNER_KEY_PATTERN, "Lowercase letters, digits and underscores, starting with a letter").refine((k) => k !== INVESTOR_SIGNER_KEY, "The investor is already on every agreement")).meta({
      description: "A signer besides the investor, named by the admin: a stable key such as guarantor, spouse or joint_holder (unique in the version). They sign on the investor's device, in the same session.",
    }),
    label: optionalString(signerLabel).meta({ description: "The signer's name as people read it, e.g. Guarantor (unique in the version). Required with a key other than witness." }),
    signingOrder: z.number().int().min(1).optional(),
    required: z.boolean().optional().meta({ description: "Whether this signer must sign. Left out: optional (the investor is asked about them). The investor always signs." }),
    prompt: optionalString(signerPrompt).meta({ description: "The question the investor is asked about an optional signer. Left out: \"Do you have a {label}?\"." }),
  })
  .superRefine((data, ctx) => {
    if ((data.roleKey === undefined) === (data.key === undefined)) ctx.addIssue({ code: "custom", message: "Give roleKey (investor or witness) or key", path: ["key"] });
    if (data.key !== undefined && data.key !== "witness" && data.label === undefined) ctx.addIssue({ code: "custom", message: "A signer needs a label, such as Guarantor", path: ["label"] });
  });
export type CreateTemplateRoleInput = z.infer<typeof createTemplateRoleSchema>;

export const updateTemplateRoleSchema = z.object({
  label: optionalString(signerLabel),
  signingOrder: z.number().int().min(1).optional(),
  required: z.boolean().optional(),
  prompt: signerPrompt.nullable().optional().meta({ description: "The question asked about this optional signer; null: back to \"Do you have a {label}?\"." }),
});
export type UpdateTemplateRoleInput = z.infer<typeof updateTemplateRoleSchema>;

// --- Fields — "how a developer configures fields today" (see CLAUDE.md): these two endpoints
// (create/update) are exactly what a Slice 7 drag-and-drop builder will also call — a field
// placed by dragging on a canvas is, mechanically, the same {page, position, type, fillMode,
// ...} row created here, just filled in by a UI instead of a script/API call. See
// scripts/dev-esign-template.ts for a concrete worked example against the real draft PDF.
// ---

const dataBindingRefinement = <T extends { fillMode: EsignFieldFillMode; dataBinding?: string; type: EsignFieldType; format?: string }>(
  data: T,
  ctx: z.RefinementCtx,
) => {
  if (data.format !== undefined) {
    const allowed = FORMATS_FOR_TYPE[data.type] ?? [];
    if (data.fillMode !== "signer_entered" || !allowed.includes(data.format as never)) {
      ctx.addIssue({ code: "custom", message: `A format is for a box the signer types into: ${data.type} takes ${allowed.length ? allowed.join(" or ") : "none"}, with fillMode signer_entered`, path: ["format"] });
    }
  }
  const isSignatureType = data.type === "signature" || data.type === "initials";
  if (isSignatureType && data.fillMode !== "signature") {
    ctx.addIssue({ code: "custom", message: "type signature/initials requires fillMode=signature", path: ["fillMode"] });
  }
  if (!isSignatureType && data.fillMode === "signature") {
    ctx.addIssue({ code: "custom", message: "fillMode=signature is only valid for type signature/initials", path: ["fillMode"] });
  }
  if (data.fillMode === "auto" && !data.dataBinding) {
    ctx.addIssue({ code: "custom", message: "dataBinding is required when fillMode=auto", path: ["dataBinding"] });
  }
  if (data.fillMode !== "auto" && data.dataBinding) {
    ctx.addIssue({ code: "custom", message: "dataBinding is only valid when fillMode=auto", path: ["dataBinding"] });
  }
  if (data.type === "checkbox" && data.fillMode !== "signer_entered") {
    ctx.addIssue({ code: "custom", message: "A checkbox is ticked by the signer: fillMode must be signer_entered", path: ["fillMode"] });
  }
  if (data.type === "date_signed" && data.fillMode === "auto" && data.dataBinding && data.dataBinding !== SIGNING_DATE_BINDING) {
    ctx.addIssue({ code: "custom", message: `A date filled in automatically shows the signing date: dataBinding must be ${SIGNING_DATE_BINDING}`, path: ["dataBinding"] });
  }
  // dataBinding's *membership* in the known registry (esign/merge.ts's ESIGN_DATA_BINDINGS) is
  // checked in the service layer, not here — zod validates shape, the service validates
  // against the live registry so the two can never drift.
};

const presetKeyEnum = z.enum(FIELD_PRESET_KEYS);
const fieldFormatEnum = z.enum(FIELD_FORMATS);

export const createFieldSchema = z
  .object({
    preset: presetKeyEnum.optional().meta({
      description: "A quick field (GET /admin/esign/field-presets): sets type, fillMode, dataBinding and format, so send none of them. Without a preset, give type and fillMode.",
    }),
    templateRoleId: optionalString(z.string().uuid()).meta({
      description: "Who fills the box. A quick field filled from the investor's data defaults to the investor; one typed by another signer needs that signer (not the investor).",
    }),
    type: paletteTypeEnum.optional().meta({ description: "The builder's palette: Text (textbox, full_name, email), Date (date_signed), Signature, Initials, Checkbox." }),
    label: optionalString(z.string().min(1).max(200)),
    fillMode: fillModeEnum.optional(),
    dataBinding: optionalString(z.string().min(1).max(100)),
    format: fieldFormatEnum.optional().meta({
      description: "For a box the signer types into: text, email (an email box), phone or address (a text box), checked at signing. Left out: the type's own (text; email for an email box).",
    }),
    page: z.number().int().min(1),
    position: placedPositionSchema,
    required: z.boolean().optional().meta({ description: "Left out: true, or the quick field's own default." }),
    options: z.unknown().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.preset !== undefined) {
      for (const key of ["type", "fillMode", "dataBinding", "format"] as const) {
        if (data[key] !== undefined) ctx.addIssue({ code: "custom", message: `A quick field sets ${key} itself: leave it out`, path: [key] });
      }
      return;
    }
    if (data.type === undefined) ctx.addIssue({ code: "custom", message: "Give a quick field (preset) or a type", path: ["type"] });
    if (data.fillMode === undefined) ctx.addIssue({ code: "custom", message: "fillMode is required with a type", path: ["fillMode"] });
    if (data.type !== undefined && data.fillMode !== undefined) dataBindingRefinement({ ...data, type: data.type, fillMode: data.fillMode }, ctx);
  });
export type CreateFieldInput = z.infer<typeof createFieldSchema>;

export const fieldPresetEntity = z
  .object({
    key: presetKeyEnum,
    label: z.string(),
    group: z.enum(FIELD_PRESET_GROUPS).meta({ description: "investor: from the investor's data; investment: from the investment; dates; other_signer: typed by another signer at signing (the witness today)." }),
    type: paletteTypeEnum,
    fillMode: fillModeEnum,
    dataBinding: z.string().nullable().meta({ description: "The detail it prints, for a box filled from data (GET /admin/esign/data-bindings)." }),
    format: fieldFormatEnum.nullable().meta({ description: "What a typed box must hold, checked at signing." }),
    defaultSize: z.object({ widthFrac: z.number(), heightFrac: z.number() }).meta({ description: "The box's size when first placed, as fractions of the page." }),
    required: z.boolean().meta({ description: "Whether the box starts out required." }),
    signer: z.enum(["investor", "other_signer"]),
  })
  .meta({ id: "EsignFieldPreset" });
export const fieldPresetsResponseSchema = z.object({ presets: z.array(fieldPresetEntity) });

export const updateFieldSchema = z.object({
  templateRoleId: optionalString(z.string().uuid()),
  label: optionalString(z.string().min(1).max(200)),
  page: z.number().int().min(1).optional(),
  position: placedPositionSchema.optional(),
  required: z.boolean().optional(),
  options: z.unknown().optional(),
  // type/fillMode/dataBinding are NOT editable via PATCH — changing what a field fundamentally
  // IS (a signature slot vs. a data-bound text slot) is a bigger change than "move/resize/
  // relabel"; delete and recreate instead. Keeps the invariant check above simple (it only
  // ever needs to run against a fully-formed create payload).
});
export type UpdateFieldInput = z.infer<typeof updateFieldSchema>;

// --- Countersignature (admin, optional — Slice 3 decision #38/item 5) ---

export const countersignaturePresignSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.enum(ESIGN_COUNTERSIGNATURE_ALLOWED_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(ESIGN_COUNTERSIGNATURE_MAX_SIZE_BYTES),
});
export type CountersignaturePresignInput = z.infer<typeof countersignaturePresignSchema>;

export const registerCountersignatureSchema = z.object({
  objectKey: z.string().min(1),
});
export type RegisterCountersignatureInput = z.infer<typeof registerCountersignatureSchema>;

// --- Response shapes ---

export const templateEntity = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    displayName: z.string().nullable(),
    baseFileUrl: z.string().meta({ description: "S3 object key, not a public URL" }),
    version: z.number().int(),
    status: templateStatusEnum,
    uploadedBy: actorEntity.nullable(),
    createdAt: z.string(),
    pageSizes: z
      .array(z.object({ width: z.number(), height: z.number() }))
      .nullable()
      .meta({ description: "Each page's size in PDF points, read from the file. null until first read (a version registered before the builder); the detail always fills it." }),
    fileSha256: z.string().nullable().meta({ description: "SHA-256 of the PDF. null until first read, like pageSizes." }),
    copiedFromId: z.string().uuid().nullable().meta({ description: "The version this one was copied from, if any." }),
    firstPublishedAt: z.string().nullable(),
    firstPublishedBy: actorEntity.nullable(),
  })
  .meta({ id: "EsignTemplate" });

export const templateIssueEntity = z
  .object({
    code: z.string().meta({ description: "Stable code, e.g. NO_INVESTOR_SIGNATURE, FIELD_OUTSIDE_PAGE, TITLE_MISSING; warnings: FIELDS_OVERLAP, KEY_DETAIL_MISSING, PAGE_SIZE_CHANGED, PAGE_COUNT_CHANGED." }),
    message: z.string().meta({ description: "What is wrong, in words for the admin." }),
    fieldId: z.string().uuid().nullable().meta({ description: "The field it is about, when it is about one." }),
  })
  .meta({ id: "EsignTemplateIssue" });

const templateListEntity = templateEntity.extend({
  counts: z.object({ fields: z.number().int(), envelopes: z.number().int(), signed: z.number().int() }),
});

const templateFamilyEntity = z
  .object({
    name: z.string(),
    title: z.string().nullable().meta({ description: "The newest version's title." }),
    liveVersionId: z.string().uuid().nullable(),
    draftVersionId: z.string().uuid().nullable(),
    pendingPublish: z.object({ approvalRequestId: z.string().uuid(), templateId: z.string().uuid(), version: z.number().int() }).nullable(),
    isDefault: z.boolean().meta({ description: "The default agreement: every package without its own uses it." }),
    packages: z.array(z.object({ id: z.string().uuid(), name: z.string() })).meta({ description: "The packages whose investors sign this agreement." }),
  })
  .meta({ id: "EsignTemplateFamily" });

export const templateRoleEntity = z
  .object({
    id: z.string().uuid(),
    templateId: z.string().uuid(),
    roleKey: roleKeyEnum.meta({ description: "investor; additional (a signer the admin named); witness (a witness added before named signers, always optional)." }),
    key: z.string().nullable().meta({ description: "An additional signer's own key; null for the investor and an older witness (see signerKey)." }),
    signerKey: z.string().meta({ description: "The signer's key on envelopes and in the signing API: key, else investor or witness." }),
    label: z.string().nullable(),
    signingOrder: z.number().int().nullable(),
    required: z.boolean(),
    mustSign: z.boolean().meta({ description: "Whether this signer must sign: the investor always; an older witness never; otherwise required." }),
    prompt: z.string().nullable(),
    question: z.string().meta({ description: "The question the investor is asked about this signer (prompt, else \"Do you have a {label}?\")." }),
  })
  .meta({ id: "EsignTemplateRole" });

export const adminFieldEntity = z
  .object({
    id: z.string().uuid(),
    templateId: z.string().uuid(),
    templateRoleId: z.string().uuid().nullable(),
    type: fieldTypeEnum,
    label: z.string().nullable(),
    fillMode: fillModeEnum,
    dataBinding: z.string().nullable(),
    page: z.number().int(),
    position: esignFieldPositionSchema,
    required: z.boolean(),
    options: z.unknown().nullable(),
  })
  .meta({ id: "EsignFieldAdmin" });

export const templateResponseSchema = z.object({ template: templateEntity });
export const listTemplatesResponseSchema = z.object({
  templates: z.array(templateListEntity),
  families: z.array(templateFamilyEntity).meta({ description: "One entry per template name: its live and draft versions, a publish waiting, and the packages using it." }),
});
export const templateDetailResponseSchema = z.object({
  template: templateEntity,
  roles: z.array(templateRoleEntity),
  fields: z.array(adminFieldEntity),
  editable: z.boolean().meta({ description: "A draft with no publish waiting: its title, roles and fields can change." }),
  pendingPublishRequestId: z.string().uuid().nullable(),
  blockers: z
    .array(templateIssueEntity)
    .meta({ description: "What stops this version being published (empty: it can be). The publish refuses with exactly this list (409 TEMPLATE_NOT_READY, error.details.blockers)." }),
  warnings: z.array(templateIssueEntity).meta({ description: "Worth a look, but stop nothing." }),
});
export const publishTemplateResponseSchema = z.object({
  approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }),
});
export const deleteRoleResponseSchema = z.object({ deleted: z.literal(true) });
export const packageAgreementTemplateResponseSchema = z.object({
  agreementTemplate: z
    .object({
      packageId: z.string().uuid(),
      templateName: z.string().nullable().meta({ description: "The template name chosen for this package; null: the default." }),
      isDefault: z.boolean(),
      effectiveTemplateName: z.string().meta({ description: "The name its new agreements are drawn from (the chosen one, or the default)." }),
      liveVersion: z.object({ id: z.string().uuid(), version: z.number().int(), title: z.string().nullable() }).nullable(),
      assignedAt: z.string().nullable(),
    })
    .meta({ id: "PackageAgreementTemplate" }),
});
export const templateRoleResponseSchema = z.object({ role: templateRoleEntity });
export const fieldResponseSchema = z.object({ field: adminFieldEntity });
export const deleteFieldResponseSchema = z.object({ deleted: z.literal(true) });

export const templatePresignResponseSchema = z.object({
  uploadUrl: z.string(),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});

export const dataBindingsResponseSchema = z.object({
  bindings: z.array(z.object({ key: z.string(), label: z.string() })),
});

export const countersignatureEntity = z
  .object({
    id: z.string().uuid(),
    investmentId: z.string().uuid().nullable(),
    url: z.string().meta({ description: "S3 object key, not a public URL" }),
    signed: z.boolean().nullable(),
    uploadedBy: actorEntity.nullable(),
    createdAt: z.string(),
  })
  .meta({ id: "Countersignature" });

export const countersignatureResponseSchema = z.object({ countersignature: countersignatureEntity });
export const countersignaturePresignResponseSchema = z.object({
  uploadUrl: z.string(),
  objectKey: z.string(),
  expiresIn: z.number().int(),
});
export const countersignatureViewResponseSchema = z.object({
  countersignature: countersignatureEntity,
  viewUrl: z.string(),
});
