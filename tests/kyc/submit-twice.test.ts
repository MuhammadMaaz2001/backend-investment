import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { createSubmittableIndividualKyc } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

// POST /kyc/me/submit called twice - one after the other, or at the very same moment (a double tap) - makes ONE submission:
// one event, one confirmation to the investor, one notice to each compliance admin.

async function setup() {
  const { user, investorProfile } = await createUser();
  const profile = await createSubmittableIndividualKyc(investorProfile.id);
  const { user: compliance } = await createAdmin({ roles: ["compliance_admin"] });
  const submit = () => request(app).post("/kyc/me/submit").set(authHeaderFor(user.id)).send({ declarationAccepted: true });
  const counts = async () => ({
    events: await prisma.kycEvent.count({ where: { kycProfileId: profile.id, type: { in: ["submitted", "resubmitted"] } } }),
    investorNotices: await prisma.notification.count({ where: { userId: user.id, type: "kyc.submitted" } }),
    complianceNotices: await prisma.notification.count({ where: { channel: "email", userId: compliance.id, type: "kyc.case_awaiting_review" } }),
  });
  return { user, profile, submit, counts };
}

describe("submitting a KYC case twice", () => {
  it("a second call after the first is refused in plain words and adds nothing", async () => {
    const { submit, counts } = await setup();
    expect((await submit()).status).toBe(200);
    expect(await counts()).toEqual({ events: 1, investorNotices: 1, complianceNotices: 1 });

    const second = await submit();
    expect(second.status).toBe(400);
    expect(second.body.error.message).toBe("This application has already been submitted and is waiting for review.");
    expect(await counts()).toEqual({ events: 1, investorNotices: 1, complianceNotices: 1 });
  });

  it("two calls at the same moment make one submission: one wins, the other is refused, nothing doubles", async () => {
    const { submit, counts, profile } = await setup();
    const [a, b] = await Promise.all([submit(), submit()]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await counts()).toEqual({ events: 1, investorNotices: 1, complianceNotices: 1 });
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { id: profile.id } })).status).toBe("submitted");
  });

  it("a real resubmission after a request for more information still works and is recorded as one", async () => {
    const { user, profile, submit, counts } = await setup();
    expect((await submit()).status).toBe(200);
    await prisma.kycProfile.update({ where: { id: profile.id }, data: { status: "more_info_requested" } });
    expect((await submit()).status).toBe(200);
    expect(await prisma.kycEvent.findMany({ where: { kycProfileId: profile.id }, orderBy: { createdAt: "asc" } }).then((e) => e.map((x) => x.type))).toEqual(["submitted", "resubmitted"]);
    expect((await counts()).investorNotices).toBe(2);
    void user;
  });
});
