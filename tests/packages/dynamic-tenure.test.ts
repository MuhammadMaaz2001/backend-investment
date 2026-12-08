import { describe, expect, it } from "vitest";
import * as packagesService from "../../src/packages/service";

// Locks in the "a dynamic package can never end up with a stored tenureYears" invariant
// (packages/service.ts's createPackage/updatePackage) — a stray tenureYears sent alongside
// isDynamic:true must be force-cleared, not just left in place because the caller "shouldn't"
// have sent it.
describe("Dynamic package tenureYears invariant", () => {
  it("create: isDynamic true with a tenureYears sent anyway stores null", async () => {
    const { package: pkg } = await packagesService.createPackage({
      name: "Multi-Asset Fund",
      isDynamic: true,
      tenureYears: 5,
      minInvestment: "50000.00",
    });

    expect(pkg.isDynamic).toBe(true);
    expect(pkg.tenureYears).toBeNull();
  });

  it("update: turning isDynamic on while a tenureYears value is already stored clears it", async () => {
    const { package: created } = await packagesService.createPackage({
      name: "Gold",
      isDynamic: false,
      tenureYears: 3,
      minInvestment: "50000.00",
    });
    expect(created.tenureYears).toBe(3);

    const { package: updated } = await packagesService.updatePackage(created.id, {
      isDynamic: true,
    });

    expect(updated.isDynamic).toBe(true);
    expect(updated.tenureYears).toBeNull();
  });

  it("update: turning isDynamic on while also sending a tenureYears in the same request still clears it", async () => {
    const { package: created } = await packagesService.createPackage({
      name: "Silver",
      isDynamic: false,
      tenureYears: 2,
      minInvestment: "50000.00",
    });

    const { package: updated } = await packagesService.updatePackage(created.id, {
      isDynamic: true,
      tenureYears: 4,
    });

    expect(updated.isDynamic).toBe(true);
    expect(updated.tenureYears).toBeNull();
  });
});
