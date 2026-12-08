import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Readable } from "stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env";

// Local MinIO (S3_ENDPOINT set): path-style addressing, which it needs (virtual-hosted-style bucket URLs don't resolve against
// it), and the static keys from the environment. AWS S3 (no S3_ENDPOINT): the regional endpoint, virtual-hosted style, and the
// SDK's default credential chain — on EC2 the instance role, so no key is kept in the environment (config/env.ts). Presigned
// URLs then name https://<bucket>.s3.<region>.amazonaws.com, the origin the portals' CSP allows (their STORAGE_ORIGINS).
//
// requestChecksumCalculation/responseChecksumValidation: "WHEN_REQUIRED" (default in current
// @aws-sdk/client-s3 is "WHEN_SUPPORTED") — the SDK's newer default sends flexible-checksum
// headers (x-amz-sdk-checksum-algorithm / x-amz-checksum-*) on every S3 request, which MinIO's
// S3-API implementation doesn't support and rejects with a 501 NotImplemented. "WHEN_REQUIRED"
// restores the pre-flexible-checksum behavior (only send/validate a checksum when an
// operation actually requires one), which is what MinIO (and LocalStack, for that matter)
// expects. Confirmed both options exist in the installed @aws-sdk/client-s3 version
// (package.json pins ^3.1119.0) before adding this — not assumed from unrelated SDK docs.
export const s3 = new S3Client({
  region: env.AWS_REGION,
  ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : { forcePathStyle: false }),
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  ...(env.S3_STATIC_CREDENTIALS ? { credentials: env.S3_STATIC_CREDENTIALS } : {}),
});

// Bug fix — real gallery/cover/document images were intermittently landing in MinIO with the
// wrong (or missing) Content-Type, which Chrome's ORB then refused to render. Root cause,
// confirmed live: getSignedUrl's default query-string presigning only signs the "host" header
// (verified by generating a real presigned PUT URL and inspecting its
// `X-Amz-SignedHeaders=host` query param) — the `ContentType` passed to `PutObjectCommand`
// shapes the SIGNATURE not at all, it's advisory only. Since the signature never covers it,
// whatever `Content-Type` header the uploading browser actually sends (or omits) at PUT time
// is what MinIO stores, with zero server-side enforcement that it matches what was declared
// (and validated against the mime allowlist) when the presigned URL was requested. Passing
// `signableHeaders: new Set(["content-type"])` forces "content-type" into SignedHeaders, so a
// PUT whose Content-Type header doesn't byte-for-byte match what was signed now fails cleanly
// with 403 SignatureDoesNotMatch instead of silently storing the wrong (or default
// application/octet-stream) type. Every caller of this helper already reads the file's real
// mime type into the `contentType` param before presigning (B7 in both packages/service.ts and
// documents/service.ts validate it against an allowlist first) and the browser's fetch/XHR
// automatically sets the PUT's Content-Type from the same File/Blob object's `.type`, so this
// should never actually reject a legitimate upload — it just turns a silent metadata bug into
// a loud one if a caller ever does drift.
export function getPresignedPutUrl(
  key: string,
  contentType: string,
  expiresInSeconds: number,
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET_NAME,
    Key: key,
    ContentType: contentType,
  });
  return getSignedUrl(s3, command, {
    expiresIn: expiresInSeconds,
    signableHeaders: new Set(["content-type"]),
  });
}

/** `download` makes the browser save the object under that file name instead of showing it. */
export function getPresignedGetUrl(key: string, expiresInSeconds: number, download?: { filename: string; contentType: string }): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: env.S3_BUCKET_NAME,
    Key: key,
    ...(download
      ? { ResponseContentType: download.contentType, ResponseContentDisposition: `attachment; filename="${download.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"` }
      : {}),
  });
  return getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
}

// Direct server-side upload — for content the SERVER generates itself (the final stamped
// e-sign PDF, a typed signature's rendered SVG preview), as opposed to getPresignedPutUrl's
// client-uploads-directly-to-S3 flow used everywhere else (KYC docs, package media). No
// presigning needed since nothing but this process ever writes these bytes.
export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET_NAME,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

// Server-side read — used where the server itself needs the bytes (verifying an admin-uploaded
// e-sign template is a real, parseable PDF before registering it; reading a drawn signature PNG
// back off S3 to stamp it onto the final document). Everywhere else, callers get a fresh object
// via a presigned GET url instead of proxying bytes through this API.
export async function getObjectBytes(key: string): Promise<Buffer> {
  const result = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key }));
  const body = result.Body as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Removes an object this process wrote and then did not need (a generated file that lost a race to its twin). */
export async function deleteObject(key: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key }));
}

/** Every key under a folder (`prefix` ends in "/"), page by page. Used to remove what a permanently deleted record left behind, including uploads never registered. */
export async function listObjectKeys(prefix: string): Promise<string[]> {
  if (!prefix.endsWith("/")) throw new Error("A folder prefix must end in /");
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: env.S3_BUCKET_NAME, Prefix: prefix, ContinuationToken: token }));
    for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

/** Size and content type S3 holds for an object; null when there is no such object. */
export async function headObject(key: string): Promise<{ sizeBytes: number; contentType: string | null } | null> {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key }));
    return { sizeBytes: head.ContentLength ?? 0, contentType: head.ContentType ?? null };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === "NotFound" || e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

/** The first `length` bytes of an object (for checking what a file really is without downloading it). */
export async function getObjectHead(key: string, length: number): Promise<Buffer> {
  const result = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET_NAME, Key: key, Range: `bytes=0-${Math.max(0, length - 1)}` }));
  const chunks: Buffer[] = [];
  for await (const chunk of result.Body as Readable) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}
