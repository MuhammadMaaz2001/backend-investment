import sanitizeHtml from "sanitize-html";

// Sanitizing admin-authored HTML on WRITE (package content sections and the disclaimer). The frontends still sanitize with
// DOMPurify when they render; this is the second layer, so a stored value is safe even to a client that forgets to.
//
// The allowlist is what admin-web's TipTap editor can produce (StarterKit, Image and video carrying data-object-key, the
// TextStyle/FontFamily/FontSize spans, Table, YouTube embed) and what investor-web's DOMPurify profile (src/lib/sanitizeHtml.ts
// there) keeps: the same tags, and style limited to font-size, font-family and width, with the same dangerous-value checks.
// Anything else - script, event-handler attributes, javascript: links, other iframes - is dropped.

const YOUTUBE_EMBED = /^https:\/\/(www\.youtube\.com|www\.youtube-nocookie\.com)\/embed\//;
const NO_DANGEROUS_CSS = /^(?!.*(?:url\s*\(|expression\s*\(|javascript:|@import))[^<>;]+$/i;

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "hr", "div", "span", "blockquote", "pre", "code",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "strong", "b", "em", "i", "u", "s", "strike", "del", "sub", "sup", "mark",
    "ul", "ol", "li",
    "a", "img", "video", "iframe",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "colgroup", "col", "caption",
  ],
  allowedAttributes: {
    "*": ["class", "style", "data-*"],
    a: ["href", "target", "rel", "title"],
    img: ["src", "alt", "title", "width", "height"],
    video: ["src", "controls", "width", "height", "poster", "preload", "loop", "muted", "playsinline"],
    iframe: ["src", "width", "height", "allow", "allowfullscreen", "frameborder"],
    th: ["colspan", "rowspan", "colwidth"],
    td: ["colspan", "rowspan", "colwidth"],
    col: ["span", "width"],
    ol: ["start", "type"],
  },
  allowedStyles: {
    "*": {
      "font-size": [NO_DANGEROUS_CSS],
      "font-family": [NO_DANGEROUS_CSS],
      width: [/^\d+(\.\d+)?(px|%|em|rem)$/],
    },
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https"], video: ["http", "https"], iframe: ["https"] },
  allowProtocolRelative: false,
  allowedIframeHostnames: ["www.youtube.com", "www.youtube-nocookie.com"],
  transformTags: {
    a: (tagName, attribs) => (attribs.target === "_blank" ? { tagName, attribs: { ...attribs, rel: "noopener noreferrer" } } : { tagName, attribs }),
  },
  // A YouTube iframe must point at the embed path, not any other page on those hosts.
  exclusiveFilter: (frame) => frame.tag === "iframe" && !YOUTUBE_EMBED.test(frame.attribs.src ?? ""),
};

/** Sanitizes HTML an admin authored before it is stored. Idempotent: sanitizing its own output changes nothing. */
export function sanitizeRichHtml(html: string): string {
  return sanitizeHtml(html, OPTIONS);
}

export function sanitizeRichHtmlOrNull(html: string | null | undefined): string | null | undefined {
  return html == null ? html : sanitizeRichHtml(html);
}
