import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { createScreeningResult, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// `GET /admin/compliance/queue?rescreenRequired=true` filters in the database with the same rule the row's `rescreenRequired` flag computes in
// code (screening.ts's pendingRescreenFlags): a flag waits until that subject has a sanctions AND a PEP screening created after it.
describe("Compliance queue — rescreenRequired filter", () => {
  const minuteAgo = () => new Date(Date.now() - 60_000);

  async function flaggedCase(subject: { subjectType: "applicant" | "director"; subjectId?: string } = { subjectType: "applicant" }) {
    const { user, investorProfile } = await createUser();
    const kyc = await ensureKycProfile(investorProfile.id, { status: "approved" });
    await prisma.kycRescreenFlag.create({
      data: { kycProfileId: kyc.id, subjectType: subject.subjectType, subjectId: subject.subjectId ?? null, reason: "party_details_corrected", fields: ["fullName"], raisedBy: user.id, createdAt: minuteAgo() },
    });
    return kyc;
  }

  async function queue(adminId: string, query: string) {
    const res = await request(app).get(`/admin/compliance/queue${query}`).set(authHeaderFor(adminId, { roles: ["compliance_admin"] }));
    expect(res.status).toBe(200);
    return res.body as { items: { kycId: string; rescreenRequired: boolean; status: string }[]; total: number };
  }

  it("keeps exactly the cases whose row reads rescreenRequired, and the total counts them", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });

    // Flagged, never re-screened.
    const waiting = await flaggedCase();
    // Flagged, then only a sanctions screening: still waiting for PEP.
    const halfDone = await flaggedCase();
    await createScreeningResult(halfDone.id, { screeningType: "sanctions" });
    // Flagged, then both screenings after it: satisfied.
    const satisfied = await flaggedCase();
    await createScreeningResult(satisfied.id, { screeningType: "sanctions" });
    await createScreeningResult(satisfied.id, { screeningType: "pep" });
    // Flagged, both screenings recorded BEFORE the flag: still waiting.
    const { user: oldUser, investorProfile: oldInvestor } = await createUser();
    const screenedBefore = await ensureKycProfile(oldInvestor.id, { status: "approved" });
    await createScreeningResult(screenedBefore.id, { screeningType: "sanctions", createdAt: new Date(Date.now() - 120_000) });
    await createScreeningResult(screenedBefore.id, { screeningType: "pep", createdAt: new Date(Date.now() - 120_000) });
    await prisma.kycRescreenFlag.create({
      data: { kycProfileId: screenedBefore.id, subjectType: "applicant", reason: "party_details_corrected", fields: ["taxId"], raisedBy: oldUser.id, createdAt: minuteAgo() },
    });
    // A director's flag satisfied only by the APPLICANT's screenings: still waiting (the subject must match).
    const otherSubject = await flaggedCase({ subjectType: "director", subjectId: "00000000-0000-4000-8000-000000000001" });
    await createScreeningResult(otherSubject.id, { screeningType: "sanctions" });
    await createScreeningResult(otherSubject.id, { screeningType: "pep" });
    // No flag at all.
    const { investorProfile: plain } = await createUser();
    const unflagged = await ensureKycProfile(plain.id, { status: "approved" });

    const all = await queue(admin.id, "?pageSize=100");
    const filtered = await queue(admin.id, "?rescreenRequired=true&pageSize=100");

    const expected = [waiting.id, halfDone.id, screenedBefore.id, otherSubject.id].sort();
    expect(filtered.items.map((i) => i.kycId).sort()).toEqual(expected);
    expect(filtered.total).toBe(expected.length);
    expect(filtered.items.every((i) => i.rescreenRequired)).toBe(true);

    // The SQL filter and the row flag agree on every case listed without the filter.
    expect(all.items.filter((i) => i.rescreenRequired).map((i) => i.kycId).sort()).toEqual(expected);
    expect(all.items.map((i) => i.kycId)).toEqual(expect.arrayContaining([satisfied.id, unflagged.id]));
  });

  it("combines with the other filters and pages over the filtered set", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const a = await flaggedCase();
    const b = await flaggedCase();
    await prisma.kycProfile.update({ where: { id: b.id }, data: { status: "under_review" } });

    const approvedOnly = await queue(admin.id, "?rescreenRequired=true&status=approved");
    expect(approvedOnly.items.map((i) => i.kycId)).toEqual([a.id]);
    expect(approvedOnly.total).toBe(1);

    const firstPage = await queue(admin.id, "?rescreenRequired=true&pageSize=1&page=1");
    const secondPage = await queue(admin.id, "?rescreenRequired=true&pageSize=1&page=2");
    expect(firstPage.total).toBe(2);
    expect([...firstPage.items, ...secondPage.items].map((i) => i.kycId).sort()).toEqual([a.id, b.id].sort());
  });

  it("refuses any value but true", async () => {
    const { user: admin } = await createAdmin({ roles: ["compliance_admin"] });
    const res = await request(app).get("/admin/compliance/queue?rescreenRequired=yes").set(authHeaderFor(admin.id, { roles: ["compliance_admin"] }));
    expect(res.status).toBe(422);
  });
});
