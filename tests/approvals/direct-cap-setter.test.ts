import { afterEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "../../src/generated/prisma/client";
import * as directAction from "../../src/approvals/directAction";
import { assertWithinDirectDailyCap, setDirectDailyCapForTests } from "../../src/approvals/directAction";
import { createAdminWith } from "../factories/refunds";

// The daily ceiling on what the super admin may move directly ships OFF, and nothing in a running application can change it: the only way in is a
// setter that refuses unless NODE_ENV is exactly "test", and the value itself is not exported.

const amount = (v: string) => new Prisma.Decimal(v);

afterEach(() => {
  vi.unstubAllEnvs();
  setDirectDailyCapForTests(); // back to the shipped value (no ceiling)
});

describe("changing the daily ceiling", () => {
  it("works while testing, and calling the setter with nothing puts the shipped value back", async () => {
    const sup = await createAdminWith(["super_admin"]);
    expect(process.env.NODE_ENV).toBe("test");
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("500.00"))).resolves.toBeUndefined(); // off
    setDirectDailyCapForTests("100.00");
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("500.00"))).rejects.toMatchObject({ statusCode: 403 });
    setDirectDailyCapForTests();
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("500.00"))).resolves.toBeUndefined();
  });

  it("is refused outside the test environment, whatever it is: development, production, unset or anything else; the ceiling stays as it was", async () => {
    const sup = await createAdminWith(["super_admin"]);
    for (const nodeEnv of ["production", "development", "staging", ""]) {
      vi.stubEnv("NODE_ENV", nodeEnv);
      expect(() => setDirectDailyCapForTests("1.00"), nodeEnv).toThrow(/only be set while testing/);
      expect(() => setDirectDailyCapForTests(), nodeEnv).toThrow(/only be set while testing/); // even putting it back
    }
    vi.unstubAllEnvs();
    // Nothing was changed by the refused attempts: still no ceiling.
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("999999.00"))).resolves.toBeUndefined();

    // And a ceiling that was set stays set when a later attempt is refused.
    setDirectDailyCapForTests("100.00");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => setDirectDailyCapForTests(null)).toThrow(/only be set while testing/);
    vi.unstubAllEnvs();
    await expect(assertWithinDirectDailyCap(sup.user.id, amount("500.00"))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("exports no way to reach the value itself: only the setter changes it, and nothing named for a holder or a mutable limit is exported", () => {
    const names = Object.keys(directAction).sort();
    expect(names).toContain("setDirectDailyCapForTests");
    expect(names).not.toContain("directActionLimits");
    expect(names.filter((n) => /cap|limit/i.test(n)).sort()).toEqual(["assertWithinDirectDailyCap", "setDirectDailyCapForTests"]);
    // The module's exports are functions only: no object whose fields could be assigned.
    for (const name of names) expect(typeof (directAction as Record<string, unknown>)[name], name).toBe("function");
  });
});
