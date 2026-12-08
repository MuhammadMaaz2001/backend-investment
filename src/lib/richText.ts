// Shared helpers for admin-authored rich-text HTML fields that have their own rules on top of
// the content-sections editor (currently: packages.disclaimerText — see CLAUDE.md's "rich text
// for the package disclaimer" entry), admin-authored HTML is sanitized on WRITE by lib/sanitizeRichHtml.ts; this module only measures/validates what
// gets stored.

import sanitizeHtml from "sanitize-html";
import type { z } from "zod";
import { DISCLAIMER_MAX_HTML_CHARS, DISCLAIMER_MAX_VISIBLE_CHARS } from "../config/constants";

// Images and video are disallowed in the disclaimer specifically (content sections still allow
// them) — <picture>/<source>/<track> are included since they're only ever children/wrappers of
// <img>/<video> and would otherwise let the same media through under a different tag name.
const DISALLOWED_MEDIA_TAG_PATTERN = /<\s*\/?\s*(img|video|source|picture|track)\b/i;

export function containsDisallowedMedia(html: string): boolean {
  return DISALLOWED_MEDIA_TAG_PATTERN.test(html);
}

// For fields that carry no media at all (FAQ answers, update bodies): the disclaimer's check plus an embedded frame (a YouTube iframe is
// allowed in content sections by the sanitizer, so the sanitizer alone would let it through).
export function containsEmbeddedMedia(html: string): boolean {
  return containsDisallowedMedia(html) || /<\s*iframe\b/i.test(html);
}

// Strips tags and decodes the handful of entities a WYSIWYG editor's own output actually uses,
// to measure/detect the VISIBLE content of a rich-text field rather than counting markup itself
// against a length budget, or treating "<p></p>" as non-empty. Not a general HTML-to-text
// converter — just enough for sizing and emptiness checks on editor-produced HTML.
function stripHtmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// The length rules of a legal disclaimer, shared by the package's and the pooling one: a ceiling on the stored HTML, then the
// author-facing limit on visible text, whose message names that limit.
export function withDisclaimerLengthLimits(schema: z.ZodString) {
  const visible = DISCLAIMER_MAX_VISIBLE_CHARS.toLocaleString("en-US");
  return schema
    .max(DISCLAIMER_MAX_HTML_CHARS, `This disclaimer is too large. It can hold up to ${visible} characters of text.`)
    .refine((html) => richTextVisibleLength(html) <= DISCLAIMER_MAX_VISIBLE_CHARS, {
      message: `Disclaimer text must be ${visible} characters or fewer`,
    });
}

export function richTextVisibleLength(html: string): number {
  return stripHtmlToText(html).length;
}

// True for "", null/undefined-coerced-to-"", and markup-only content like "<p></p>" or
// "<p>&nbsp;</p>" — the HTML analog of the plain-text `!text?.trim()` check used elsewhere in
// this codebase.
export function isRichTextEffectivelyEmpty(html: string | null | undefined): boolean {
  return stripHtmlToText(html ?? "").length === 0;
}
