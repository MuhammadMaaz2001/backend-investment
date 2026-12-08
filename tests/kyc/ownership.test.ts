import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createUser } from "../factories/users";
import { createKycDocument } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// Locks in the B7 download endpoint's ownership check (documents/service.ts's
// getDownloadUrl) — it resolves the document through the CALLER's own investor profile
// (`kycProfile: { investorId: investor.id }`), never trusting the :id in the URL alone.
describe("KYC document ownership (anti-IDOR)", () => {
  it("404s when a different investor tries to download someone else's document", async () => {
    const { investorProfile: investorA } = await createUser();
    const { user: userB } = await createUser();
    const document = await createKycDocument(investorA.id);

    const res = await request(app)
      .get(`/kyc/documents/${document.id}/download`)
      .set(authHeaderFor(userB.id, { roles: ["investor"] }));

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });

  it("lets the owning investor download their own document", async () => {
    const { user: userA, investorProfile: investorA } = await createUser();
    const document = await createKycDocument(investorA.id);

    const res = await request(app)
      .get(`/kyc/documents/${document.id}/download`)
      .set(authHeaderFor(userA.id, { roles: ["investor"] }));

    expect(res.status).toBe(200);
    expect(res.body.url).toEqual(expect.any(String));
  });

  it("404s for a document id that doesn't exist at all (not just a different owner)", async () => {
    const { user } = await createUser();

    const res = await request(app)
      .get(`/kyc/documents/00000000-0000-0000-0000-000000000000/download`)
      .set(authHeaderFor(user.id, { roles: ["investor"] }));

    expect(res.status).toBe(404);
  });
});
