import { z } from "zod";
import { Jurisdiction } from "../generated/prisma/client";
import { optionalString } from "../lib/zod";

const jurisdictionEnum = z.enum(Object.values(Jurisdiction) as [Jurisdiction, ...Jurisdiction[]]);

export const spvIdParamSchema = z.object({
  id: z.string().uuid(),
});

// A5
export const createSpvSchema = z.object({
  name: z.string().min(1).max(200),
  jurisdiction: jurisdictionEnum,
  active: z.boolean().optional(),
});
export type CreateSpvInput = z.infer<typeof createSpvSchema>;

// A6 — same reasoning as categories: an SPV in use is referenced by categories (and transitively by packages/investments) —
// deactivate via active:false; only one with no category can be deleted, through deletion/.
// jurisdiction is intentionally not editable here: it's effectively the SPV's legal identity,
// not a display attribute like name — the build spec's own precedent (categories' A3 doesn't
// let spvId be repointed either) treats a row's foreign-jurisdiction/ownership link as fixed
// once created.
export const updateSpvSchema = z.object({
  name: optionalString(z.string().min(1).max(200)),
  active: z.boolean().optional(),
});
export type UpdateSpvInput = z.infer<typeof updateSpvSchema>;

// --- Response shapes (openapi/document.ts only — not used for request validation) ---

export const spvEntity = z.object({
  id: z.string().uuid(),
  name: z.string(),
  jurisdiction: jurisdictionEnum,
  active: z.boolean(),
});

// A4
export const listSpvsResponseSchema = z.object({
  spvs: z.array(spvEntity),
});

// A5, A6
export const spvResponseSchema = z.object({
  spv: spvEntity,
});
