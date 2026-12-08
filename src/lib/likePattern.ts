/**
 * A person's search text made safe to put inside an `ILIKE '%...%'`: `%`, `_` and the escape character itself are plain characters, not wildcards
 * (PostgreSQL's default escape character for LIKE is the backslash). Prisma's `contains` does not do this, so a search that must treat them literally
 * goes through raw SQL with this.
 */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** `%term%`, escaped. */
export const containsPattern = (term: string): string => `%${escapeLike(term)}%`;
