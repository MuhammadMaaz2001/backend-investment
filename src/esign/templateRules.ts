import { createHash } from "crypto";
import { prisma } from "../lib/prisma";
import { EsignField, EsignRoleKey, EsignTemplateRole, Prisma } from "../generated/prisma/client";
import { NotFoundError } from "../errors/AppError";
import { esignFieldPositionSchema, type EsignFieldPosition } from "./fieldPosition";
import { ESIGN_DATA_BINDINGS, isKnownDataBinding } from "./merge";
import { ensureFileFacts, pageSizesOf, type PageSize } from "./templateFile";
import { FIELD_EDGE_TOLERANCE as EDGE_TOLERANCE, FORMATS_FOR_TYPE, MIN_FIELD_FRACTION, SIGNER_ROLE_KINDS, SIGNING_DATE_BINDING, fitsPage } from "./palette";
import { additionalSigners, isInvestorRole, signerKeyOf, signerLabelOf } from "../lib/esignSigners";
import { NEVER_REQUIRED_BINDINGS } from "./fieldPresets";

type Db = Prisma.TransactionClient | typeof prisma;

// ==========================================================
// What a template version must be before it can be published, as ONE list (`templateRules`): the detail shows it, the publish raise refuses
// with it (409 TEMPLATE_NOT_READY, `error.details.blockers`) and the approval's execute() runs it again. A new check goes here, never as a bare
// throw somewhere else. Warnings stop nothing.
// ==========================================================

/** What an agreement would be odd without; missing one is a warning, not a blocker. */
const KEY_BINDINGS: Record<string, string> = { "investor.fullName": "the investor's name", "investment.principal": "the investment amount", "package.name": "the package" };

export interface TemplateIssue {
  code: string;
  message: string;
  fieldId: string | null;
}

export interface TemplateRules {
  blockers: TemplateIssue[];
  warnings: TemplateIssue[];
  pageSizes: PageSize[];
}

interface RulesInput {
  displayName: string | null;
  pageSizes: PageSize[];
  /** The page sizes of the version this draft was copied from, when there is one. */
  copiedFromPageSizes: PageSize[] | null;
  roles: (Pick<EsignTemplateRole, "id" | "roleKey"> & Partial<Pick<EsignTemplateRole, "key" | "label" | "prompt" | "required" | "signingOrder">>)[];
  fields: Pick<EsignField, "id" | "templateRoleId" | "type" | "label" | "fillMode" | "dataBinding" | "page" | "position" | "required" | "options">[];
}

function nameOf(field: { label: string | null; dataBinding: string | null }): string {
  const name = field.label ?? (field.dataBinding ? ESIGN_DATA_BINDINGS[field.dataBinding]?.label : undefined);
  return name ? `"${name}"` : "A field";
}

function pages(n: number): string {
  return `${n} page${n === 1 ? "" : "s"}`;
}

function overlaps(a: EsignFieldPosition, b: EsignFieldPosition): boolean {
  return a.xFrac < b.xFrac + b.widthFrac && b.xFrac < a.xFrac + a.widthFrac && a.yFrac < b.yFrac + b.heightFrac && b.yFrac < a.yFrac + a.heightFrac;
}

/** The rules over one version's own rows. Pure: `templateRules` loads them. */
export function evaluateTemplate(input: RulesInput): { blockers: TemplateIssue[]; warnings: TemplateIssue[] } {
  const blockers: TemplateIssue[] = [];
  const warnings: TemplateIssue[] = [];
  const block = (code: string, message: string, fieldId: string | null = null) => blockers.push({ code, message, fieldId });
  const warn = (code: string, message: string, fieldId: string | null = null) => warnings.push({ code, message, fieldId });

  if (!input.displayName?.trim()) block("TITLE_MISSING", "Give the agreement a title. Investors see it in their documents.");

  const roles = input.roles.map((r) => ({ ...r, key: r.key ?? null, label: r.label ?? null }));
  const roleById = new Map(roles.map((r) => [r.id, r]));
  for (const role of roles) {
    if (!(SIGNER_ROLE_KINDS as readonly EsignRoleKey[]).includes(role.roleKey)) block("ROLE_NOT_SUPPORTED", "A signer of a kind an agreement can't have is on it. Remove that signer.");
  }
  const investorRole = roles.find((r) => r.roleKey === "investor");
  if (!investorRole) block("NO_INVESTOR_ROLE", "Add the investor as a signer.");
  const seenKeys = new Set<string>();
  const seenLabels = new Set<string>();
  for (const role of roles) {
    const key = signerKeyOf(role);
    const label = signerLabelOf(role).toLowerCase();
    if (seenKeys.has(key) || seenLabels.has(label)) block("ROLE_DUPLICATE", `Two signers are both called "${signerLabelOf(role)}". Give each signer its own name.`);
    seenKeys.add(key);
    seenLabels.add(label);
    if (role.roleKey === "additional" && !role.label?.trim()) block("ROLE_LABEL_MISSING", "A signer has no name. Give each signer a name, such as Guarantor.");
  }

  const placed: { id: string; page: number; position: EsignFieldPosition }[] = [];
  for (const field of input.fields) {
    const name = nameOf(field);
    const parsed = esignFieldPositionSchema.safeParse(field.position);
    const owner = field.templateRoleId ? roleById.get(field.templateRoleId) : undefined;
    if (!owner) block("FIELD_WITHOUT_ROLE", `${name} doesn't say who fills it in. Choose a signer.`, field.id);
    else if (field.fillMode === "auto" && !isInvestorRole(owner)) {
      block("AUTO_FIELD_ON_OTHER_SIGNER", `${name} is filled from the investor's details, so it belongs to the investor, not the ${signerLabelOf(owner)}.`, field.id);
    }

    if (field.page < 1 || field.page > input.pageSizes.length) {
      block("FIELD_PAGE_MISSING", `${name} is on page ${field.page}, but this PDF has ${pages(input.pageSizes.length)}. Move it or delete it.`, field.id);
    }
    if (!parsed.success) {
      block("FIELD_POSITION_INVALID", `${name} has no usable position on the page. Delete it and place it again.`, field.id);
    } else {
      const p = parsed.data;
      if (!fitsPage(p)) {
        block("FIELD_OUTSIDE_PAGE", `${name} runs off the edge of the page. Move it or make it smaller.`, field.id);
      }
      if (p.widthFrac < MIN_FIELD_FRACTION || p.heightFrac < MIN_FIELD_FRACTION) block("FIELD_TOO_SMALL", `${name} is too small to hold anything. Make it bigger.`, field.id);
      for (const choice of p.choices ?? []) {
        if (choice.xFrac < p.xFrac - EDGE_TOLERANCE || choice.xFrac + choice.widthFrac > p.xFrac + p.widthFrac + EDGE_TOLERANCE) {
          block("CHOICE_OUTSIDE_FIELD", `${name} outlines the option "${choice.value}" outside its own box. Move the outline inside the box, or widen the box.`, field.id);
        }
      }
      placed.push({ id: field.id, page: field.page, position: p });
    }

    if (field.fillMode === "auto") {
      if (!field.dataBinding || !isKnownDataBinding(field.dataBinding)) block("BINDING_UNKNOWN", `${name} is filled from a detail we don't have. Choose what it shows from the list.`, field.id);
      else if (field.type === "date_signed" && field.dataBinding !== SIGNING_DATE_BINDING) block("DATE_BINDING_INVALID", `${name} is a date filled in automatically, so it must show the signing date.`, field.id);
      else if (field.required && NEVER_REQUIRED_BINDINGS[field.dataBinding]) {
        block("FIELD_CANT_BE_REQUIRED", `${name} can't be required: ${NEVER_REQUIRED_BINDINGS[field.dataBinding]}, so it is blank on their first agreement. Make it optional.`, field.id);
      }
    }
    const format = (field.options as { format?: unknown } | null)?.format;
    if (format !== undefined && (field.fillMode !== "signer_entered" || !(FORMATS_FOR_TYPE[field.type] ?? []).includes(format as never))) {
      block("FORMAT_INVALID", `${name} has a format it can't use. Delete it and place it again.`, field.id);
    }
    if (field.type === "checkbox" && field.fillMode !== "signer_entered") block("CHECKBOX_NOT_TYPED", `${name} is a checkbox, so the signer must tick it themselves.`, field.id);
    if ((field.type === "dropdown" || field.type === "radio_group") && field.fillMode === "signer_entered") {
      const choices = (field.options as { choices?: unknown } | null)?.choices;
      if (!Array.isArray(choices) || choices.length === 0) block("CHOICES_MISSING", `${name} asks the signer to choose, but has nothing to choose from.`, field.id);
    }
  }

  const fieldsOf = (roleId: string | undefined) => (roleId ? input.fields.filter((f) => f.templateRoleId === roleId) : []);
  if (investorRole && !fieldsOf(investorRole.id).some((f) => f.type === "signature" && f.fillMode === "signature" && f.required)) {
    block("NO_INVESTOR_SIGNATURE", "Add a required signature box for the investor.");
  }
  // Every other signer signs and types their own name (the name goes on the signing certificate).
  for (const role of additionalSigners(roles).filter((r) => (SIGNER_ROLE_KINDS as readonly EsignRoleKey[]).includes(r.roleKey))) {
    const label = signerLabelOf(role);
    const own = fieldsOf(role.id);
    if (!own.some((f) => f.type === "signature" && f.fillMode === "signature" && f.required)) block("ROLE_SIGNATURE_MISSING", `Add a required signature box for the ${label}.`);
    if (!own.some((f) => f.type === "full_name" && f.fillMode === "signer_entered" && f.required)) block("ROLE_NAME_MISSING", `Add a required box where the ${label} types their name.`);
  }

  const bound = new Set(input.fields.map((f) => f.dataBinding).filter(Boolean));
  for (const [key, words] of Object.entries(KEY_BINDINGS)) {
    if (!bound.has(key)) warn("KEY_DETAIL_MISSING", `Nothing on the agreement shows ${words}.`);
  }
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      const [a, b] = [placed[i], placed[j]];
      if (a.page === b.page && overlaps(a.position, b.position)) {
        const [fa, fb] = [input.fields.find((f) => f.id === a.id)!, input.fields.find((f) => f.id === b.id)!];
        warn("FIELDS_OVERLAP", `${nameOf(fa)} and ${nameOf(fb)} overlap on page ${a.page}.`, a.id);
      }
    }
  }
  if (input.copiedFromPageSizes) {
    input.pageSizes.forEach((size, i) => {
      const before = input.copiedFromPageSizes![i];
      if (before && (Math.abs(before.width - size.width) > 0.5 || Math.abs(before.height - size.height) > 0.5)) {
        warn("PAGE_SIZE_CHANGED", `Page ${i + 1} is a different size from the version this was copied from. Check the boxes on it.`);
      }
    });
    if (input.pageSizes.length !== input.copiedFromPageSizes.length) {
      warn("PAGE_COUNT_CHANGED", `This PDF has ${pages(input.pageSizes.length)}; the version it was copied from had ${pages(input.copiedFromPageSizes.length)}.`);
    }
  }
  return { blockers, warnings };
}

/** Loads one version and runs the rules over it, filling its page sizes from the PDF first if they were never read. 404 if it doesn't exist. */
export async function templateRules(db: Db, templateId: string): Promise<TemplateRules> {
  const template = await db.esignTemplate.findUnique({ where: { id: templateId }, include: { roles: true, fields: true, copiedFrom: { select: { id: true, baseFileUrl: true, pageSizes: true, fileSha256: true } } } });
  if (!template) throw new NotFoundError("Template");
  const { pageSizes } = await ensureFileFacts(db, template);
  const copiedFromPageSizes = template.copiedFrom ? pageSizesOf(template.copiedFrom.pageSizes) ?? (await ensureFileFacts(db, template.copiedFrom)).pageSizes : null;
  return { ...evaluateTemplate({ displayName: template.displayName, pageSizes, copiedFromPageSizes, roles: template.roles, fields: template.fields }), pageSizes };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Everything a version would print and ask for, as one hash: its file, its title, its roles and its fields. The publish raise records it and
 * the approval refuses a version that changed since (409 TEMPLATE_CHANGED), so what the checker approves is what goes live.
 */
export async function templateContentHash(db: Db, templateId: string): Promise<string> {
  const template = await db.esignTemplate.findUniqueOrThrow({ where: { id: templateId }, include: { roles: true, fields: true } });
  const { fileSha256 } = await ensureFileFacts(db, template);
  const body = {
    file: fileSha256,
    displayName: template.displayName,
    roles: [...template.roles].sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ id: r.id, roleKey: r.roleKey, key: r.key, label: r.label, prompt: r.prompt, signingOrder: r.signingOrder, required: r.required })),
    fields: [...template.fields].sort((a, b) => a.id.localeCompare(b.id)).map((f) => ({ id: f.id, templateRoleId: f.templateRoleId, type: f.type, label: f.label, fillMode: f.fillMode, dataBinding: f.dataBinding, page: f.page, position: f.position, required: f.required, options: f.options })),
  };
  return createHash("sha256").update(stable(body)).digest("hex");
}
