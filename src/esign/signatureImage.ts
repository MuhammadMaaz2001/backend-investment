/**
 * Renders a TYPED signature's stored preview image (UserSignature.imageUrl) as a small SVG —
 * see CLAUDE.md's "typed signature rendering" note for why SVG rather than a rasterized PNG:
 * it needs no font-rendering/canvas dependency (this environment has no image-rendering
 * toolchain available, and a native-binary canvas library is a bigger dependency than this
 * warrants), it's a real, universally-viewable image format, and it's fully deterministic
 * pure-string generation — no risk of missing system fonts producing blank/tofu output.
 *
 * This SVG is a DISPLAY/reuse artifact only. The actual mark stamped onto the signed PDF for a
 * typed signature is vector text drawn directly by pdf-lib (see pdf.ts's drawSignature) using
 * the raw typedText — not this image.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderTypedSignatureSvg(text: string): string {
  const safe = escapeXml(text.trim());
  const width = Math.max(240, safe.length * 16);
  const height = 80;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<text x="12" y="${height - 24}" font-family="'Brush Script MT', 'Segoe Script', cursive" font-size="34" font-style="italic" fill="#1a1a2e">${safe}</text>`,
    `</svg>`,
  ].join("");
}
