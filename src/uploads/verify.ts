import { BadRequestError } from "../errors/AppError";
import { deleteObject, getObjectHead, headObject } from "../lib/s3";
import { logger } from "../lib/logger";

/**
 * What a file turns out to be, checked on the server when an upload is registered. A presigned URL only signs the
 * content type, so size, real type and content are not enforced by S3: this reads them back from the stored object and
 * deletes anything that does not match, so a refused upload leaves nothing behind.
 */
export interface UploadRules {
  allowedMimeTypes: readonly string[];
  maxBytes: number;
}

// How the formats we accept as documents and images begin: every run of bytes must be at its offset (WebP's bytes 4-7 are the
// file's size, so it has two). Other allowed types (video, Office...) get the size and content-type check only. HEAD_BYTES must
// reach the end of the longest signature.
const SIGNATURES: Record<string, { at: number; bytes: Buffer }[]> = {
  "application/pdf": [{ at: 0, bytes: Buffer.from("%PDF-", "latin1") }],
  "image/jpeg": [{ at: 0, bytes: Buffer.from([0xff, 0xd8, 0xff]) }],
  "image/png": [{ at: 0, bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }],
  "image/webp": [
    { at: 0, bytes: Buffer.from("RIFF", "latin1") },
    { at: 8, bytes: Buffer.from("WEBP", "latin1") },
  ],
};
const HEAD_BYTES = 16;

/** Whether `head` begins like a file of `mimeType`. A type with no known signature passes. */
export function matchesMagicBytes(mimeType: string, head: Buffer): boolean {
  const signature = SIGNATURES[mimeType];
  if (!signature) return true;
  return signature.every(({ at, bytes }) => head.subarray(at, at + bytes.length).equals(bytes));
}

/**
 * A key a person sent us, before it is used: refuses path tricks. Keys we mint ourselves never contain these, so a key that does
 * was made up. Throws a plain 400 either way.
 */
export function assertSafeObjectKey(key: string): void {
  // eslint-disable-next-line no-control-regex
  if (typeof key !== "string" || key.length === 0 || key.length > 1024 || key.includes("..") || key.includes("\\") || /[\u0000-\u001f\u007f]/.test(key) || key.startsWith("/")) {
    throw new BadRequestError("Invalid object key");
  }
}

/**
 * The file-name part of an object key we mint from a name a person typed: only letters, digits, dot, dash and underscore, and never two dots
 * in a row. `assertSafeObjectKey` refuses a key containing ".." as a path trick, so a name like "scan..pdf" must not mint one, or the upload
 * would be refused at registration with no way for the person to see why.
 */
export function safeKeyFileName(fileName: string, maxLength = 120): string {
  return fileName.replace(/[^a-zA-Z0-9.\-_]/g, "_").replace(/\.{2,}/g, ".").slice(0, maxLength);
}

/** Key must be safe AND sit under `prefix` (the folder this caller's uploads are minted in). */
export function assertKeyUnder(key: string, prefix: string): void {
  assertSafeObjectKey(key);
  if (!key.startsWith(prefix)) throw new BadRequestError("Invalid object key");
}

// Where a malware scanner plugs in. None is installed yet: with no scanner every file passes this step. A scanner is given the
// stored object's key and its first bytes and answers; "infected" deletes the upload and refuses it, "unavailable" refuses
// it without deleting (the scan can be retried).
export type ScanVerdict = "clean" | "infected" | "unavailable";
export interface MalwareScanner {
  scan(input: { key: string; contentType: string; sizeBytes: number; head: Buffer }): Promise<ScanVerdict>;
}
let scanner: MalwareScanner | null = null;
export function setMalwareScanner(next: MalwareScanner | null): void {
  scanner = next;
}

async function discard(key: string): Promise<void> {
  try {
    await deleteObject(key);
  } catch (err) {
    logger.error({ kind: err instanceof Error ? err.name : "unknown" }, "[uploads] could not delete a refused upload");
  }
}

/**
 * Checks the stored object: it exists, is no bigger than allowed, carries an allowed content type, begins like that type, and
 * passes the malware hook. Anything else is deleted and refused. Returns what was found.
 */
export async function verifyUploadedObject(key: string, rules: UploadRules): Promise<{ contentType: string; sizeBytes: number }> {
  assertSafeObjectKey(key);
  const head = await headObject(key);
  if (!head) throw new BadRequestError("That upload was not found. Please upload the file again.");

  const contentType = (head.contentType ?? "").split(";")[0].trim().toLowerCase();
  if (head.sizeBytes === 0) {
    await discard(key);
    throw new BadRequestError("That file is empty.");
  }
  if (head.sizeBytes > rules.maxBytes) {
    await discard(key);
    throw new BadRequestError("That file is too large.");
  }
  if (!rules.allowedMimeTypes.includes(contentType)) {
    await discard(key);
    throw new BadRequestError("That file type is not allowed.");
  }
  const first = await getObjectHead(key, HEAD_BYTES);
  if (!matchesMagicBytes(contentType, first)) {
    await discard(key);
    throw new BadRequestError("That file's contents do not match its type.");
  }
  if (scanner) {
    const verdict = await scanner.scan({ key, contentType, sizeBytes: head.sizeBytes, head: first });
    if (verdict === "infected") {
      await discard(key);
      throw new BadRequestError("That file was refused by the security scan.");
    }
    if (verdict === "unavailable") throw new BadRequestError("The file could not be checked right now. Please try again shortly.");
  }
  return { contentType, sizeBytes: head.sizeBytes };
}
