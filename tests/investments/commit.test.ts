import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { KycProfileStatus, PayoutFrequency } from "../../src/generated/prisma/client";
import * as packagesService from "../../src/packages/service";
import { createApprovedInvestor, createUser } from "../factories/users";
import { createCategory, createDraftPackage, saveTestBankDetails } from "../factories/catalog";
import { authHeaderFor } from "../helpers/auth";

// Real HTML (headings/lists/links), same as the disclaimer editor now produces — proves the
// accepted copy is stored/compared byte-for-byte, not re-derived or re-rendered.
const DISCLAIMER = "<h2>Risk Disclosure</h2><p>By investing you accept the <strong>risks</strong> described here. See our <a href=\"https://example.com/risks\">risk policy</a>.</p><ul><li>Capital is at risk</li></ul>";

async function publishWithPayoutOptions(cadences: PayoutFrequency[], overrides: { isDynamic?: boolean } = {}) {
  const categories = await Promise.all(cadences.map((payoutCadence) => createCategory({ payoutCadence })));
  const pkg = await createDraftPackage({ isDynamic: overrides.isDynamic ?? false, minInvestment: "50000.00" });
  const weight = (1 / categories.length).toFixed(4);
  await packagesService.setAllocations(pkg.id, {
    allocations: categories.map((c) => ({ categoryId: c.id, weight })),
  });
  await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>About</p>" }] });
  await saveTestBankDetails(pkg.id);
  await packagesService.updatePackage(pkg.id, { disclaimerText: DISCLAIMER, status: "published" });
  return packagesService.getPackage(pkg.id);
}

async function publishedFixedPackage() {
  return publishWithPayoutOptions([PayoutFrequency.yearly]);
}

async function publishedDynamicPackage() {
  return publishWithPayoutOptions([PayoutFrequency.yearly], { isDynamic: true });
}

function validCommitBody(packageId: string, overrides: Record<string, unknown> = {}) {
  return {
    packageId,
    principal: "50000.00",
    payoutFrequency: "yearly",
    professionalDeclarationAccepted: true,
    disclaimerAccepted: true,
    ...overrides,
  };
}

describe("Investment commit (6.3)", () => {
  it("rejects every non-approved KYC status with 403, and succeeds once approved", async () => {
    const nonApproved: (KycProfileStatus | null)[] = [
      null,
      "draft",
      "submitted",
      "under_review",
      "rejected",
      "more_info_requested",
    ];

    for (const status of nonApproved) {
      const { user, investorProfile } = await createUser();
      if (status !== null) {
        await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { kycStatus: status } });
      }
      const pkg = await publishedFixedPackage();
      const res = await request(app)
        .post("/investments")
        .set(authHeaderFor(user.id, { roles: ["investor"] }))
        .send(validCommitBody(pkg.package.id));
      expect(res.status, `kycStatus=${status}`).toBe(403);
    }

    const { user, investorProfile } = await createApprovedInvestor();
    const pkg = await publishedFixedPackage();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id));
    expect(res.status).toBe(201);
    expect(res.body.investment.investorId).toBe(investorProfile.id);
  });

  it("treats a draft and an archived package identically as 404, not found", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const draftPkg = await createDraftPackage();
    const draftRes = await request(app).post("/investments").set(headers).send(validCommitBody(draftPkg.id));
    expect(draftRes.status).toBe(404);

    const publishedPkg = await publishedFixedPackage();
    await packagesService.updatePackage(publishedPkg.package.id, { status: "archived" });
    const archivedRes = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(publishedPkg.package.id));
    expect(archivedRes.status).toBe(404);
    expect(archivedRes.body.error.code).toBe(draftRes.body.error.code);
  });

  it("principal exactly at the package minimum succeeds; a cent below fails", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    const pkgBelow = await publishedFixedPackage();
    const below = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(pkgBelow.package.id, { principal: "49999.99" }));
    expect(below.status).toBe(422);
    expect(below.body.error.details.field).toBe("principal");

    const pkgAt = await publishedFixedPackage();
    const at = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(pkgAt.package.id, { principal: "50000.00" }));
    expect(at.status).toBe(201);
  });

  it("accepts every payout option a package actually offers, rejects one it doesn't", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishWithPayoutOptions([PayoutFrequency.quarterly, PayoutFrequency.half_yearly]);

    for (const payoutFrequency of ["quarterly", "half_yearly"]) {
      // A fresh package per iteration — committing twice to the SAME package while draft
      // resumes the first draft rather than creating a second (see the resume test below), so
      // exercising a second payout option against the same package would just return the
      // first one's frequency, not actually test this option.
      const freshPkg = await publishWithPayoutOptions([PayoutFrequency.quarterly, PayoutFrequency.half_yearly]);
      const res = await request(app)
        .post("/investments")
        .set(headers)
        .send(validCommitBody(freshPkg.package.id, { payoutFrequency }));
      expect(res.status, payoutFrequency).toBe(201);
      expect(res.body.investment.payoutFrequency).toBe(payoutFrequency);
    }

    const rejected = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(pkg.package.id, { payoutFrequency: "yearly" }));
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.details.field).toBe("payoutFrequency");
  });

  it("dynamic package: tenure 1 and 5 succeed, 0 and 6 fail, missing fails", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    for (const chosenTenureYears of [1, 5]) {
      const pkg = await publishedDynamicPackage();
      const res = await request(app)
        .post("/investments")
        .set(headers)
        .send(validCommitBody(pkg.package.id, { chosenTenureYears }));
      expect(res.status, `tenure=${chosenTenureYears}`).toBe(201);
      expect(res.body.investment.chosenTenureYears).toBe(chosenTenureYears);
    }

    for (const chosenTenureYears of [0, 6]) {
      const pkg = await publishedDynamicPackage();
      const res = await request(app)
        .post("/investments")
        .set(headers)
        .send(validCommitBody(pkg.package.id, { chosenTenureYears }));
      expect(res.status, `tenure=${chosenTenureYears}`).toBe(422); // zod-level, min/max 1-5
    }

    const missingPkg = await publishedDynamicPackage();
    const missing = await request(app).post("/investments").set(headers).send(validCommitBody(missingPkg.package.id));
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.field).toBe("chosenTenureYears");
  });

  it("fixed package: sending a chosenTenureYears fails", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishedFixedPackage();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id, { chosenTenureYears: 3 }));
    expect(res.status).toBe(422);
    expect(res.body.error.details.field).toBe("chosenTenureYears");
  });

  it("requires the professional investor declaration to be accepted", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishedFixedPackage();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id, { professionalDeclarationAccepted: false }));
    expect(res.status).toBe(400);
  });

  it("requires the package disclaimer to be accepted, and stores its text verbatim", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishedFixedPackage();

    const notAccepted = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(pkg.package.id, { disclaimerAccepted: false }));
    expect(notAccepted.status).toBe(400);

    const pkg2 = await publishedFixedPackage();
    const res = await request(app).post("/investments").set(headers).send(validCommitBody(pkg2.package.id));
    expect(res.status).toBe(201);

    const row = await prisma.investment.findUniqueOrThrow({ where: { id: res.body.investment.id } });
    expect(row.disclaimerAcceptedText).toBe(DISCLAIMER);
    expect(row.disclaimerAcceptedAt).not.toBeNull();
  });

  it("refuses to create an investment against a package with no disclaimer text configured", async () => {
    const { user } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
    await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>x</p>" }] });
    // assertPublishReady now requires disclaimerText (see CLAUDE.md's "disclaimer required to
    // publish" entry), so this state can no longer be reached through the normal publish
    // flow — a direct write stands in for a package published BEFORE that fix existed (3 of 3
    // real published packages in the dev DB are exactly this, and are deliberately left as-is
    // per that entry). commit()'s own check is the defense for exactly this legacy case.
    await prisma.package.update({ where: { id: pkg.id }, data: { status: "published" } });

    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.id));
    expect(res.status).toBe(409);
  });

  it("treats a markup-only disclaimer (e.g. an empty paragraph) as not configured", async () => {
    const { user } = await createApprovedInvestor();
    const category = await createCategory();
    const pkg = await createDraftPackage();
    await packagesService.setAllocations(pkg.id, { allocations: [{ categoryId: category.id, weight: "1.0000" }] });
    await packagesService.upsertContent(pkg.id, { sections: [{ blockType: "richtext", content: "<p>x</p>" }] });
    // Same legacy-published-before-the-publish-check scenario as the test above, standing in
    // for a package whose disclaimer is markup with no visible text — assertPublishReady would
    // refuse this at publish time today, so a direct write is the only way to reach it.
    await prisma.package.update({
      where: { id: pkg.id },
      data: { status: "published", disclaimerText: "<p>&nbsp;</p>" },
    });

    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.id));
    expect(res.status).toBe(409);
  });

  it("resumes an existing draft for the same package instead of creating a second one, ignoring the new body", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishedFixedPackage();

    const first = await request(app).post("/investments").set(headers).send(validCommitBody(pkg.package.id));
    expect(first.status).toBe(201);

    const second = await request(app)
      .post("/investments")
      .set(headers)
      .send(validCommitBody(pkg.package.id, { principal: "60000.00" }));
    expect(second.status).toBe(200); // resumed, not a new 201
    expect(second.body.investment.id).toBe(first.body.investment.id);
    expect(second.body.investment.principal).toBe(first.body.investment.principal); // new body ignored

    const rows = await prisma.investment.count({ where: { investorId: first.body.investment.investorId } });
    expect(rows).toBe(1);
  });

  it("allows a second, distinct draft against a DIFFERENT package, but not a second draft in the SAME package", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkgA = await publishedFixedPackage();
    const pkgB = await publishedFixedPackage();

    const a = await request(app).post("/investments").set(headers).send(validCommitBody(pkgA.package.id));
    const b = await request(app).post("/investments").set(headers).send(validCommitBody(pkgB.package.id));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.investment.id).not.toBe(b.body.investment.id);

    const again = await request(app).post("/investments").set(headers).send(validCommitBody(pkgA.package.id));
    expect(again.status).toBe(200); // resumes pkgA's draft, doesn't create a second one
    expect(again.body.investment.id).toBe(a.body.investment.id);
  });

  it("two concurrent commits to the same package never produce two draft rows", async () => {
    const { user, investorProfile } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkg = await publishedFixedPackage();

    const [r1, r2] = await Promise.all([
      request(app).post("/investments").set(headers).send(validCommitBody(pkg.package.id)),
      request(app).post("/investments").set(headers).send(validCommitBody(pkg.package.id)),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 201]); // one created, one resumed
    expect(r1.body.investment.id).toBe(r2.body.investment.id);

    const rows = await prisma.investment.findMany({ where: { investorId: investorProfile.id, packageId: pkg.package.id } });
    expect(rows.length).toBe(1);
  });

  it("two concurrent commits to different packages get different references", async () => {
    const { user } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const pkgA = await publishedFixedPackage();
    const pkgB = await publishedFixedPackage();

    const [a, b] = await Promise.all([
      request(app).post("/investments").set(headers).send(validCommitBody(pkgA.package.id)),
      request(app).post("/investments").set(headers).send(validCommitBody(pkgB.package.id)),
    ]);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.investment.internalRef).not.toBe(b.body.investment.internalRef);
  });

  it("takes the agent snapshot at commit, and a later agent change doesn't move it", async () => {
    const { user: agentUser } = await createUser({ roles: ["agent"] });
    const agent = await prisma.agentProfile.create({
      data: { userId: agentUser.id, agentCode: `A-${Date.now()}`, createdAt: new Date() },
    });
    const { user: agent2User } = await createUser({ roles: ["agent"] });
    const agent2 = await prisma.agentProfile.create({
      data: { userId: agent2User.id, agentCode: `A2-${Date.now()}`, createdAt: new Date() },
    });

    const { user, investorProfile } = await createApprovedInvestor();
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { referredByAgentId: agent.id } });

    const pkg = await publishedFixedPackage();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id));
    expect(res.status).toBe(201);
    expect(res.body.investment.agentId).toBe(agent.id);

    // Change the investor's agent AFTER commit — the already-committed investment must not move.
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { referredByAgentId: agent2.id } });
    const reFetched = await prisma.investment.findUniqueOrThrow({ where: { id: res.body.investment.id } });
    expect(reFetched.agentId).toBe(agent.id);
  });

  it("the accepted disclaimer text survives the package's disclaimer being edited afterwards", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishedFixedPackage();

    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id));
    expect(res.status).toBe(201);

    await packagesService.updatePackage(pkg.package.id, {
      disclaimerText: "<h2>A materially different disclaimer</h2><p>New terms entirely.</p>",
    });

    const row = await prisma.investment.findUniqueOrThrow({ where: { id: res.body.investment.id } });
    expect(row.disclaimerAcceptedText).toBe(DISCLAIMER);
  });

  it("does not populate agreementPartySnapshot at commit — that happens at signing", async () => {
    const { user } = await createApprovedInvestor();
    const pkg = await publishedFixedPackage();
    const res = await request(app)
      .post("/investments")
      .set(authHeaderFor(user.id, { roles: ["investor"] }))
      .send(validCommitBody(pkg.package.id));
    expect(res.status).toBe(201);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: res.body.investment.id } });
    expect(row.agreementPartySnapshot).toBeNull();
  });
});
