import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as adminService from "../../src/kyc/adminService";
import { ForbiddenError } from "../../src/errors/AppError";
import { createAdmin, createUser } from "../factories/users";
import {
  createBusinessKycWithCompany,
  createDirector,
  createScreeningResult,
  ensureKycProfile,
} from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

async function changeResult(
  kycId: string,
  screeningResultId: string,
  adminUserId: string,
  body: Record<string, unknown>,
) {
  return request(app)
    .patch(`/admin/compliance/${kycId}/screening/${screeningResultId}`)
    .set(authHeaderFor(adminUserId, { roles: ["compliance_admin"] }))
    .send(body);
}

describe("Changing an existing screening result (C3b)", () => {
  it("allows potential_match -> clear, with a reason, and recomputes risk", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });

    const res = await changeResult(profile.id, sr.id, admin.id, {
      result: "clear",
      reason: "False positive — confirmed different individual",
    });

    expect(res.status).toBe(200);
    expect(res.body.screeningResult.result).toBe("clear");
    expect(res.body.riskLevel).toBe("low");

    const updated = await prisma.screeningResult.findUniqueOrThrow({ where: { id: sr.id } });
    expect(updated.result).toBe("clear");
  });

  it("allows confirmed_match -> clear with a reason, and keeps the full history retrievable", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "confirmed_match" });

    const res = await changeResult(profile.id, sr.id, admin.id, {
      result: "clear",
      reason: "Manually verified against the sanctions list — not a match",
    });

    expect(res.status).toBe(200);

    const history = await prisma.screeningResultChange.findMany({ where: { screeningResultId: sr.id } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      previousResult: "confirmed_match",
      newResult: "clear",
      reason: "Manually verified against the sanctions list — not a match",
      changedBy: admin.id,
    });

    // Full case detail (C2) surfaces the same history nested under the screening result.
    const caseRes = await request(app)
      .get(`/admin/compliance/${profile.id}`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }));
    const shown = caseRes.body.screeningResults.find((s: { id: string }) => s.id === sr.id);
    expect(shown.changes).toHaveLength(1);
    expect(shown.changes[0].previousResult).toBe("confirmed_match");
  });

  it("rejects a transition that isn't allowed (clear has no outgoing transition)", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });

    const res = await changeResult(profile.id, sr.id, admin.id, { result: "confirmed_match", reason: "test" });
    expect(res.status).toBe(400);
  });

  it("rejects changing a result with no reason", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/screening/${sr.id}`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ result: "clear" });

    expect(res.status).toBe(422);
  });

  it("rejects a non-compliance admin role (a finance admin) over HTTP (route-level guard)", async () => {
    const { investorProfile } = await createUser();
    const { user: plainAdmin } = await createAdmin({ roles: ["finance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });

    const res = await request(app)
      .patch(`/admin/compliance/${profile.id}/screening/${sr.id}`)
      .set(authHeaderFor(plainAdmin.id, { roles: ["finance_admin"] }))
      .send({ result: "clear", reason: "test" });
    expect(res.status).toBe(403);
  });

  it("enforces the compliance-role check in the service itself, not just the route middleware", async () => {
    const { investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id);
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });

    await expect(
      adminService.changeScreeningResult(profile.id, sr.id, "some-actor-id", ["finance_admin"], {
        result: "clear",
        reason: "test",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("rejects recording a screening result for a director id from a different case", async () => {
    const { investorProfile: investorA } = await createUser();
    const { investorProfile: investorB } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const { profile: caseA } = await createBusinessKycWithCompany(investorA.id);
    const { companyKyc: companyB } = await createBusinessKycWithCompany(investorB.id);
    const directorOfB = await createDirector(companyB.id);

    const res = await request(app)
      .post(`/admin/compliance/${caseA.id}/screening`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ subjectType: "director", subjectId: directorOfB.id, screeningType: "sanctions", result: "clear" });

    expect(res.status).toBe(400);
  });

  it("approval succeeds after clearing a blocking potential_match", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id, { status: "under_review" });
    const sr = await createScreeningResult(profile.id, { screeningType: "sanctions", result: "potential_match" });
    await createScreeningResult(profile.id, { screeningType: "pep", result: "clear" });

    const blocked = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "approve", notes: "Trying" });
    expect(blocked.status).toBe(422);

    const changed = await changeResult(profile.id, sr.id, admin.id, { result: "clear", reason: "Resolved" });
    expect(changed.status).toBe(200);

    const approved = await request(app)
      .post(`/admin/compliance/${profile.id}/decision`)
      .set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }))
      .send({ decision: "approve", notes: "All clear now" });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("approved");
  });

  it("rejects changing a screening result that is no longer effective for its subject/type", async () => {
    const { investorProfile } = await createUser();
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const profile = await ensureKycProfile(investorProfile.id);

    const older = await createScreeningResult(profile.id, {
      screeningType: "sanctions",
      result: "potential_match",
      createdAt: new Date(Date.now() - 60_000),
    });
    // A later screening for the same subject+type supersedes it — `older` is no longer the
    // effective result even though it's still a real row.
    await createScreeningResult(profile.id, { screeningType: "sanctions", result: "clear" });

    const res = await changeResult(profile.id, older.id, admin.id, { result: "clear", reason: "test" });

    expect(res.status).toBe(400);

    const untouched = await prisma.screeningResult.findUniqueOrThrow({ where: { id: older.id } });
    expect(untouched.result).toBe("potential_match");
    const history = await prisma.screeningResultChange.findMany({ where: { screeningResultId: older.id } });
    expect(history).toHaveLength(0);
  });
});
