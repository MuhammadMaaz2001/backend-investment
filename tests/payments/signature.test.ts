import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { buildDepositSettledEvent, postSignedWebhook } from "../helpers/airwallex";

// Slice 3, 6.7 "Airwallex inbound" — webhook authenticity. The exact algorithm (HMAC-SHA256 of
// x-timestamp + the RAW body, hex-encoded) was confirmed live against the real sandbox before
// any of this code was written (see CLAUDE.md) — these tests exercise the real HTTP route, not
// the signature helper in isolation, so a mistake in how routes.ts/controller.ts wires the raw
// body through would actually be caught.

describe("Airwallex webhook — signature and timestamp verification", () => {
  it("accepts a validly-signed, fresh delivery", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_sig_ok", amount: 500 });
    const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET });
    expect(res.status).toBe(200);

    const logged = await prisma.airwallexWebhookEvent.findUnique({ where: { eventId: event.id } });
    expect(logged).not.toBeNull();
    expect(logged!.signatureValid).toBe(true);
  });

  it("rejects a delivery signed with the wrong secret, with a generic body", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_sig_wrong_secret", amount: 500 });
    const res = await postSignedWebhook(app, event, { secret: "not-the-real-secret" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: "BAD_REQUEST", message: "Invalid request" } });

    // Nothing durable was written for a delivery whose authenticity was never established.
    const logged = await prisma.airwallexWebhookEvent.findUnique({ where: { eventId: event.id } });
    expect(logged).toBeNull();
  });

  it("rejects a tampered body (valid signature for a DIFFERENT body than the one sent)", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_sig_tampered", amount: 500 });
    const signedBodyString = JSON.stringify(event);
    // Sign the original body, then send a mutated one under that same signature/timestamp —
    // exactly what an attacker intercepting and altering a genuine delivery would attempt.
    const tampered = JSON.stringify({ ...event, data: { ...event.data, amount: 999999 } });

    const timestamp = String(Date.now());
    const { createHmac } = await import("node:crypto");
    const signature = createHmac("sha256", env.AIRWALLEX_WEBHOOK_SECRET).update(timestamp).update(signedBodyString).digest("hex");

    const res = await postSignedWebhook(app, event, {
      secret: env.AIRWALLEX_WEBHOOK_SECRET,
      timestamp,
      signature,
      bodyOverride: tampered,
    });

    expect(res.status).toBe(400);
    const logged = await prisma.airwallexWebhookEvent.findUnique({ where: { eventId: event.id } });
    expect(logged).toBeNull();
  });

  it("rejects a stale timestamp, even with an otherwise-correct signature", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_sig_stale", amount: 500 });
    const staleTimestamp = String(Date.now() - 10 * 60 * 1000); // 10 minutes old
    const res = await postSignedWebhook(app, event, { secret: env.AIRWALLEX_WEBHOOK_SECRET, timestamp: staleTimestamp });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: "BAD_REQUEST", message: "Invalid request" } });
    const logged = await prisma.airwallexWebhookEvent.findUnique({ where: { eventId: event.id } });
    expect(logged).toBeNull();
  });

  it("a bad signature and a stale timestamp are rejected identically — no hint which check failed", async () => {
    const event = buildDepositSettledEvent({ depositId: "dep_sig_identical_rejection", amount: 500 });
    const badSigRes = await postSignedWebhook(app, event, { secret: "wrong" });
    const staleRes = await postSignedWebhook(app, event, {
      secret: env.AIRWALLEX_WEBHOOK_SECRET,
      timestamp: String(Date.now() - 10 * 60 * 1000),
    });

    expect(badSigRes.status).toBe(staleRes.status);
    expect(badSigRes.body).toEqual(staleRes.body);
  });
});
