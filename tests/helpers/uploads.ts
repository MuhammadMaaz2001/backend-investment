import { putObject } from "../../src/lib/s3";

// Smallest files that begin like the real thing, for tests that register an upload (the server now checks what is stored).
export const PDF_BYTES = () => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 0x20)]);
export const JPEG_BYTES = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 0x20)]);
export const PNG_BYTES = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 0x20)]);
export const WEBP_BYTES = () => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0xcc, 0x00, 0x00, 0x00]), Buffer.from("WEBPVP8 "), Buffer.alloc(200, 0x20)]);

/** Stores a valid file of that type at a key the API handed out. */
export async function storeSample(key: string, mimeType: "application/pdf" | "image/jpeg" | "image/png"): Promise<void> {
  const body = mimeType === "application/pdf" ? PDF_BYTES() : mimeType === "image/jpeg" ? JPEG_BYTES() : PNG_BYTES();
  await putObject(key, body, mimeType);
}
