import { describe, expect, it } from "vitest";
import request from "supertest";
import { Prisma } from "../../src/generated/prisma/client";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { SHORT_DEPOSIT_ABSORB_LIMIT_USD } from "../../src/config/constants";
import { evaluateFundingGap, fundingShortfallView } from "../../src/investments/fundingGap";
import { createAdmin, createApprovedInvestor } from "../factories/users";
import { createCategory, createPublishedPackageWithAllocations } from "../factories/catalog";
import { createTestInvestment } from "../factories/investments";
import { authHeaderFor } from "../helpers/auth";
import { getOpenApiDocument } from "../helpers/openapi";

// `fundingShortfall` on GET /admin/investments/:id — what an admin needs to chase a top-up. Computed
// by the same helper evaluateFundingAndAdvance judges the gap with (investments/fundingGap.ts).

async function detailOf(investmentId: string) {
  const { user } = await createAdmin({ roles: ["finance_admin"] });
  const res = await request(app).get(`/admin/investments/${investmentId}`).set(authHeaderFor(user.id, { roles: ["finance_admin"] }));
  expect(res.status).toBe(200);
  return res.body.investment;
}

async function shortInvestment(principal: string, amountReceived: string | null, status: Prisma.InvestmentCreateInput["status"]) {
  const { investorProfile } = await createApprovedInvestor();
  const category = await createCategory();
  const pkg = await createPublishedPackageWithAllocations({ categoryId: category.id });
  const investment = await createTestInvestment({ investorId: investorProfile.id, packageId: pkg.package.id, principal, status });
  if (amountReceived !== null) await prisma.investment.update({ where: { id: investment.id }, data: { amountReceived } });
  return investment;
}

describe("GET /admin/investments/:id — fundingShortfall", () => {
  it("is present and correct for a funding_shortfall investment", async () => {
    const investment = await shortInvestment("50000.00", "49500.00", "funding_shortfall");

    const detail = await detailOf(investment.id);

    expect(detail.fundingShortfall).toEqual({
      remainingGap: "500.00",
      absorbLimit: new Prisma.Decimal(SHORT_DEPOSIT_ABSORB_LIMIT_USD).toFixed(2),
      minimumTopUpToProceed: "400.00",
    });
    // Consistent with the existing `shortfall` field on the same response.
    expect(detail.shortfall).toBe(detail.fundingShortfall.remainingGap);
  });

  it("keeps cents exact (decimal arithmetic, two places as strings)", async () => {
    const investment = await shortInvestment("50000.00", "49899.95", "funding_shortfall");

    const detail = await detailOf(investment.id);

    expect(detail.fundingShortfall).toEqual({ remainingGap: "100.05", absorbLimit: "100.00", minimumTopUpToProceed: "0.05" });
  });

  it("is null for every other status", async () => {
    const statuses = [
      "draft",
      "docs_signed",
      "pending_funding",
      "funding_received",
      "pending_approval",
      "active",
      "matured",
      "funding_reversed",
      "withdrawn",
      "cancelled",
    ] as const;

    for (const status of statuses) {
      // A short amountReceived on a non-shortfall row must still not surface the object.
      const investment = await shortInvestment("50000.00", status === "draft" ? null : "49500.00", status);
      const detail = await detailOf(investment.id);
      expect(detail.fundingShortfall, `status ${status}`).toBeNull();
    }
  });

  it("minimumTopUpToProceed is never negative, whatever the gap", () => {
    const principal = new Prisma.Decimal("50000.00");
    for (const received of ["49999.99", "49950.00", "49900.00", "49899.99", "49000.00", "0.01", "50000.00", "60000.00"]) {
      const view = fundingShortfallView(principal, new Prisma.Decimal(received));
      expect(new Prisma.Decimal(view.minimumTopUpToProceed).gte(0), `received ${received}`).toBe(true);
      expect(view.minimumTopUpToProceed).toMatch(/^\d+\.\d{2}$/);
    }
    // Within the limit: nothing more is needed.
    expect(fundingShortfallView(principal, new Prisma.Decimal("49950.00")).minimumTopUpToProceed).toBe("0.00");
  });

  it("the minimum top-up is exactly the amount after which the gap stops blocking", () => {
    const principal = new Prisma.Decimal("50000.00");
    const received = new Prisma.Decimal("49000.00");
    const view = fundingShortfallView(principal, received);

    expect(evaluateFundingGap(principal, received).isBlockingShortfall).toBe(true);
    const afterMinimum = received.plus(view.minimumTopUpToProceed);
    expect(evaluateFundingGap(principal, afterMinimum).isBlockingShortfall).toBe(false);
    const oneCentLess = afterMinimum.minus("0.01");
    expect(evaluateFundingGap(principal, oneCentLess).isBlockingShortfall).toBe(true);
  });
});

describe("OpenAPI — fundingShortfall", () => {
  it("is declared on the admin investment detail as a nullable object", async () => {
    const res = await getOpenApiDocument();
    expect(res.status).toBe(200);
    const schema = res.body.paths["/admin/investments/{id}"].get.responses["200"].content["application/json"].schema;
    const serialised = JSON.stringify(schema);
    for (const field of ["fundingShortfall", "remainingGap", "absorbLimit", "minimumTopUpToProceed"]) {
      expect(serialised).toContain(field);
    }
  });
});
