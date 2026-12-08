import { createHash } from "crypto";
import { Prisma, PackageVersionTrigger } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { actorOf, resolveActors } from "../lib/actors";
import type { ListVersionsQuery } from "./dataRoomSchema";

/**
 * A package's version history: the investor-visible content as it stood each time it was published or changed while published.
 *
 * The snapshot holds what an investor can see and nothing else: media and documents as storage KEYS (never a signed link, which expires and
 * would make the same content hash differently each time), no bank details, no default investor share or return tiers, no internal notes and
 * no updates. The change list is worked out once, here, against the previous version, and stored with it. A save that leaves the content as
 * it was (same hash) records nothing.
 *
 * Both ways to publish (PATCH status and POST /publish) call `afterPackagePublished`, so they cannot drift apart.
 */

type Db = Prisma.TransactionClient | typeof prisma;
type Json = Record<string, unknown>;

const SNAPSHOT_FORMAT = 1;
const LAST = Number.MAX_SAFE_INTEGER;

const byOrder = <T extends { id: string; displayOrder: number | null }>(a: T, b: T) => (a.displayOrder ?? LAST) - (b.displayOrder ?? LAST) || a.id.localeCompare(b.id);

// An inline image or video is stored with the signed link it had when the editor inserted it; the key beside it (data-object-key) is the stable
// reference. Take the link out so a snapshot never holds one.
const MEDIA_TAG = /<[a-zA-Z][^>]*\bdata-object-key="[^"]*"[^>]*>/g;
export function stripSignedMediaUrls(html: string | null): string | null {
  return html === null ? null : html.replace(MEDIA_TAG, (tag) => tag.replace(/\s+src="[^"]*"/, ""));
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Json)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const hashSnapshot = (snapshot: unknown): string => createHash("sha256").update(canonicalJson(snapshot)).digest("hex");

export async function buildSnapshot(db: Db, packageId: string): Promise<Json> {
  const pkg = await db.package.findUnique({
    where: { id: packageId },
    include: {
      packageAllocations: { include: { category: { select: { name: true } } } },
      galleries: { include: { media: true } },
      media: { where: { isContentMedia: true } },
      keyInfo: true,
      resources: true,
      packageDocuments: true,
      sections: true,
      faqs: true,
    },
  });
  if (!pkg) throw new NotFoundError("Package");

  const media = (m: (typeof pkg.media)[number]) => ({ id: m.id, type: m.type, objectKey: m.url, fileName: m.fileName, caption: m.caption, displayOrder: m.displayOrder });
  return {
    format: SNAPSHOT_FORMAT,
    package: {
      name: pkg.name,
      subtitle: pkg.subtitle,
      roiMin: pkg.roiMin?.toString() ?? null,
      roiMax: pkg.roiMax?.toString() ?? null,
      minInvestment: pkg.minInvestment.toString(),
      tenureYears: pkg.tenureYears,
      isDynamic: pkg.isDynamic,
      disclaimerText: stripSignedMediaUrls(pkg.disclaimerText),
      coverImageKey: pkg.coverImageUrl,
    },
    allocations: pkg.packageAllocations
      .map((a) => ({ categoryId: a.categoryId, categoryName: a.category.name, weight: a.weight.toString() }))
      .sort((a, b) => a.categoryId.localeCompare(b.categoryId)),
    galleries: [...pkg.galleries].sort(byOrder).map((g) => ({
      id: g.id,
      categoryId: g.categoryId,
      title: g.title,
      displayOrder: g.displayOrder,
      media: [...g.media].sort(byOrder).map(media),
    })),
    contentMedia: [...pkg.media].sort(byOrder).map(media),
    keyInfo: [...pkg.keyInfo].sort(byOrder).map((k) => ({ id: k.id, label: k.label, value: k.value, displayOrder: k.displayOrder })),
    resources: [...pkg.resources].sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ id: r.id, label: r.label, url: r.url })),
    documents: [...pkg.packageDocuments].sort(byOrder).map((d) => ({ id: d.id, title: d.title, objectKey: d.fileUrl, fileName: d.fileName, displayOrder: d.displayOrder })),
    sections: [...pkg.sections].sort(byOrder).map((s) => ({
      id: s.id,
      heading: s.heading,
      blockType: s.blockType,
      content: stripSignedMediaUrls(s.content),
      blockData: s.blockData,
      displayOrder: s.displayOrder,
    })),
    faqs: [...pkg.faqs].sort((a, b) => a.displayOrder - b.displayOrder || a.id.localeCompare(b.id)).map((f) => ({ id: f.id, question: f.question, answerHtml: f.answerHtml, displayOrder: f.displayOrder })),
  };
}

// ---------- What changed ----------

export interface VersionChange {
  area: "details" | "allocations" | "galleries" | "gallery_media" | "content_media" | "key_info" | "resources" | "documents" | "sections" | "faqs";
  action: "added" | "removed" | "changed" | "reordered";
  /** The item in words (a heading, a question, a file name); null for the package's own details. */
  label: string | null;
  fields?: string[];
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const rows = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const text = (value: unknown, fallback: string): string => (typeof value === "string" && value.trim() ? value : fallback);

function diffKeyed(area: VersionChange["area"], before: Json[], after: Json[], keyOf: (row: Json) => string, labelOf: (row: Json) => string): VersionChange[] {
  const out: VersionChange[] = [];
  const old = new Map(before.map((r) => [keyOf(r), r]));
  const now = new Map(after.map((r) => [keyOf(r), r]));
  for (const [key, row] of old) if (!now.has(key)) out.push({ area, action: "removed", label: labelOf(row) });
  for (const [key, row] of now) {
    const prior = old.get(key);
    if (!prior) {
      out.push({ area, action: "added", label: labelOf(row) });
      continue;
    }
    const fields = Object.keys(row).filter((f) => !same(prior[f], row[f]));
    if (fields.length === 0) continue;
    out.push({ area, action: fields.every((f) => f === "displayOrder") ? "reordered" : "changed", label: labelOf(row), fields });
  }
  return out;
}

const id = (row: Json) => String(row.id);
const withoutMedia = (g: Json): Json => {
  const { media: _media, ...rest } = g;
  return rest;
};
const flatMedia = (galleries: Json[]): Json[] => galleries.flatMap((g) => rows(g.media).map((m) => ({ ...m, galleryId: g.id })));

export function diffSnapshots(before: Json, after: Json): VersionChange[] {
  const changes: VersionChange[] = [];
  const a = before.package as Json;
  const b = after.package as Json;
  const detailFields = Object.keys(b).filter((f) => !same(a?.[f], b[f]));
  if (detailFields.length > 0) changes.push({ area: "details", action: "changed", label: null, fields: detailFields });

  changes.push(...diffKeyed("allocations", rows(before.allocations), rows(after.allocations), (r) => String(r.categoryId), (r) => text(r.categoryName, "A category")));
  changes.push(...diffKeyed("galleries", rows(before.galleries).map(withoutMedia), rows(after.galleries).map(withoutMedia), id, (r) => text(r.title, "Untitled gallery")));
  changes.push(...diffKeyed("gallery_media", flatMedia(rows(before.galleries)), flatMedia(rows(after.galleries)), id, (r) => text(r.fileName, text(r.caption, "Untitled file"))));
  changes.push(...diffKeyed("content_media", rows(before.contentMedia), rows(after.contentMedia), id, (r) => text(r.fileName, "Untitled file")));
  changes.push(...diffKeyed("key_info", rows(before.keyInfo), rows(after.keyInfo), id, (r) => text(r.label, "Untitled item")));
  changes.push(...diffKeyed("resources", rows(before.resources), rows(after.resources), id, (r) => text(r.label, "Untitled link")));
  changes.push(...diffKeyed("documents", rows(before.documents), rows(after.documents), id, (r) => text(r.title, "Untitled document")));
  changes.push(...diffKeyed("sections", rows(before.sections), rows(after.sections), id, (r) => text(r.heading, "Untitled section")));
  changes.push(...diffKeyed("faqs", rows(before.faqs), rows(after.faqs), id, (r) => text(r.question, "Untitled question")));
  return changes;
}

// ---------- Taking a version ----------

/**
 * Records the package's content as a new version, unless it is the same as the latest one. Call it inside the transaction that wrote the
 * content: it locks the package row first, so two saves at once cannot take the same number. Returns the version taken, or null when nothing
 * changed.
 */
export async function recordPackageVersion(tx: Prisma.TransactionClient, packageId: string, trigger: PackageVersionTrigger, actorId?: string | null) {
  // NO KEY UPDATE, not UPDATE: the writes that came before already hold a shared key lock on this row (their foreign keys), and two saves each
  // trying to upgrade that to FOR UPDATE would wait on each other forever. NO KEY UPDATE still excludes any other version-taker, and does not
  // block an investment or another table from referencing the package meanwhile.
  await tx.$queryRaw`SELECT id FROM packages WHERE id = ${packageId}::uuid FOR NO KEY UPDATE`;
  const snapshot = await buildSnapshot(tx, packageId);
  const contentHash = hashSnapshot(snapshot);
  const latest = await tx.packageVersion.findFirst({ where: { packageId }, orderBy: { versionNumber: "desc" }, select: { versionNumber: true, contentHash: true, snapshot: true } });
  if (latest?.contentHash === contentHash) return null;
  const changes = latest ? diffSnapshots(latest.snapshot as Json, snapshot) : [];
  return tx.packageVersion.create({
    data: {
      packageId,
      versionNumber: (latest?.versionNumber ?? 0) + 1,
      createdAt: new Date(),
      createdBy: actorId ?? null,
      trigger,
      snapshot: snapshot as Prisma.InputJsonValue,
      changes: changes as unknown as Prisma.InputJsonValue,
      contentHash,
    },
  });
}

/**
 * Everything that must happen when a package is published, from either route: take a version, and end every preview link issued before this
 * moment (a link is for a package that is not live yet). One function, so the two routes cannot differ.
 */
export async function afterPackagePublished(tx: Prisma.TransactionClient, packageId: string, actorId?: string | null) {
  await recordPackageVersion(tx, packageId, "publish", actorId);
  await tx.packagePreviewLink.updateMany({ where: { packageId, revokedAt: null }, data: { revokedAt: new Date() } });
}

// ---------- Admin reads ----------

async function assertPackageExists(packageId: string) {
  if (!(await prisma.package.findUnique({ where: { id: packageId }, select: { id: true } }))) throw new NotFoundError("Package");
}

export async function listVersions(packageId: string, query: ListVersionsQuery) {
  await assertPackageExists(packageId);
  const [found, total] = await Promise.all([
    prisma.packageVersion.findMany({
      where: { packageId },
      orderBy: { versionNumber: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      select: { versionNumber: true, createdAt: true, createdBy: true, trigger: true, changes: true, contentHash: true },
    }),
    prisma.packageVersion.count({ where: { packageId } }),
  ]);
  const actors = await resolveActors(prisma, found.map((v) => v.createdBy));
  return { items: found.map((v) => ({ ...v, createdBy: actorOf(v.createdBy, actors) })), total, page: query.page, pageSize: query.pageSize };
}

export async function getVersion(packageId: string, versionNumber: number) {
  const version = await prisma.packageVersion.findUnique({ where: { packageId_versionNumber: { packageId, versionNumber } } });
  if (!version) throw new NotFoundError("Version");
  const actors = await resolveActors(prisma, [version.createdBy]);
  return {
    version: {
      versionNumber: version.versionNumber,
      createdAt: version.createdAt,
      createdBy: actorOf(version.createdBy, actors),
      trigger: version.trigger,
      changes: version.changes,
      contentHash: version.contentHash,
      snapshot: version.snapshot,
    },
  };
}
