import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { createUser } from "../factories/users";
import { createKycEvent, createKycReview, ensureKycProfile } from "../factories/kyc";
import { authHeaderFor } from "../helpers/auth";

describe("GET /kyc/me — investor-safe review history and events", () => {
  it("includes reviews as {decision, notes, createdAt} and events as {type, createdAt} only", async () => {
    const { user, investorProfile } = await createUser();
    const profile = await ensureKycProfile(investorProfile.id);

    await createKycReview(profile.id, {
      reviewer: randomUUID(),
      decision: "reject",
      notes: "Address proof was blurry",
    });
    await createKycEvent(profile.id, "submitted");
    await createKycEvent(profile.id, "under_review");

    const res = await request(app)
      .get("/kyc/me")
      .set(authHeaderFor(user.id, { roles: ["investor"] }));

    expect(res.status).toBe(200);

    expect(res.body.reviews).toHaveLength(1);
    expect(res.body.reviews[0]).toEqual({
      decision: "reject",
      notes: "Address proof was blurry",
      createdAt: expect.any(String),
    });
    // Exact key set — catches a future leak of `reviewer`/`requestedDocs`/`id`/`kycProfileId`
    // even if nobody remembers to add a dedicated assertion for that specific field.
    expect(Object.keys(res.body.reviews[0]).sort()).toEqual(["createdAt", "decision", "notes"]);

    expect(res.body.events).toHaveLength(2);
    expect(res.body.events.map((e: { type: string }) => e.type)).toEqual(["submitted", "under_review"]);
    expect(Object.keys(res.body.events[0]).sort()).toEqual(["createdAt", "type"]);
  });
});
