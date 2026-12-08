import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { Q1, Q2, createActiveFor, createReturnsPackage, periodApi, periodBody, publishPeriod, twoAdmins } from "../factories/returns";
import type { TestAdmin } from "../factories/refunds";

// The preview's `blockers` and `canRaise` and the raise's refusal are one list (periods.ts periodBlockers): whatever the preview says will stop the
// raise is exactly what the raise refuses with, code for code and word for word, so admin-web never needs wording of its own.

const today = () => new Date().toISOString().slice(0, 10);
const THIS_QUARTER_SO_FAR = { periodStart: "2026-07-01", periodEnd: today() };

type Blocker = { code: string; message: string };

/** Previews, then raises, and checks the two agree. Returns the preview's blockers. */
async function previewThenRaise(maker: TestAdmin, id: string): Promise<{ blockers: Blocker[]; canRaise: boolean; raiseStatus: number }> {
  const preview = (await periodApi.preview(maker, id)).body.preview;
  expect(preview.canRaise).toBe(preview.blockers.length === 0);
  for (const b of preview.blockers) expect(b).toEqual({ code: expect.any(String), message: expect.any(String) });
  const requestsBefore = await prisma.approvalRequest.count({ where: { entityId: id } });
  const raised = await periodApi.raise(maker, id);
  if (preview.canRaise) {
    expect(raised.status).toBe(201);
  } else {
    expect(raised.status).toBe(409);
    expect(raised.body.error.code).toBe("PERIOD_NOT_READY");
    expect(raised.body.error.details.blockers).toEqual(preview.blockers);
    expect(raised.body.error.message).toBe(preview.blockers[0].message);
    // refused: nothing moved
    expect(await prisma.approvalRequest.count({ where: { entityId: id } })).toBe(requestsBefore);
  }
  return { blockers: preview.blockers, canRaise: preview.canRaise, raiseStatus: raised.status };
}

const codes = (blockers: Blocker[]) => blockers.map((b) => b.code);

describe("profit period preview blockers agree with the raise", () => {
  it("a ready draft has no blockers, canRaise is true, and the raise goes through", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker } = await twoAdmins();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const result = await previewThenRaise(maker, id);
    expect(result).toMatchObject({ blockers: [], canRaise: true, raiseStatus: 201 });
  });

  it("a period that has not ended: period_not_ended, and that is a blocker, not a warning", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker } = await twoAdmins();
    const id = (await periodApi.create(maker, periodBody(pkg.id, THIS_QUARTER_SO_FAR, "5"))).body.period.id;
    const preview = (await periodApi.preview(maker, id)).body.preview;
    expect(preview.warnings).toEqual([]);
    expect(codes((await previewThenRaise(maker, id)).blockers)).toEqual(["period_not_ended"]);
  });

  it("an earlier period still a draft: earlier_period_not_published (the earlier one itself is ready)", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker } = await twoAdmins();
    const q1 = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const q2 = (await periodApi.create(maker, periodBody(pkg.id, Q2, "20"))).body.period.id;
    expect(codes((await previewThenRaise(maker, q2)).blockers)).toEqual(["earlier_period_not_published"]);
    expect((await previewThenRaise(maker, q1)).canRaise).toBe(true);
  });

  it("an earlier period published but still being applied: earlier_period_accruing", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishPeriod(maker, checker, pkg.id, Q1, "20"); // approved, accrual job not run
    const q2 = (await periodApi.create(maker, periodBody(pkg.id, Q2, "20"))).body.period.id;
    expect(codes((await previewThenRaise(maker, q2)).blockers)).toEqual(["earlier_period_accruing"]);
  });

  it("an investment with no ROI range: roi_range_missing, naming it", async () => {
    const { pkg } = await createReturnsPackage();
    const bare = await createActiveFor(pkg.id, { start: "2025-06-01", roi: null });
    const { maker } = await twoAdmins();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    const { blockers } = await previewThenRaise(maker, id);
    expect(codes(blockers)).toEqual(["roi_range_missing"]);
    expect(blockers[0].message).toContain(bare.investment.internalRef);
  });

  it("no investment active in the period: no_active_investment", async () => {
    const { pkg } = await createReturnsPackage();
    const { maker } = await twoAdmins();
    const id = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    expect(codes((await previewThenRaise(maker, id)).blockers)).toEqual(["no_active_investment"]);
  });

  it("several reasons at once are all listed, in the same order, and the raise refuses with every one", async () => {
    const { pkg } = await createReturnsPackage();
    const { maker } = await twoAdmins();
    await periodApi.create(maker, periodBody(pkg.id, Q1, "20")); // an earlier draft
    const id = (await periodApi.create(maker, periodBody(pkg.id, THIS_QUARTER_SO_FAR, "5"))).body.period.id; // not ended, and nothing active
    const { blockers } = await previewThenRaise(maker, id);
    expect(codes(blockers)).toEqual(["period_not_ended", "earlier_period_not_published", "no_active_investment"]);
  });

  it("a period already waiting for approval or published is period_not_draft, and the raise refuses with the same", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    const waiting = (await periodApi.create(maker, periodBody(pkg.id, Q1, "20"))).body.period.id;
    expect((await periodApi.raise(maker, waiting)).status).toBe(201);
    const pending = await previewThenRaise(maker, waiting);
    expect(pending.canRaise).toBe(false);
    expect(codes(pending.blockers)[0]).toBe("period_not_draft");

    const { pkg: other } = await createReturnsPackage();
    await createActiveFor(other.id, { start: "2025-06-01" });
    const published = await publishPeriod(maker, checker, other.id, Q1, "20");
    const stored = (await periodApi.preview(maker, published.periodId)).body.preview;
    expect(stored).toMatchObject({ source: "stored", canRaise: false });
    expect(codes(stored.blockers)).toEqual(["period_not_draft"]);
    const refused = await periodApi.raise(maker, published.periodId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.blockers).toEqual(stored.blockers);
  });

  it("the gap warning stays a warning: it does not stop the raise", async () => {
    const { pkg } = await createReturnsPackage();
    await createActiveFor(pkg.id, { start: "2025-06-01" });
    const { maker, checker } = await twoAdmins();
    await publishPeriod(maker, checker, pkg.id, Q1, "20");
    await prisma.profitPeriod.updateMany({ data: { accrualCompletedAt: new Date() } });
    const q3 = (await periodApi.create(maker, periodBody(pkg.id, { periodStart: "2026-07-01", periodEnd: "2026-09-30" }, "20"))).body.period.id;
    const preview = (await periodApi.preview(maker, q3)).body.preview;
    expect(preview.warnings.join(" ")).toMatch(/gap of 91 days/);
    expect(preview).toMatchObject({ blockers: [], canRaise: true });
    expect((await periodApi.raise(maker, q3)).status).toBe(201);
  });
});
