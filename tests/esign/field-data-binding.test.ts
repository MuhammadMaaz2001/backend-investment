import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { EsignRoleKey } from "../../src/generated/prisma/client";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createField, createRole, createTestTemplate } from "../factories/esign";
import { authHeaderFor } from "../helpers/auth";

// The investor-facing field response carries the merge key a field prints, so a client never has
// to guess it from the field's type and label.

const headers = (userId: string) => authHeaderFor(userId, { roles: ["investor"] });

describe("Envelope fields expose their data binding", () => {
  it("returns dataBinding for auto fields and null for others, regardless of label, on start and resume", async () => {
    const { user } = await createApprovedInvestor({ fullName: "Aisha Rahman" });
    const template = await createTestTemplate();
    const role = await createRole(template.id, EsignRoleKey.investor, { required: true, signingOrder: 1 });
    // Labels deliberately unrelated to the bindings: the answer must not depend on them.
    await createField(template.id, {
      templateRoleId: role.id,
      type: "textbox",
      fillMode: "auto",
      dataBinding: "investor.fullName",
      label: "Renamed label A",
      page: 1,
      required: false,
    });
    await createField(template.id, {
      templateRoleId: role.id,
      type: "textbox",
      fillMode: "auto",
      dataBinding: "investor.taxId",
      label: "Renamed label B",
      page: 1,
      required: false,
    });
    await createField(template.id, {
      templateRoleId: role.id,
      type: "signature",
      fillMode: "signature",
      label: "Investor Signature",
      page: 2,
      required: true,
    });

    const pkg = await createPublishedPackageWithAllocations();
    const commit = await request(app)
      .post("/investments")
      .set(headers(user.id))
      .send({
        packageId: pkg.package.id,
        principal: "50000.00",
        payoutFrequency: "yearly",
        professionalDeclarationAccepted: true,
        disclaimerAccepted: true,
      })
      .expect(201);
    const investmentId = commit.body.investment.id as string;

    const start = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(headers(user.id)).expect(200);
    const resume = await request(app).post(`/esign/investments/${investmentId}/envelope`).set(headers(user.id)).expect(200);

    for (const res of [start, resume]) {
      const byLabel = Object.fromEntries(
        (res.body.fields as { label: string; dataBinding: string | null }[]).map((f) => [f.label, f.dataBinding]),
      );
      expect(byLabel).toEqual({
        "Renamed label A": "investor.fullName",
        "Renamed label B": "investor.taxId",
        "Investor Signature": null,
      });
    }
  });
});
