import { randomUUID } from "crypto";
import { prisma } from "../lib/prisma";
import { BadRequestError, NotFoundError, ValidationError } from "../errors/AppError";
import { PayoutFrequency, Prisma } from "../generated/prisma/client";
import { getPresignedGetUrl, getPresignedPutUrl } from "../lib/s3";
import { safeKeyFileName } from "../uploads/verify";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { enqueueDispatch } from "../notifications/service";
import {
  PACKAGE_MEDIA_ALLOWED_MIME_TYPES,
  PACKAGE_MEDIA_MAX_SIZE_BYTES,
  S3_PRESIGN_EXPIRY_SECONDS,
} from "../config/constants";
import { auditLog } from "../lib/auditLog";
import { sanitizeRichHtml, sanitizeRichHtmlOrNull } from "../lib/sanitizeRichHtml";
import { ChangeActor, fieldsFromRow, savePackageBankDetails, shapeBankDetails } from "./bankDetails";
import { recordTermsChange, replaceRoiTiers, termsSnapshot, tiersView, type TermsSnapshot } from "./terms";
import { termsComplete, validateAndDeriveTerms } from "../returns/terms";
import { afterPackagePublished, recordPackageVersion } from "./versions";
import { publishedUpdateStats } from "./updates";
import {
  CreatePackageInput,
  ListPackagesQueryInput,
  PackageBankDetailsInput,
  PackagePresignInput,
  PublishPackageInput,
  SetAllocationsInput,
  UpdatePackageInput,
  UpsertContentInput,
} from "./schema";

// Bug 2 fix — root cause, confirmed live against the dev DB: admin-web's rich-text editor has
// no dedicated endpoint for registering an inline content image/video after uploading it via
// B7, so it reuses B6's `documents[]` array as a workaround, tagging each one with a
// `__content_image__:<filename>` / `__content_video__:<filename>` title prefix (this
// convention is entirely admin-web's own invention — grepped this backend's source, nothing
// here ever wrote or expected it before this fix). That registered them as real
// `package_documents` rows, which C2/B2 return verbatim as the investor-facing documents
// list — confirmed 26 of 28 existing `package_documents` rows carry this prefix (see
// CLAUDE.md's "existing polluted rows" note). investor-web's `isInvestorFacingDocument`
// frontend filter is a stopgap around this, not a fix.
// Fix: detect the same marker convention server-side (no admin-web change needed — it keeps
// calling B6 exactly as before) and route matching items to `packageMedia` (isContentMedia:
// true, galleryId always null — see the `isContentMedia` discriminator on the model), i.e.
// Package's own direct `media` relation, filtered out of both `galleries[].media` and
// `packageDocuments` — see PACKAGE_CONTENT_INCLUDE/shapePackageDetail's `contentMedia` below)
// instead of `packageDocument`. This still gives admin-web's editor a durable row + a fresh
// viewUrl to read back after upload (now under the response's `contentMedia`, not
// `documents`) without ever polluting the investor-facing documents list again. The actual
// RENDERING of inline content images was already independent of any DB row — see
// refreshContentImageUrls below, which resolves straight from the `data-object-key` HTML
// attribute — so this fix doesn't touch that path at all.
const CONTENT_MEDIA_TITLE_PREFIX = { image: "__content_image__:", video: "__content_video__:" } as const;

function contentMediaKindFromTitle(title: string): "image" | "video" | null {
  if (title.startsWith(CONTENT_MEDIA_TITLE_PREFIX.image)) return "image";
  if (title.startsWith(CONTENT_MEDIA_TITLE_PREFIX.video)) return "video";
  return null;
}

async function getPackageOrThrow(id: string) {
  const pkg = await prisma.package.findUnique({ where: { id } });
  if (!pkg) throw new NotFoundError("Package");
  return pkg;
}

// Post-spec reversal: packages used to go draft -> published -> archived with edits blocked
// once published (see git history / CLAUDE.md for the old assertEditable guard). Per explicit
// product direction, status is now a free-standing field with no workflow — any status is
// settable from any other status, and editing (base fields, allocations, content) is always
// allowed regardless of current status. The only thing that survives from the old workflow is
// the completeness check below, which is a data-integrity guard (don't let investors see a
// "published" package with no content), not a workflow-control guard — it fires whenever the
// TARGET status is "published", from B4's optional `status` field or B8's dedicated endpoint,
// never based on the current status.
// `pending`: B4 (updatePackage) can set `status:"published"` together with `disclaimerText` and/or
// `bankDetails` in the SAME request — this check runs before those writes are persisted (same
// reason the isDynamic/tenureYears invariant above is checked against the MERGED state, not just
// what's already in the DB), so a caller passes the incoming values here when there are any.
// `undefined` means "not part of this request" — look at the DB instead. B8 (the dedicated
// publish endpoint, no body fields to merge) always calls this with no override.
async function assertPublishReady(
  id: string,
  pending: {
    disclaimerText?: string;
    bankDetails?: PackageBankDetailsInput;
    // The return terms the same request leaves the package with (updatePackage has already merged them), when it changes them.
    terms?: { isDynamic: boolean; roiMin: unknown; roiMax: unknown; tiers: { tenureYears: number }[] };
  } = {},
) {
  const [allocationCount, galleryCount, sectionCount, pkg, storedBankDetails, storedTiers] = await Promise.all([
    prisma.packageAllocation.count({ where: { packageId: id } }),
    prisma.packageGallery.count({ where: { packageId: id } }),
    prisma.packageSection.count({ where: { packageId: id } }),
    prisma.package.findUnique({ where: { id }, select: { disclaimerText: true, isDynamic: true, roiMin: true, roiMax: true } }),
    prisma.packageBankDetails.count({ where: { packageId: id } }),
    prisma.packageRoiTier.findMany({ where: { packageId: id }, select: { tenureYears: true } }),
  ]);

  const missing: string[] = [];
  if (allocationCount === 0) missing.push("allocations");
  if (galleryCount === 0 && sectionCount === 0) missing.push("gallery_or_section");
  // Whitespace/markup-only counts as missing, same as having none at all — an admin could
  // otherwise satisfy this check with a single space (or an empty "<p></p>") and still leave
  // investors with nothing meaningful to accept at commit (investments/service.ts's commit()
  // 409s on an effectively-empty disclaimerText — this is the one place that gap needs
  // closing, since commit() itself can't tell "never authored" from "authored as whitespace/
  // empty markup" without the same check).
  const effectiveDisclaimerText = pending.disclaimerText !== undefined ? pending.disclaimerText : pkg?.disclaimerText;
  if (isRichTextEffectivelyEmpty(effectiveDisclaimerText)) missing.push("disclaimer");
  // An account is only ever stored complete (packageBankDetailsSchema), so "has one" is the whole check.
  if (storedBankDetails === 0 && !pending.bankDetails) missing.push("bank_details");
  // Return terms: a fixed-tenure package needs its ROI range, a package whose tenure the investor chooses needs a
  // range for every tenure offered. Without them nothing can be signed, so nothing may be published.
  const terms = pending.terms ?? (pkg ? { isDynamic: pkg.isDynamic, roiMin: pkg.roiMin, roiMax: pkg.roiMax, tiers: storedTiers } : null);
  if (terms && !termsComplete(terms)) missing.push("roi_terms");
  if (missing.length) {
    throw new ValidationError({ missing });
  }
}

// Post-spec addition: coverImageUrl is a raw S3 object key, same "not directly viewable"
// problem media.url/documents.fileUrl already had — see shapePackageDetail's comment below.
// Shared across every place a `package` object is returned (B1/B2/B3/B4/C1/C2's list/detail
// rows) so the response shape is consistent everywhere, not just where a cover image happens
// to be set: a package with no cover image still gets `coverImageViewUrl: null` rather than
// the field being missing.
async function attachCoverImageViewUrl<T extends { coverImageUrl: string | null }>(pkg: T) {
  return {
    ...pkg,
    coverImageViewUrl: pkg.coverImageUrl
      ? await getPresignedGetUrl(pkg.coverImageUrl, S3_PRESIGN_EXPIRY_SECONDS)
      : null,
  };
}

// Correction to the prior "Package.payoutOptions is a stored, admin-settable array" design
// (see CLAUDE.md's "payout cadence moved back to Category" entry) — payoutCadence is a
// per-CATEGORY property again, so a package's payout options are now DERIVED: the distinct
// set of payoutCadence across whichever categories it currently allocates into, via
// package_allocations. Computed at read time, never stored — automatically stays correct if
// allocations change (B5) or a category's own payoutCadence is edited (A3), no sync needed.
// Exported — investments/service.ts's commit validation (Slice 3, 6.3) reuses this exact
// computation to check a chosen payoutFrequency against the package's real current options,
// rather than a second, potentially-drifting copy of the same logic.
export function distinctPayoutOptions(allocations: { category: { payoutCadence: PayoutFrequency } }[]) {
  return [...new Set(allocations.map((a) => a.category.payoutCadence))];
}

// Exported for the same reason — a package's payout options fetched fresh, given only its id
// (investments/service.ts has no allocations already in hand the way shapePackageDetail does).
export async function getPackagePayoutOptions(packageId: string): Promise<PayoutFrequency[]> {
  const allocations = await prisma.packageAllocation.findMany({
    where: { packageId },
    select: { category: { select: { payoutCadence: true } } },
  });
  return distinctPayoutOptions(allocations);
}

// B1
export async function listPackages(input: ListPackagesQueryInput) {
  const where: Prisma.PackageWhereInput = input.status ? { status: input.status } : {};

  const [rows, total] = await Promise.all([
    prisma.package.findMany({
      where,
      orderBy: { name: "asc" },
      skip: (input.page - 1) * input.pageSize,
      take: input.pageSize,
      select: {
        id: true,
        name: true,
        status: true,
        minInvestment: true,
        roiMin: true,
        roiMax: true,
        tenureYears: true,
        isDynamic: true,
        active: true,
        coverImageUrl: true,
        packageAllocations: { select: { category: { select: { payoutCadence: true } } } },
      },
    }),
    prisma.package.count({ where }),
  ]);

  const items = await Promise.all(
    rows.map(async ({ packageAllocations, ...row }) =>
      attachCoverImageViewUrl({ ...row, payoutOptions: distinctPayoutOptions(packageAllocations) }),
    ),
  );

  return { items, total };
}

// GET /admin/packages/options: every package, any status, by name, with only what a picker shows (packageOptionsResponseSchema).
export async function listPackageOptions() {
  const packages = await prisma.package.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, status: true, isDynamic: true },
  });
  return { packages };
}

// Shared by B2 (admin, any status) and C2 (investor-facing, published-only) — same include
// shape, same response shape (B2/B6/C2 are all documented as identical), just a different
// status gate at the call site.
// `media` (top-level, distinct from `galleries.media` below) is Package's own direct relation
// to PackageMedia — filtered to `isContentMedia: true` (an explicit discriminator column, not
// `galleryId: null` — see CLAUDE.md's "content media discriminator" entry for why the old
// galleryId-null convention was ambiguous and got replaced). This is where rich-text inline
// content images/videos now live (see the Bug 2 fix comment on CONTENT_MEDIA_TITLE_PREFIX
// below) — kept out of `galleries[].media` (so they never show up in gallery UI) and out of
// `packageDocuments` (so they never leak into the investor-facing documents list).
const PACKAGE_CONTENT_INCLUDE = {
  packageAllocations: { include: { category: { select: { id: true, name: true, payoutCadence: true, descriptionHtml: true, coverImageKey: true } } } },
  galleries: { include: { media: true } },
  media: { where: { isContentMedia: true } },
  keyInfo: true,
  resources: true,
  packageDocuments: true,
  sections: true,
  faqs: { orderBy: [{ displayOrder: "asc" }, { id: "asc" }] },
} satisfies Prisma.PackageInclude;

// Bug fix — root-caused live against MinIO (investor-web reported real 403s on package
// content images, confirmed NOT a MinIO/credentials/clock/bucket-policy issue: MinIO's own
// `mc` presign and a fresh call to getPresignedGetUrl for the exact same object both returned
// 200 immediately). The actual cause: admin-web's rich-text editor (TipTap) inserts a content
// image/video as `<img src="<presigned-GET-url-at-upload-time>" ... data-object-key="<raw
// key>">` (and the equivalent `<video src="..." data-object-key="...">`) and that fully-
// resolved presigned URL — X-Amz-Expires=300 baked in as a literal query string — gets
// persisted verbatim into `package_sections.content`. Unlike every other S3 reference in this
// system (media.url, documents.fileUrl, coverImageUrl), which store the RAW object key and get
// a fresh viewUrl computed on every read, this one stored the ALREADY-EXPIRING URL itself — so
// it 403s permanently 5 minutes after the admin uploaded it, for every viewer, forever,
// regardless of caching/clock/credentials.
// Fixed here rather than in admin-web/investor-web: `data-object-key` is already present on
// every such tag (admin-web clearly intended it as a stable reference), so the fix is to do
// exactly what shapePackageDetail already does for media/documents — rewrite `src` to a fresh
// pre-signed URL on every read, using the stable key instead of trusting whatever string is
// stored.
// Originally handled `<img>` only (refreshContentImageUrls) — extended to also cover `<video>`
// after investor-web reported inline video going stale the same way. Rather than hardcode a
// tag-name allowlist (which would need a backend change every time admin-web's editor adds
// another embeddable tag), the pattern matches ANY opening tag carrying `data-object-key`,
// whatever the tag name — confirmed by inspecting real stored content
// (`package_sections.content` for 2 live packages) that admin-web's TipTap editor puts
// `data-object-key` directly on the media tag's own opening tag (`<img ... data-object-key=
// "...">`, `<video ... data-object-key="..."></video>`), never on a nested child. Checked for
// two other gaps explicitly rather than assuming they don't apply: `<source>` — not used
// anywhere in stored content or in this editor's output, `<video>` carries its own `src`
// directly, no `<source>` children exist to refresh; `<audio>` — this system has no audio
// upload path at all (`PACKAGE_MEDIA_ALLOWED_MIME_TYPES`/`PACKAGE_MEDIA_MAX_SIZE_BYTES` in
// `config/constants.ts` only define `gallery_image`/`gallery_video`/`document`/`cover_image`
// kinds, no audio kind), so no audio tag can legitimately appear here. A YouTube embed
// (`<div data-youtube-video=""><iframe src="https://www.youtube.com/embed/...">`) has no
// `data-object-key` attribute at all, so it's naturally never matched — left exactly as
// stored, per the ask. Untouched, same as before: any media tag with no `data-object-key` (an
// admin could legitimately paste an external image/video URL) and every non-richtext
// blockType (their `content` isn't rendered via dangerouslySetInnerHTML on the frontend, so a
// literal `data-object-key` substring there, if any, is inert).
const CONTENT_MEDIA_TAG_PATTERN = /<[a-zA-Z][^>]*\bdata-object-key="[^"]*"[^>]*>/g;
const CONTENT_MEDIA_OBJECT_KEY_PATTERN = /data-object-key="([^"]+)"/;

async function refreshContentMediaUrls(content: string | null): Promise<string | null> {
  if (!content) return content;
  const tags = content.match(CONTENT_MEDIA_TAG_PATTERN);
  if (!tags) return content;

  let result = content;
  for (const tag of tags) {
    const keyMatch = CONTENT_MEDIA_OBJECT_KEY_PATTERN.exec(tag);
    if (!keyMatch) continue;
    const freshUrl = await getPresignedGetUrl(keyMatch[1], S3_PRESIGN_EXPIRY_SECONDS);
    // Match the HTML-entity-encoded `&` the stored markup already uses inside the attribute.
    const rewrittenTag = tag.replace(/src="[^"]*"/, `src="${freshUrl.replace(/&/g, "&amp;")}"`);
    result = result.replace(tag, rewrittenTag);
  }
  return result;
}

// Post-spec addition: media.url/documents.fileUrl are stored as raw S3 object keys (not
// directly usable by a browser against a private bucket) — same problem KYC's C2 admin case
// detail already solved for kyc_documents. Attaches a fresh `viewUrl` (pre-signed GET, same
// S3_PRESIGN_EXPIRY_SECONDS as everywhere else) to each media/document row at RESPONSE time
// only — never stored, never replaces `url`/`fileUrl`, which B6's upsert-by-id round-trip
// still needs as the raw object key.
async function shapePackageDetail(
  pkg: Prisma.PackageGetPayload<{ include: typeof PACKAGE_CONTENT_INCLUDE }>,
) {
  // defaultInvestorSharePct is admin-only (the returns engine's terms): the package row is spread below into an
  // investor-facing response too, so it is taken out here and only getPackage / the write responses add it back.
  const { packageAllocations, galleries, media, keyInfo, resources, packageDocuments, sections, faqs, defaultInvestorSharePct: _adminOnly, ...packageRow } = pkg;

  // payoutOptions is computed from the allocations' categories (see distinctPayoutOptions'
  // comment above); payoutCadence is selected purely to compute it, not to expose per-allocation.
  // Each allocation carries its category's profile (categories/): the description and a fresh cover link.
  const payoutOptions = distinctPayoutOptions(packageAllocations);
  const allocationsOut = await Promise.all(
    packageAllocations.map(async ({ category, ...a }) => ({
      ...a,
      category: {
        id: category.id,
        name: category.name,
        descriptionHtml: category.descriptionHtml,
        coverImageViewUrl: category.coverImageKey ? await getPresignedGetUrl(category.coverImageKey, S3_PRESIGN_EXPIRY_SECONDS) : null,
      },
    })),
  );

  const galleriesWithViewUrls = await Promise.all(
    galleries.map(async (gallery) => ({
      ...gallery,
      media: await Promise.all(
        gallery.media.map(async (m) => ({
          ...m,
          viewUrl: await getPresignedGetUrl(m.url, S3_PRESIGN_EXPIRY_SECONDS),
        })),
      ),
    })),
  );

  const documentsWithViewUrls = await Promise.all(
    packageDocuments.map(async (d) => ({
      ...d,
      viewUrl: await getPresignedGetUrl(d.fileUrl, S3_PRESIGN_EXPIRY_SECONDS),
    })),
  );

  const sectionsWithFreshMedia = await Promise.all(
    sections.map(async (s) => ({ ...s, content: await refreshContentMediaUrls(s.content) })),
  );

  // Bug 2 fix — rich-text inline images/videos (isContentMedia: true PackageMedia rows, see
  // CONTENT_MEDIA_TITLE_PREFIX below) get the same viewUrl treatment as gallery media/
  // documents. Not consumed by the self-heal path (refreshContentMediaUrls resolves inline
  // <img>/<video> tags directly from their data-object-key, independent of any DB row) — this exists
  // so admin-web's editor has somewhere to read a fresh viewUrl back for a just-uploaded
  // content image/video, without that row polluting `documents`.
  const contentMediaWithViewUrls = await Promise.all(
    media.map(async (m) => ({
      ...m,
      viewUrl: await getPresignedGetUrl(m.url, S3_PRESIGN_EXPIRY_SECONDS),
    })),
  );

  return {
    package: { ...(await attachCoverImageViewUrl(packageRow)), payoutOptions, ...(await publishedUpdateStats(pkg.id)) },
    allocations: allocationsOut,
    galleries: galleriesWithViewUrls,
    keyInfo,
    resources,
    documents: documentsWithViewUrls,
    contentMedia: contentMediaWithViewUrls,
    sections: sectionsWithFreshMedia,
    // Field by field: the stored row also carries the package id and timestamps an investor has no use for.
    faqs: faqs.map((f) => ({ id: f.id, question: f.question, answerHtml: f.answerHtml, displayOrder: f.displayOrder })),
  };
}

// What an admin reads back for a package's receiving account: the fields plus the readable country,
// or null when none has been saved. Used only by admin responses — the investor-facing package reads
// below never include it.
function shapeAdminBankDetails(row: Prisma.PackageBankDetailsGetPayload<object> | null) {
  return row ? shapeBankDetails(fieldsFromRow(row)) : null;
}

// B2 — admin detail: the content every reader gets, plus the receiving bank account.
export async function getPackage(id: string) {
  const pkg = await prisma.package.findUnique({
    where: { id },
    include: { ...PACKAGE_CONTENT_INCLUDE, bankDetails: true, roiTiers: true },
  });
  if (!pkg) throw new NotFoundError("Package");

  const { bankDetails, roiTiers, ...content } = pkg;
  const detail = await shapePackageDetail(content);
  return {
    ...detail,
    package: {
      ...detail.package,
      bankDetails: shapeAdminBankDetails(bankDetails),
      defaultInvestorSharePct: pkg.defaultInvestorSharePct.toString(),
      roiTiers: tiersView(roiTiers),
    },
  };
}

// C1 — investor-facing, published packages only, lighter shape (no status/active/admin
// fields). Carries coverImageViewUrl (needed for the list/card thumbnail) but not the raw
// coverImageUrl — see the packageListItemPublicSchema comment in schema.ts.
export async function listPublishedPackages() {
  const rows = await prisma.package.findMany({
    where: { status: "published" },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      subtitle: true,
      roiMin: true,
      roiMax: true,
      minInvestment: true,
      tenureYears: true,
      isDynamic: true,
      coverImageUrl: true,
      packageAllocations: { select: { category: { select: { payoutCadence: true } } } },
    },
  });

  const packages = await Promise.all(
    rows.map(async ({ coverImageUrl, packageAllocations, ...row }) => ({
      ...row,
      payoutOptions: distinctPayoutOptions(packageAllocations),
      coverImageViewUrl: coverImageUrl ? await getPresignedGetUrl(coverImageUrl, S3_PRESIGN_EXPIRY_SECONDS) : null,
    })),
  );

  return { packages };
}

// C2 — investor-facing, same full-content shape as B2/B6, but 404s on anything not
// status=published (draft/archived content must be genuinely inaccessible via a guessed id,
// not just filtered out of C1's list).
export async function getPublishedPackage(id: string) {
  const pkg = await prisma.package.findUnique({
    where: { id },
    include: PACKAGE_CONTENT_INCLUDE,
  });
  if (!pkg || pkg.status !== "published") throw new NotFoundError("Package");

  return shapePackageDetail(pkg);
}

// The investor shape of a package that is NOT live (draft or archived), for a preview link (packages/preview.ts, which has already checked the
// token). A published package is refused here too: previewing it would be the live page.
export async function getPackageDetailForPreview(id: string) {
  const pkg = await prisma.package.findUnique({ where: { id }, include: PACKAGE_CONTENT_INCLUDE });
  if (!pkg || pkg.status === "published") throw new NotFoundError("Package");
  return shapePackageDetail(pkg);
}

// A bank details change has to say who made it (the audit entry and the email both name them).
// Only a caller that passes bankDetails needs to supply one, so this is checked where it's used
// rather than making every package write carry an actor it doesn't need.
function requireActorForBankDetails(actor: ChangeActor | undefined): ChangeActor {
  if (!actor) throw new Error("Saving a package's bank details needs to know who is making the change");
  return actor;
}

// B3 — `actor` is only needed when the request carries bankDetails.
export async function createPackage(input: CreatePackageInput, actor?: ChangeActor) {
  const bankDetailsActor = input.bankDetails ? requireActorForBankDetails(actor) : null;
  // The same terms checks an edit gets, on what this package will have.
  const tiers = input.roiTiers ?? [];
  const range = validateAndDeriveTerms({
    isDynamic: input.isDynamic,
    roiMin: input.roiMin ?? null,
    roiMax: input.roiMax ?? null,
    tiers,
    sentOwnRange: input.roiMin !== undefined || input.roiMax !== undefined,
  });

  const { pkg, notificationIds } = await prisma.$transaction(async (tx) => {
    const pkg = await tx.package.create({
      data: {
        name: input.name,
        subtitle: input.subtitle,
        roiMin: range.roiMin,
        roiMax: range.roiMax,
        ...(input.defaultInvestorSharePct !== undefined ? { defaultInvestorSharePct: input.defaultInvestorSharePct } : {}),
        minInvestment: input.minInvestment,
        // A dynamic package has no fixed tenure at all (the investor picks their own at
        // investment time) — force-clear whatever tenureYears was sent rather than trusting the
        // caller to omit it, so "isDynamic true with a stored tenureYears" can never happen.
        tenureYears: input.isDynamic ? null : input.tenureYears,
        isDynamic: input.isDynamic,
        disclaimerText: sanitizeRichHtmlOrNull(input.disclaimerText),
        status: "draft",
      },
    });
    await replaceRoiTiers(tx, pkg.id, tiers);
    const saved = input.bankDetails && bankDetailsActor
      ? await savePackageBankDetails(tx, pkg, input.bankDetails, bankDetailsActor)
      : null;
    // A package born with terms other than the defaults counts as a change, like a first bank account does.
    const termsNotified = await recordTermsChange(tx, pkg, termsSnapshot({ defaultInvestorSharePct: "70", roiMin: null, roiMax: null }, []), termsSnapshot(pkg, tiers), actor);
    if (actor) await auditLog(tx, { actor: actor.id, action: "package_created", entity: "package", entityId: pkg.id, details: { isDynamic: pkg.isDynamic, status: pkg.status }, ip: actor.ip });
    return { pkg, notificationIds: [...(saved?.notificationIds ?? []), ...termsNotified] };
  });
  await enqueueDispatch(notificationIds);

  // A brand-new package has no allocations yet, so payoutOptions is trivially empty — no
  // query needed (distinctPayoutOptions([]) would be the same, this just skips the round trip).
  const bankDetails = await prisma.packageBankDetails.findUnique({ where: { packageId: pkg.id } });
  return { package: { ...(await attachCoverImageViewUrl(pkg)), payoutOptions: [], bankDetails: shapeAdminBankDetails(bankDetails), roiTiers: tiersView(await prisma.packageRoiTier.findMany({ where: { packageId: pkg.id } })) } };
}

// B4 — always editable regardless of current status (see the assertPublishReady comment
// above). Also doubles as the general-purpose status-change endpoint via the optional
// `status` field: any status is settable from any other status, no workflow restriction.
// B8/B9 (dedicated publish/archive endpoints) still exist for callers that prefer them — kept
// for backward compatibility rather than removed — and share this exact completeness check
// via assertPublishReady so the guard can't drift between the two paths to "published".
export async function updatePackage(id: string, input: UpdatePackageInput, actor?: ChangeActor) {
  const existing = await getPackageOrThrow(id);
  const bankDetailsActor = input.bankDetails ? requireActorForBankDetails(actor) : null;

  // Partial update — validate the "tenureYears required unless isDynamic" invariant against
  // the merged (existing + incoming) state, since this schema only sees what's in this request.
  // Enforced bidirectionally: going dynamic force-clears any stored/incoming tenureYears (the
  // schema has no way for a caller to send an explicit null, so this is the only way a fixed
  // tenure actually gets cleared — see CLAUDE.md's "dynamic tenure" gotcha) rather than just
  // requiring one when going non-dynamic.
  const isDynamic = input.isDynamic ?? existing.isDynamic;
  const requestedTenureYears = input.tenureYears !== undefined ? input.tenureYears : existing.tenureYears;
  const tenureYears = isDynamic ? null : requestedTenureYears;
  if (!isDynamic && tenureYears == null) {
    throw new BadRequestError("tenureYears is required unless isDynamic is true");
  }

  // Return terms: judged on the state the save would leave (the stored values merged with the request's), never
  // on the request alone - a request that sends only one end of the range is held to the stored other end.
  const storedTiers = await prisma.packageRoiTier.findMany({ where: { packageId: id } });
  const tiersAfter = !isDynamic ? [] : input.roiTiers !== undefined ? input.roiTiers : tiersView(storedTiers);
  const sentOwnRange = input.roiMin !== undefined || input.roiMax !== undefined;
  const range = validateAndDeriveTerms({
    isDynamic,
    roiMin: input.roiMin ?? existing.roiMin,
    roiMax: input.roiMax ?? existing.roiMax,
    tiers: tiersAfter,
    sentOwnRange,
  });
  const termsBefore = termsSnapshot(existing, storedTiers);

  if (input.status === "published") {
    await assertPublishReady(id, {
      disclaimerText: input.disclaimerText === undefined ? undefined : sanitizeRichHtml(input.disclaimerText),
      bankDetails: input.bankDetails,
      terms: { isDynamic, roiMin: range.roiMin, roiMax: range.roiMax, tiers: tiersAfter },
    });
  }

  const { pkg, notificationIds } = await prisma.$transaction(async (tx) => {
    const pkg = await tx.package.update({
      where: { id },
      data: {
        name: input.name,
        subtitle: input.subtitle,
        roiMin: range.roiMin,
        roiMax: range.roiMax,
        ...(input.defaultInvestorSharePct !== undefined ? { defaultInvestorSharePct: input.defaultInvestorSharePct } : {}),
        minInvestment: input.minInvestment,
        tenureYears,
        isDynamic: input.isDynamic,
        active: input.active,
        status: input.status,
        disclaimerText: sanitizeRichHtmlOrNull(input.disclaimerText),
      },
    });
    // Written with the rest of the update, so a package never ends up renamed or published with an
    // account that failed to save (or the reverse), and the audit entry and email exist only if it did.
    if (input.roiTiers !== undefined || !isDynamic) await replaceRoiTiers(tx, id, tiersAfter);
    const saved = input.bankDetails && bankDetailsActor
      ? await savePackageBankDetails(tx, pkg, input.bankDetails, bankDetailsActor)
      : null;
    const termsAfter: TermsSnapshot = termsSnapshot(pkg, tiersAfter);
    const termsNotified = await recordTermsChange(tx, pkg, termsBefore, termsAfter, actor);
    // The version history: asking for "published" is a publish (the one function both routes share); any other save of a package that is live
    // records what changed in what investors see (nothing is recorded when it did not).
    if (input.status === "published") await afterPackagePublished(tx, id, actor?.id);
    else if (pkg.status === "published") await recordPackageVersion(tx, id, "content_save", actor?.id);
    if (actor) {
      // Which settings the request carried, never their values (the bank account and return terms have their own, more careful entries).
      await auditLog(tx, { actor: actor.id, action: "package_updated", entity: "package", entityId: id, details: { fields: Object.keys(input), statusFrom: existing.status, statusTo: pkg.status }, ip: actor.ip });
      if (pkg.status !== existing.status && (pkg.status === "published" || pkg.status === "archived")) {
        await auditLog(tx, { actor: actor.id, action: pkg.status === "published" ? "package_published" : "package_archived", entity: "package", entityId: id, details: { statusFrom: existing.status }, ip: actor.ip });
      }
    }
    return { pkg, notificationIds: [...(saved?.notificationIds ?? []), ...termsNotified] };
  });
  await enqueueDispatch(notificationIds);

  // B4 never touches allocations, so recompute payoutOptions from whatever they currently are
  // rather than assuming they're unchanged from before this call.
  const [allocations, bankDetails] = await Promise.all([
    prisma.packageAllocation.findMany({
      where: { packageId: id },
      select: { category: { select: { payoutCadence: true } } },
    }),
    prisma.packageBankDetails.findUnique({ where: { packageId: id } }),
  ]);
  return {
    package: {
      ...(await attachCoverImageViewUrl(pkg)),
      payoutOptions: distinctPayoutOptions(allocations),
      bankDetails: shapeAdminBankDetails(bankDetails),
      roiTiers: tiersView(await prisma.packageRoiTier.findMany({ where: { packageId: id } })),
    },
  };
}

// B5 — full replace (deleteMany + createMany) is safe here: package_allocations has no id
// column of its own (composite PK of packageId+categoryId) and nothing else references a row
// by id, unlike Slice 1's director/UBO rows which needed id-reconciliation because
// kyc_documents.owner_id pointed at them.
export async function setAllocations(id: string, input: SetAllocationsInput, actor?: ChangeActor) {
  const existing = await getPackageOrThrow(id);

  const categoryIds = input.allocations.map((a) => a.categoryId);
  const foundCategories = await prisma.category.findMany({ where: { id: { in: categoryIds } } });
  const foundIds = new Set(foundCategories.map((c) => c.id));
  const unknownIds = categoryIds.filter((cid) => !foundIds.has(cid));
  if (unknownIds.length) {
    throw new NotFoundError(`Category (${unknownIds.join(", ")})`);
  }

  await prisma.$transaction(async (tx) => {
    await tx.packageAllocation.deleteMany({ where: { packageId: id } });
    await tx.packageAllocation.createMany({
      data: input.allocations.map((a) => ({
        packageId: id,
        categoryId: a.categoryId,
        weight: a.weight,
      })),
    });
    if (existing.status === "published") await recordPackageVersion(tx, id, "content_save", actor?.id);
    if (actor) {
      await auditLog(tx, { actor: actor.id, action: "package_allocations_set", entity: "package", entityId: id, details: { allocations: input.allocations.map((a) => ({ categoryId: a.categoryId, weight: String(a.weight) })) }, ip: actor.ip });
    }
  });

  const allocations = await prisma.packageAllocation.findMany({
    where: { packageId: id },
    include: { category: { select: { name: true } } },
  });

  return { allocations };
}

// B6 — shared upsert-by-id reconciliation, used for all 6 content collections (galleries,
// media, keyInfo, resources, documents, sections). Every one of them shares the identical
// id-reconciliation shape (KYC's director/UBO id-reconciliation is the direct precedent):
//   - id present + belongs to THIS package -> update in place.
//   - id present + doesn't exist anywhere in the DB -> create using that id (client-generated
//     UUID). This is what lets a client create a brand-new gallery and a brand-new media row
//     pointing at it in the SAME request: it mints the gallery's id itself and reuses it as
//     media.galleryId, rather than needing two round trips (create gallery, then attach
//     media once the server hands back a generated id). Not spelled out in the build spec —
//     flagged as a deliberate judgment call to close that gap.
//   - id present + belongs to a DIFFERENT package -> reject the whole request (anti-IDOR,
//     same discipline as Slice 1's owner checks).
//   - id absent -> create with a server-generated id.
//   - any existing row for this package whose id isn't present in the incoming array is
//     deleted (the array is the full desired state for that collection, once the collection's
//     key is present in the request at all — see upsertContent's per-key "untouched vs
//     cleared" handling below).
// `delegate` is intentionally loosely typed (`any`) — the six Prisma delegates have genuinely
// different generated types and a fully generic wrapper isn't worth fighting the type system
// for what's otherwise identical logic.
// `extraWhere` (Bug 2 fix) — narrows which existing rows count as "this collection", beyond
// just packageId. Needed because content-media items (see CONTENT_MEDIA_TITLE_PREFIX below)
// share the same `packageMedia` delegate/table as gallery-attached media, but are a logically
// separate collection, distinguished by the explicit `isContentMedia` column. Without this,
// reconciling one collection would treat the other's rows as stale and delete them.
// `deleteMissing` (default true, data-loss bug fix below) — the "any existing row not present
// in the incoming array gets deleted" rule ONLY holds when the incoming array is actually a
// full snapshot of the collection, which every caller except content-media guarantees (the
// client always resends every gallery/media/keyInfo/resource/document/section row on every
// save). Content-media items are sourced from `documents[]`'s marker-prefixed entries, and a
// content-media row is NEVER echoed back into `documents[]` again after its first save — it
// only ever appears afterward in the separate read-only `contentMedia` response array (see
// shapePackageDetail). That means `documents[]` is never a full snapshot of existing
// content-media rows, so treating "missing from this request" as "delete it" silently wiped
// out every other already-existing content-media row on the very next unrelated `documents[]`
// write (e.g. uploading one new content image, or editing an ordinary PDF document) —
// reproduced live: a package's 3 pre-existing content-media rows were deleted by a completely
// unrelated document upload in the same session. Passing `deleteMissing: false` for that one
// call makes this collection create/update-only: nothing currently exercises removing a
// content-media row through this endpoint (per the marker-prefix convention's own design —
// it's an ADD-only workaround for having no dedicated inline-media endpoint), so never
// deleting by omission is strictly safer than the alternative of guessing which omissions were
// intentional.
async function reconcileCollection<T extends { id?: string }>(
  delegate: any,
  packageId: string,
  items: T[],
  toData: (item: T) => Record<string, unknown>,
  extraWhere?: Record<string, unknown>,
  deleteMissing = true,
): Promise<Set<string>> {
  const existing: { id: string }[] = await delegate.findMany({
    where: { packageId, ...extraWhere },
    select: { id: true },
  });
  const existingIds = new Set(existing.map((r) => r.id));

  const incomingIdsGiven = items.filter((i) => i.id).map((i) => i.id as string);
  const idsNotInThisPackage = incomingIdsGiven.filter((rid) => !existingIds.has(rid));

  if (idsNotInThisPackage.length) {
    const foundElsewhere: { id: string }[] = await delegate.findMany({
      where: { id: { in: idsNotInThisPackage } },
      select: { id: true },
    });
    if (foundElsewhere.length) {
      throw new BadRequestError(
        `id(s) do not belong to this package: ${foundElsewhere.map((r) => r.id).join(", ")}`,
      );
    }
  }

  const finalIds = new Set<string>();
  for (const item of items) {
    const data = toData(item);
    if (item.id && existingIds.has(item.id)) {
      await delegate.update({ where: { id: item.id }, data });
      finalIds.add(item.id);
    } else if (item.id) {
      await delegate.create({ data: { id: item.id, packageId, ...data } });
      finalIds.add(item.id);
    } else {
      const created = await delegate.create({ data: { packageId, ...data } });
      finalIds.add(created.id);
    }
  }

  if (deleteMissing) {
    const toDelete = [...existingIds].filter((rid) => !finalIds.has(rid));
    if (toDelete.length) {
      await delegate.deleteMany({ where: { id: { in: toDelete } } });
    }
  }

  return finalIds;
}

// B6 — a top-level key OMITTED from the request leaves that collection untouched; an
// explicit `[]` clears it. This lets an admin add e.g. just one new section without having to
// resend every gallery/media/keyInfo/resource/document row on every save. Always editable
// regardless of current status (see the assertPublishReady comment above) — B6 used to share
// B4/B5's assertEditable guard; not explicitly named in the status-workflow-removal request,
// but leaving content edits blocked on published packages while base fields/allocations
// became unrestricted would contradict "any package can be edited at any time regardless of
// status," so this was extended here too as a deliberate judgment call.
export async function upsertContent(id: string, input: UpsertContentInput, actor?: ChangeActor) {
  const existing = await getPackageOrThrow(id);

  // FAQ answers are sanitised once, here. Sanitising can empty one that was only markup (a script), which the DB would refuse: say so as a 422 instead.
  const faqs = input.faqs?.map((f, index) => {
    const answerHtml = sanitizeRichHtml(f.answerHtml);
    if (isRichTextEffectivelyEmpty(answerHtml)) throw new ValidationError({ formErrors: [], fieldErrors: { faqs: [`Answer ${index + 1} cannot be empty`] } });
    return { ...f, answerHtml, displayOrder: f.displayOrder ?? index };
  });

  if (input.galleries !== undefined) {
    const categoryIds = [...new Set(input.galleries.map((g) => g.categoryId).filter((c): c is string => !!c))];
    if (categoryIds.length) {
      const found = await prisma.category.findMany({ where: { id: { in: categoryIds } } });
      const foundIds = new Set(found.map((c) => c.id));
      const unknown = categoryIds.filter((cid) => !foundIds.has(cid));
      if (unknown.length) throw new NotFoundError(`Category (${unknown.join(", ")})`);
    }
  }

  await prisma.$transaction(async (tx) => {
    let finalGalleryIds: Set<string>;
    if (input.galleries !== undefined) {
      finalGalleryIds = await reconcileCollection(tx.packageGallery, id, input.galleries, (g) => ({
        categoryId: g.categoryId ?? null,
        title: g.title ?? null,
        displayOrder: g.displayOrder ?? null,
      }));
    } else {
      const existing = await tx.packageGallery.findMany({ where: { packageId: id }, select: { id: true } });
      finalGalleryIds = new Set(existing.map((r) => r.id));
    }

    if (input.media !== undefined) {
      const unknownGalleryIds = [
        ...new Set(
          input.media
            .filter((m) => m.galleryId)
            .map((m) => m.galleryId as string)
            .filter((gid) => !finalGalleryIds.has(gid)),
        ),
      ];
      if (unknownGalleryIds.length) {
        throw new BadRequestError(`media references unknown/removed galleryId(s): ${unknownGalleryIds.join(", ")}`);
      }
      // Scoped to isContentMedia: false — see reconcileCollection's `extraWhere` param
      // comment. `packageMedia` is shared by two logically distinct collections (this one,
      // and content-media below); without this scope, this reconciliation's "existing rows"
      // lookup would also see (and delete) content-media rows. Explicitly stamping
      // `isContentMedia: false` on every item this collection writes (rather than inferring
      // it from `galleryId`) is what makes a genuinely gallery-less `media[]` item
      // (galleryId omitted — schema-legal, though never actually exercised) safely
      // re-savable: its scoped "existing" lookup now finds it by the same explicit flag every
      // time, instead of colliding with the content-media collection the way an inferred
      // `galleryId === null` check used to (see CLAUDE.md's "content media discriminator"
      // entry for the resolved edge case).
      await reconcileCollection(
        tx.packageMedia,
        id,
        input.media,
        (m) => ({
          galleryId: m.galleryId ?? null,
          isContentMedia: false,
          type: m.type,
          url: m.url,
          fileName: m.fileName ?? null,
          caption: m.caption ?? null,
          displayOrder: m.displayOrder ?? null,
        }),
        { isContentMedia: false },
      );
    }

    if (input.keyInfo !== undefined) {
      await reconcileCollection(tx.packageKeyInfo, id, input.keyInfo, (k) => ({
        label: k.label,
        value: k.value,
        displayOrder: k.displayOrder ?? null,
      }));
    }

    if (input.resources !== undefined) {
      await reconcileCollection(tx.packageResource, id, input.resources, (r) => ({
        label: r.label,
        url: r.url,
      }));
    }

    if (input.documents !== undefined) {
      // Bug 2 fix — split the incoming array: marker-titled items (admin-web's rich-text
      // inline-upload convention, see CONTENT_MEDIA_TITLE_PREFIX above) never become
      // `package_documents` rows; they're reconciled against `packageMedia` instead
      // (`isContentMedia: true`, `galleryId` always null), scoped so this doesn't touch
      // gallery-attached media (see reconcileCollection's `extraWhere` param).
      const realDocuments = input.documents.filter((d) => contentMediaKindFromTitle(d.title) === null);
      const contentMediaItems = input.documents.filter((d) => contentMediaKindFromTitle(d.title) !== null);

      await reconcileCollection(tx.packageDocument, id, realDocuments, (d) => ({
        title: d.title,
        fileUrl: d.fileUrl,
        fileName: d.fileName ?? null,
        displayOrder: d.displayOrder ?? null,
      }));

      // deleteMissing: false — data-loss bug fix, see reconcileCollection's `deleteMissing`
      // doc comment above. `documents[]` is never a full snapshot of existing content-media
      // rows (a saved row is never echoed back into it), so deleting whatever's "missing"
      // from THIS request wiped out every other package's already-existing content-media row
      // on every unrelated document/content-image save. Create/update-only instead.
      await reconcileCollection(
        tx.packageMedia,
        id,
        contentMediaItems,
        (d) => {
          const kind = contentMediaKindFromTitle(d.title) as "image" | "video";
          return {
            galleryId: null,
            isContentMedia: true,
            type: kind,
            url: d.fileUrl,
            fileName: d.fileName ?? d.title.slice(CONTENT_MEDIA_TITLE_PREFIX[kind].length),
            caption: null,
            displayOrder: d.displayOrder ?? null,
          };
        },
        { isContentMedia: true },
        false,
      );
    }

    if (input.sections !== undefined) {
      // Callout/metrics content blocks: `content`/`blockData` are mutually exclusive per row —
      // whichever of the two this section's blockType doesn't use is explicitly reset to null
      // rather than left stale, so a section that changes blockType (e.g. richtext -> callout)
      // never carries leftover data from its previous shape. Each B6 item is always the FULL
      // desired state for that row (same principle as every other collection here) — there is
      // no partial-patch mode, so switching back (callout -> richtext) requires the caller to
      // resend real `content`; the callout payload is not preserved across that switch.
      await reconcileCollection(tx.packageSection, id, input.sections, (s) => {
        const base = {
          heading: s.heading ?? null,
          blockType: s.blockType,
          displayOrder: s.displayOrder ?? null,
        };
        switch (s.blockType) {
          case "callout":
          case "metrics":
            return { ...base, content: null, blockData: s.content };
          default:
            // richtext and table are HTML: sanitized here, once, whatever the client sent.
            return { ...base, content: s.content ? sanitizeRichHtml(s.content) : null, blockData: null };
        }
      });
    }

    if (faqs !== undefined) {
      await reconcileCollection(tx.packageFaq, id, faqs, (f) => ({ question: f.question, answerHtml: f.answerHtml, displayOrder: f.displayOrder }));
    }

    // coverImageUrl: omitted key -> untouched, explicit null -> clear, string -> set. See the
    // schema.ts comment on upsertContentSchema for why this scalar field needs its own
    // presence check instead of the array collections' omitted-vs-[] convention.
    if (input.coverImageUrl !== undefined) {
      await tx.package.update({ where: { id }, data: { coverImageUrl: input.coverImageUrl } });
    }
    // A save of a live package's content is a new version of what investors see (unless it left it as it was).
    if (existing.status === "published") await recordPackageVersion(tx, id, "content_save", actor?.id);
    if (actor) await auditLog(tx, { actor: actor.id, action: "package_content_changed", entity: "package", entityId: id, details: { collections: Object.keys(input) }, ip: actor.ip });
  });

  return getPackage(id);
}

// B7 — separate presign from documents/service.ts's KYC one: different mime allowlist
// (includes video), different size limits, no KYC owner-type fields. Reuses lib/s3.ts's
// client/helpers rather than duplicating the S3Client setup.
export async function presignPackageUpload(id: string, input: PackagePresignInput) {
  await getPackageOrThrow(id);

  const maxSize = PACKAGE_MEDIA_MAX_SIZE_BYTES[input.kind];
  if (input.sizeBytes > maxSize) {
    throw new BadRequestError("File exceeds maximum allowed size for this kind");
  }
  const allowedMimes = PACKAGE_MEDIA_ALLOWED_MIME_TYPES[input.kind];
  if (!allowedMimes.includes(input.mimeType)) {
    throw new BadRequestError("Unsupported file type for this kind");
  }

  const safeName = safeKeyFileName(input.fileName);
  const objectKey = `packages/${id}/${input.kind}/${randomUUID()}-${safeName}`;

  const uploadUrl = await getPresignedPutUrl(objectKey, input.mimeType, S3_PRESIGN_EXPIRY_SECONDS);

  return { uploadUrl, objectKey, expiresIn: S3_PRESIGN_EXPIRY_SECONDS };
}

// B8 — settable from any current status (draft/published/archived), not draft-only. Still
// runs the completeness check (assertPublishReady) since that's a data-integrity guard, not a
// workflow-control one — it fires on every attempt to reach "published", including one that's
// already published (re-affirms the same completeness requirement, harmless no-op otherwise).
export async function publishPackage(id: string, _input: PublishPackageInput, actor?: ChangeActor) {
  const before = await getPackageOrThrow(id);
  await assertPublishReady(id);

  const updated = await prisma.$transaction(async (tx) => {
    const updated = await tx.package.update({ where: { id }, data: { status: "published" } });
    await afterPackagePublished(tx, id, actor?.id);
    if (actor) await auditLog(tx, { actor: actor.id, action: "package_published", entity: "package", entityId: id, details: { statusFrom: before.status }, ip: actor.ip });
    return updated;
  });
  return { status: updated.status };
}

// B9 — settable from any current status, not published-only. No completeness check —
// archiving has no data-integrity requirement, unlike publishing.
export async function archivePackage(id: string, actor?: ChangeActor) {
  const before = await getPackageOrThrow(id);

  const updated = await prisma.$transaction(async (tx) => {
    const updated = await tx.package.update({ where: { id }, data: { status: "archived" } });
    if (actor) await auditLog(tx, { actor: actor.id, action: "package_archived", entity: "package", entityId: id, details: { statusFrom: before.status }, ip: actor.ip });
    return updated;
  });
  return { status: updated.status };
}
