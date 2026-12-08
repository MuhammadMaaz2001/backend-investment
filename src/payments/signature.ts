import { createHmac, timingSafeEqual } from "node:crypto";
import { AIRWALLEX_WEBHOOK_TIMESTAMP_TOLERANCE_MS } from "../config/constants";

/**
 * Slice 3, 6.7 "Airwallex inbound" — webhook authenticity, confirmed live against the real
 * Airwallex sandbox (see CLAUDE.md's payments-webhook entry): the signature is
 * HMAC-SHA256(secret, x-timestamp + RAW body), hex-encoded, sent as the `x-signature` header;
 * `x-timestamp` is milliseconds since epoch, sent as a plain numeric string. Verified by
 * reproducing a real captured (signature, timestamp, body) triple byte-for-byte before writing
 * any of this.
 *
 * The body is hashed as RAW BYTES (two separate `.update()` calls — timestamp string, then the
 * body Buffer — never re-encoded or re-serialized), which is why the webhook route
 * (routes.ts) is mounted with `express.raw()` ahead of the app's normal `express.json()` body
 * parser: by the time Express would have parsed and re-stringified the body, the exact bytes
 * Airwallex signed would already be lost.
 */
export function verifyAirwallexSignature(rawBody: Buffer, timestamp: string, signature: string, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(timestamp).update(rawBody).digest("hex");

  const expectedBuf = Buffer.from(expected, "hex");
  const givenBuf = Buffer.from(signature, "hex");
  if (expectedBuf.length !== givenBuf.length) return false;
  return timingSafeEqual(expectedBuf, givenBuf);
}

/** Replay protection — x-timestamp must be within AIRWALLEX_WEBHOOK_TIMESTAMP_TOLERANCE_MS of
 * now, in either direction (a mildly-out-of-sync clock is tolerated the same as network delay
 * would be — there's no reason to treat "early" differently from "late" here). */
export function isTimestampFresh(timestamp: string, now: number = Date.now()): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(now - ts) <= AIRWALLEX_WEBHOOK_TIMESTAMP_TOLERANCE_MS;
}
