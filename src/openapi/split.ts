import { openApiDocument } from "./document";
import { AUDIENCE_DOCUMENTS, audienceOf, type AudienceDocument } from "./audiences";
import { BRAND } from "../config/brand";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const TITLES: Record<AudienceDocument, string> = {
  investor: `${BRAND.name} API — Investor`,
  admin: `${BRAND.name} API — Admin`,
  agent: `${BRAND.name} API — Agent`,
};

const SCHEMA_REF = /^#\/components\/schemas\/(.+)$/;

/** Every `#/components/schemas/<name>` a value points at, directly. */
function schemaRefsIn(value: Json, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) schemaRefsIn(item, found);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") {
        const match = SCHEMA_REF.exec(child);
        if (match) found.add(match[1]);
      } else {
        schemaRefsIn(child, found);
      }
    }
  }
}

/** The named schemas the given paths use, following schemas that point at other schemas. */
export function schemasUsedBy(paths: JsonObject, schemas: JsonObject): Set<string> {
  const used = new Set<string>();
  const pending = new Set<string>();
  schemaRefsIn(paths, pending);
  while (pending.size > 0) {
    const [name] = pending;
    pending.delete(name);
    if (used.has(name)) continue;
    used.add(name);
    const schema = schemas[name];
    if (schema !== undefined) {
      const next = new Set<string>();
      schemaRefsIn(schema, next);
      for (const ref of next) if (!used.has(ref)) pending.add(ref);
    }
  }
  return used;
}

/**
 * One audience's document, cut from the full one (so a schema keeps the same name in every document): only its own paths, only the schemas
 * those paths use, only the tags they carry. The full document stays the one source; nothing is generated twice.
 */
function buildDocumentFor(audience: AudienceDocument): JsonObject {
  const full = JSON.parse(JSON.stringify(openApiDocument)) as JsonObject;
  const audiences: readonly string[] = AUDIENCE_DOCUMENTS[audience];

  const paths = Object.fromEntries(Object.entries(full.paths as JsonObject).filter(([path]) => audiences.includes(audienceOf(path))));

  const components = (full.components ?? {}) as JsonObject;
  const allSchemas = (components.schemas ?? {}) as JsonObject;
  const used = schemasUsedBy(paths, allSchemas);
  const schemas = Object.fromEntries(Object.entries(allSchemas).filter(([name]) => used.has(name)));

  const tagsUsed = new Set<string>();
  for (const pathItem of Object.values(paths) as JsonObject[]) {
    for (const operation of Object.values(pathItem)) {
      const tags = (operation as JsonObject | null)?.tags;
      if (Array.isArray(tags)) for (const tag of tags) if (typeof tag === "string") tagsUsed.add(tag);
    }
  }
  const tags = ((full.tags ?? []) as JsonObject[]).filter((tag) => tagsUsed.has(tag.name as string));

  return {
    ...full,
    info: { ...(full.info as JsonObject), title: TITLES[audience] },
    tags,
    components: { ...components, schemas },
    paths,
  };
}

const cache = new Map<AudienceDocument, JsonObject>();

/** Built once, on first request (development only: app.ts serves these nowhere else). */
export function openApiDocumentFor(audience: AudienceDocument): JsonObject {
  let document = cache.get(audience);
  if (!document) {
    document = buildDocumentFor(audience);
    cache.set(audience, document);
  }
  return document;
}

export const AUDIENCE_DOCUMENT_NAMES = Object.keys(AUDIENCE_DOCUMENTS) as AudienceDocument[];
