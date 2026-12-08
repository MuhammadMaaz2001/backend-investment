import { createHash } from "crypto";
import { PDFDocument } from "pdf-lib";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import { getObjectBytes } from "../lib/s3";
import { BadRequestError } from "../errors/AppError";

type Db = Prisma.TransactionClient | typeof prisma;

export interface PageSize {
  width: number;
  height: number;
}

export interface TemplateFileFacts {
  pageSizes: PageSize[];
  fileSha256: string;
}

/**
 * What a template's PDF is, read from the file itself: each page's size in points (pdf-lib's own `getSize`, the same box stamping draws on,
 * rounded to 0.01pt) and the SHA-256 of the exact bytes. A file pdf-lib can't open is refused (400), as at registration.
 */
export async function readFileFacts(bytes: Uint8Array | Buffer): Promise<TemplateFileFacts> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes);
  } catch {
    throw new BadRequestError("The uploaded file is not a PDF we can read. Please upload the agreement as a PDF.");
  }
  const pageSizes = doc.getPages().map((page) => {
    const { width, height } = page.getSize();
    return { width: Math.round(width * 100) / 100, height: Math.round(height * 100) / 100 };
  });
  if (pageSizes.length === 0) throw new BadRequestError("The uploaded PDF has no pages.");
  return { pageSizes, fileSha256: createHash("sha256").update(bytes).digest("hex") };
}

export function pageSizesOf(value: Prisma.JsonValue | null): PageSize[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((p) => {
    const page = p as { width?: unknown; height?: unknown };
    return { width: Number(page.width), height: Number(page.height) };
  });
}

/**
 * A version registered before the builder has no page sizes or file hash. They are read from its PDF the first time anything needs them
 * (its rules, a copy, its detail) and written once: the update only matches while the columns are still NULL, which is also the one change the
 * freeze trigger allows on a published version. Returns the facts either way.
 */
export async function ensureFileFacts(db: Db, template: { id: string; baseFileUrl: string; pageSizes: Prisma.JsonValue | null; fileSha256: string | null }): Promise<TemplateFileFacts> {
  const stored = pageSizesOf(template.pageSizes);
  if (stored && template.fileSha256) return { pageSizes: stored, fileSha256: template.fileSha256 };
  const facts = await readFileFacts(await getObjectBytes(template.baseFileUrl));
  await db.$executeRaw`
    UPDATE esign_templates
    SET page_sizes = COALESCE(page_sizes, ${JSON.stringify(facts.pageSizes)}::jsonb), file_sha256 = COALESCE(file_sha256, ${facts.fileSha256})
    WHERE id = ${template.id}::uuid AND (page_sizes IS NULL OR file_sha256 IS NULL)`;
  return { pageSizes: stored ?? facts.pageSizes, fileSha256: template.fileSha256 ?? facts.fileSha256 };
}
