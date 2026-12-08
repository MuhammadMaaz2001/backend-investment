/**
 * Local-only helper: creates the S3_BUCKET_NAME bucket on a LOCAL S3-compatible endpoint (MinIO) if it doesn't
 * already exist, and sets its CORS so the browser can PUT directly to it via the pre-signed URLs from B5 - from the
 * app's own origins (the CORS allowlist, PORTAL_URL / ADMIN_PORTAL_URL), not from any origin. Refuses production and any
 * endpoint that is not on this machine.
 *
 * Usage: npm run s3:setup-bucket
 */
import { CreateBucketCommand, HeadBucketCommand, PutBucketCorsCommand } from "@aws-sdk/client-s3";
import { s3 } from "../src/lib/s3";
import { env } from "../src/config/env";
import { isProduction } from "../src/config/env";
import { assertLocalS3, bucketCorsRules } from "./lib/bucketSetup";

async function bucketExists(): Promise<boolean> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET_NAME }));
    return true;
  } catch {
    return false;
  }
}

async function main() {
  assertLocalS3(env.S3_ENDPOINT, isProduction);
  if (await bucketExists()) {
    console.log(`Bucket "${env.S3_BUCKET_NAME}" already exists.`);
  } else {
    await s3.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET_NAME }));
    console.log(`Created bucket "${env.S3_BUCKET_NAME}".`);
  }

  try {
    await s3.send(
      new PutBucketCorsCommand({
        Bucket: env.S3_BUCKET_NAME,
        CORSConfiguration: {
          CORSRules: bucketCorsRules(env.CORS_ALLOWED_ORIGINS),
        },
      }),
    );
    console.log(`CORS configured for direct browser uploads from: ${env.CORS_ALLOWED_ORIGINS.join(", ")}`);
  } catch (err) {
    // MinIO does not implement the per-bucket S3 PutBucketCors API at all (confirmed via its
    // own `mc`/admin tooling, independent of any AWS SDK request headers — this is not the
    // flexible-checksum-header issue lib/s3.ts's requestChecksumCalculation/
    // responseChecksumValidation settings fix). MinIO instead applies CORS server-wide via its
    // own `api.cors_allow_origin` config (env var MINIO_API_CORS_ALLOW_ORIGIN), which defaults
    // to "*" — already fully permissive out of the box, so there's nothing to configure for
    // local dev. Detect the specific error MinIO returns and explain rather than crash; any
    // other error (e.g. a real LocalStack/AWS misconfiguration) still fails the script.
    if (err instanceof Error && err.name === "NotImplemented") {
      console.log(
        "Skipped: this S3 endpoint doesn't implement per-bucket PutBucketCors (expected on " +
          "MinIO — it applies CORS server-wide via api.cors_allow_origin / " +
          "MINIO_API_CORS_ALLOW_ORIGIN, which defaults to \"*\" and needs no setup here). " +
          "If uploads are CORS-blocked from a browser against a real S3/LocalStack endpoint, " +
          "check that endpoint's bucket CORS configuration instead.",
      );
    } else {
      throw err;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
