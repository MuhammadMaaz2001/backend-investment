/** Pieces of scripts/setup-s3-bucket.ts that decide something, kept here so a test can prove them. */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * This script is for a local S3-compatible endpoint (MinIO). It refuses production, and any endpoint that is not on this machine:
 * a real bucket's CORS and public-access settings are managed with the rest of the infrastructure, never by a dev helper.
 */
export function assertLocalS3(endpoint: string | undefined, production: boolean): void {
  if (production) throw new Error("[setup-s3-bucket] Refusing to run in production. Production bucket settings are applied with the infrastructure (see CLAUDE.md).");
  if (!endpoint) throw new Error("[setup-s3-bucket] S3_ENDPOINT is not set. This script only runs against a local endpoint.");
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    throw new Error("[setup-s3-bucket] S3_ENDPOINT is not a valid URL.");
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`[setup-s3-bucket] Refusing to run against "${host}": this script only runs against a local endpoint (localhost / 127.0.0.1).`);
  }
}

/** Browser uploads and downloads are allowed from the app's own origins (the CORS allowlist), never from "*". */
export function bucketCorsRules(allowedOrigins: readonly string[]) {
  if (allowedOrigins.length === 0) throw new Error("No allowed browser origins are configured (PORTAL_URL / ADMIN_PORTAL_URL), so there is nothing to allow.");
  if (allowedOrigins.includes("*")) throw new Error("A wildcard origin is not allowed.");
  return [
    {
      AllowedMethods: ["PUT", "GET"],
      AllowedOrigins: [...allowedOrigins],
      AllowedHeaders: ["content-type"],
      MaxAgeSeconds: 3000,
    },
  ];
}
