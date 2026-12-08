import { Request, Response } from "express";
import { env } from "../config/env";
import { verifyAirwallexSignature, isTimestampFresh } from "./signature";
import { rawAirwallexEventSchema } from "./schema";
import { processWebhookEvent } from "./service";

// Slice 3, 6.7 "Airwallex inbound" — see CLAUDE.md's payments-webhook entry. Mounted in app.ts
// BEFORE express.json() (routes.ts uses express.raw() ahead of it) so `req.body` here is the
// exact, untouched Buffer Airwallex signed — never re-parsed/re-serialized.
//
// "A failed signature is rejected without revealing why" (the task's own wording) — a bad
// signature and a stale timestamp both get the IDENTICAL generic response, so a would-be
// attacker probing this endpoint can't learn which specific check failed.
function rejectGenerically(res: Response): void {
  res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid request" } });
}

export async function handleAirwallexWebhook(req: Request, res: Response): Promise<void> {
  // express.raw() only produces a Buffer when there is a body; without one req.body is an empty object, which must be
  // refused here (400) rather than reach the signature code as something it cannot hash.
  if (!Buffer.isBuffer(req.body)) {
    rejectGenerically(res);
    return;
  }
  const rawBody = req.body;
  const signature = req.header("x-signature");
  const timestamp = req.header("x-timestamp");

  const secret = env.AIRWALLEX_WEBHOOK_SECRET;
  if (!secret || !signature || !timestamp || !verifyAirwallexSignature(rawBody, timestamp, signature, secret)) {
    rejectGenerically(res);
    return;
  }

  if (!isTimestampFresh(timestamp)) {
    rejectGenerically(res);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    rejectGenerically(res);
    return;
  }

  const result = rawAirwallexEventSchema.safeParse(parsed);
  if (!result.success) {
    rejectGenerically(res);
    return;
  }

  await processWebhookEvent(result.data);

  // "Return 200 on success; Airwallex retries otherwise" — every outcome from here on
  // (processed, unmatched-and-held-in-suspense, an ignored event type, a duplicate) is a
  // successful acknowledgment of receipt, not a failure — only a genuinely unhandled exception
  // (caught by the app's normal error-handling middleware) reaches Airwallex as a non-200.
  res.status(200).json({ received: true });
}
