import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { createKycDocument, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";
import { storeSample } from "../helpers/uploads";
import { INVESTOR_SAFE_DOCUMENT_FIELDS, INVESTOR_SAFE_PROFILE_FIELDS } from "../../src/kyc/investorSafeFields";

// Locks in the investor-safe projection (toInvestorSafeProfile/toInvestorSafeDocument in
// kyc/service.ts) — this has broken before (four endpoints were found serializing the raw
// Prisma row with zero stripping despite an OpenAPI schema that only documented the safe
// shape). Asserts against the raw JSON, not just typed field access, so a leak via a field
// the test doesn't know to check for still fails loudly.
describe("Investor-facing KYC responses never leak admin-only fields", () => {
  it("GET /kyc/me strips riskScore/riskLevel/reviewedBy/kycProfile.notes, document notes, and screening data", async () => {
    const { user, investorProfile } = await createUser();

    // kyc_profiles.notes is now admin-only (a single mirror of the most recent decision's
    // reason, superseded by reading reviews[] instead — see kyc/investorSafeFields.ts) — set
    // to a distinctive string so a leak would be unambiguous, but assert it's ABSENT below,
    // not present, unlike the pre-follow-up version of this test.
    const profile = await ensureKycProfile(investorProfile.id, {
      riskScore: 87,
      riskLevel: "high",
      reviewedBy: randomUUID(),
      notes: "Internal-only single-value mirror — must not reach investors",
    });

    await createKycDocument(investorProfile.id, { notes: "admin-only scratch note" });
    await prisma.screeningResult.create({
      data: {
        kycProfileId: profile.id,
        subjectType: "applicant",
        screeningType: "sanctions",
        provider: "manual",
        result: "clear",
        createdAt: new Date(),
      },
    });

    const res = await request(app)
      .get("/kyc/me")
      .set(authHeaderFor(user.id, { roles: ["investor"] }));

    expect(res.status).toBe(200);

    expect(res.body.kycProfile).not.toHaveProperty("riskScore");
    expect(res.body.kycProfile).not.toHaveProperty("riskLevel");
    expect(res.body.kycProfile).not.toHaveProperty("reviewedBy");
    expect(res.body.kycProfile).not.toHaveProperty("notes");

    expect(res.body.documents).toHaveLength(1);
    expect(res.body.documents[0]).not.toHaveProperty("notes");

    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain("riskScore");
    expect(raw).not.toContain("riskLevel");
    expect(raw).not.toContain("reviewedBy");
    expect(raw).not.toContain("screeningResults");
    expect(raw).not.toContain("admin-only scratch note");
    expect(raw).not.toContain("Internal-only single-value mirror");
  });

  // A decision's written reason IS investor-visible, but only via reviews[] (kyc_reviews.notes,
  // one row per decision) — never via kycProfile.notes, which this same GET /kyc/me call must
  // still never expose even when a real decision has actually been recorded.
  it("still surfaces a decision's reason via reviews[] even though kycProfile.notes is gone", async () => {
    const { user, investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });

    await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "reject", notes: "Address proof did not match the declared address" });

    const res = await request(app)
      .get("/kyc/me")
      .set(authHeaderFor(user.id, { roles: ["investor"] }));

    expect(res.status).toBe(200);
    expect(res.body.kycProfile).not.toHaveProperty("notes");
    expect(res.body.reviews).toContainEqual(
      expect.objectContaining({
        decision: "reject",
        notes: "Address proof did not match the declared address",
      }),
    );
  });
});

// Regression guard for the allowlist itself (kyc/investorSafeFields.ts) — rather than
// asserting against a hand-picked list of "known bad" fields (which is exactly the denylist
// failure mode this replaced: a field the test doesn't know to check for still leaks), this
// asserts every key actually present on an investor-facing response is a MEMBER of the
// allowlist. Any field added to kyc_profiles/kyc_documents in the future that isn't also
// added to the allowlist fails this test the moment it reaches any of these endpoints,
// instead of silently leaking.
describe("Investor-facing KYC responses contain no field outside the allowlist", () => {
  const profileAllowlist = new Set<string>(INVESTOR_SAFE_PROFILE_FIELDS);
  const documentAllowlist = new Set<string>(INVESTOR_SAFE_DOCUMENT_FIELDS);

  function assertOnlyAllowlisted(obj: Record<string, unknown>, allowlist: Set<string>, label: string) {
    for (const key of Object.keys(obj)) {
      expect(allowlist.has(key), `${label} unexpectedly returned field "${key}"`).toBe(true);
    }
  }

  it("across GET /kyc/me, B2, B3, and B11", async () => {
    const { user, investorProfile } = await createUser();
    await ensureKycProfile(investorProfile.id, {
      riskScore: 42,
      riskLevel: "high",
      suggestedRiskLevel: "high",
      riskLevelOverridden: true,
      reviewedBy: randomUUID(),
    });
    await createKycDocument(investorProfile.id, { notes: "admin-only scratch note" });
    const auth = authHeaderFor(user.id, { roles: ["investor"] });

    const getMe = await request(app).get("/kyc/me").set(auth);
    expect(getMe.status).toBe(200);
    assertOnlyAllowlisted(getMe.body.kycProfile, profileAllowlist, "GET /kyc/me kycProfile");
    for (const doc of getMe.body.documents) {
      assertOnlyAllowlisted(doc, documentAllowlist, "GET /kyc/me documents[]");
    }

    const basicInfo = await request(app)
      .patch("/kyc/me/basic-info")
      .set(auth)
      .send({
        fullLegalName: "Jane Doe",
        dateOfBirth: "1990-01-01",
        nationality: "US",
        countryOfResidence: "US",
        countryOfCitizenship: "US",
        expectedInvestmentAmount: "50000",
        isPep: false,
      });
    expect(basicInfo.status).toBe(200);
    assertOnlyAllowlisted(basicInfo.body.kycProfile, profileAllowlist, "PATCH /kyc/me/basic-info kycProfile");

    const investorType = await request(app)
      .patch("/kyc/me/investor-type")
      .set(auth)
      .send({ kycType: "individual", actingOnBehalf: false });
    expect(investorType.status).toBe(200);
    assertOnlyAllowlisted(investorType.body.kycProfile, profileAllowlist, "PATCH /kyc/me/investor-type kycProfile");

    const profile = await prisma.kycProfile.findUniqueOrThrow({ where: { investorId: investorProfile.id } });
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "rejected" } });

    const restart = await request(app).post("/kyc/me/restart").set(auth);
    expect(restart.status).toBe(200);
    assertOnlyAllowlisted(restart.body.kycProfile, profileAllowlist, "POST /kyc/me/restart kycProfile");
  });

  it("via POST /kyc/documents (B6 register)", async () => {
    const { user } = await createUser();
    const auth = authHeaderFor(user.id, { roles: ["investor"] });

    const presign = await request(app)
      .post("/kyc/documents/presign")
      .set(auth)
      .send({
        ownerType: "applicant",
        category: "identity",
        documentType: "passport",
        fileName: "passport.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
      });
    expect(presign.status).toBe(200);
    await storeSample(presign.body.objectKey, "image/jpeg");

    const register = await request(app)
      .post("/kyc/documents")
      .set(auth)
      .send({
        ownerType: "applicant",
        category: "identity",
        documentType: "passport",
        objectKey: presign.body.objectKey,
      });
    expect(register.status).toBe(201);
    assertOnlyAllowlisted(register.body.document, documentAllowlist, "POST /kyc/documents document");
  });
});
