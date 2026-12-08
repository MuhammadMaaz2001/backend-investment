import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createTestTemplate } from "../factories/esign";
import { createAdminWith, createFundedInvestment } from "../factories/refunds";

// An admin handling a dispute needs the document the investor actually signed. The investor's own
// download route is scoped to the investor; this is the admin's, limited to the payments roles.
async function signedInvestment() {
  const funded = await createFundedInvestment();
  const template = await createTestTemplate();
  const envelope = await prisma.esignEnvelope.create({
    data: {
      templateId: template.id,
      investmentId: funded.investment.id,
      status: "completed",
      finalPdfUrl: `esign/signed/test-${funded.investment.id}.pdf`,
      documentHash: "abc123def456",
      completedDate: new Date("2026-09-01T10:00:00Z"),
      createdAt: new Date(),
    },
  });
  return { ...funded, envelope };
}

describe("GET /admin/investments/:id/agreement/download", () => {
  it("gives a payments admin a link to the signed PDF, with its recorded hash, and audits the open", async () => {
    const { investment, envelope } = await signedInvestment();
    const admin = await createAdminWith(["finance_admin"]);

    const res = await request(app).get(`/admin/investments/${investment.id}/agreement/download`).set(admin.headers);
    expect(res.status).toBe(200);
    expect(res.body.url).toContain(`esign/signed/test-${investment.id}.pdf`);
    expect(res.body.envelopeId).toBe(envelope.id);
    expect(res.body.documentHash).toBe("abc123def456");
    expect(res.body.signedAt).toBe("2026-09-01T10:00:00.000Z");

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "signed_agreement_opened" } });
    expect(audit.actor).toBe(admin.user.id);
    expect(audit.entityId).toBe(investment.id);
  });

  it("is open to admin and super_admin too, but not compliance_admin, an investor, or anyone signed out", async () => {
    const { investment, investorProfile, user } = await signedInvestment();
    const url = `/admin/investments/${investment.id}/agreement/download`;
    for (const role of ["admin", "super_admin"]) {
      expect((await request(app).get(url).set((await createAdminWith([role])).headers)).status).toBe(200);
    }
    expect((await request(app).get(url).set((await createAdminWith(["compliance_admin"])).headers)).status).toBe(403);
    const { authHeaderFor } = await import("../helpers/auth");
    expect((await request(app).get(url).set(authHeaderFor(user.id, { roles: ["investor"] }))).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
    expect(investorProfile.id).toBeTruthy();
  });

  it("404s when the agreement was never signed, or the investment doesn't exist", async () => {
    const funded = await createFundedInvestment(); // no completed envelope
    const admin = await createAdminWith(["admin"]);
    expect((await request(app).get(`/admin/investments/${funded.investment.id}/agreement/download`).set(admin.headers)).status).toBe(404);
    expect((await request(app).get("/admin/investments/00000000-0000-4000-8000-000000000000/agreement/download").set(admin.headers)).status).toBe(404);
    expect(await prisma.auditLog.count({ where: { action: "signed_agreement_opened" } })).toBe(0);
  });
});
