import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import * as packagesService from "../../src/packages/service";
import { createUser } from "../factories/users";
import { createDraftPackage } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

// Locks in lib/s3.ts's getPresignedPutUrl signing `content-type` into SignedHeaders — before
// this fix, a presigned PUT's signature only covered `host`, so whatever Content-Type header
// the uploader actually sent (or omitted) was stored with zero server-side enforcement against
// what was validated/declared at presign time. Both real callers of getPresignedPutUrl are
// checked here (KYC documents and package media/documents) since they're separate call sites
// that could drift independently.
function signedHeadersOf(url: string): string[] {
  return (new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
}

describe("Presigned upload URLs sign the Content-Type header", () => {
  it("KYC document presign (POST /kyc/documents/presign)", async () => {
    const { user } = await createUser();

    const res = await request(app)
      .post("/kyc/documents/presign")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send({
        documentType: "passport",
        category: "identity",
        ownerType: "applicant",
        fileName: "passport.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
      });

    expect(res.status).toBe(200);
    expect(signedHeadersOf(res.body.uploadUrl)).toContain("content-type");
  });

  it("package media presign (packages/service.ts's presignPackageUpload)", async () => {
    const pkg = await createDraftPackage();

    const result = await packagesService.presignPackageUpload(pkg.id, {
      kind: "cover_image",
      fileName: "cover.png",
      mimeType: "image/png",
      sizeBytes: 2048,
    });

    expect(signedHeadersOf(result.uploadUrl)).toContain("content-type");
  });
});
