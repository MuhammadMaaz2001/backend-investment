import { describe, expect, it } from "vitest";
import request from "supertest";
import { authenticator } from "otplib";
import { app } from "../../src/app";
import { createAdmin, DEFAULT_TEST_PASSWORD } from "../factories/users";

const STEP_MS = 30_000;

// Generates the TOTP code for `secret` as of `offsetMs` from now, the same way a real
// authenticator app computes a code for whatever moment its own clock reads — used here to
// simulate a phone whose clock is running fast/slow relative to the server.
function codeAtOffset(secret: string, offsetMs: number): string {
  return authenticator.clone({ epoch: Date.now() + offsetMs }).generate(secret);
}

async function loginAndVerify(email: string, totp: string) {
  const loginRes = await request(app)
    .post("/auth/login")
    .send({ email, password: DEFAULT_TEST_PASSWORD });
  expect(loginRes.status).toBe(200);
  expect(loginRes.body.mfaRequired).toBe(true);

  return request(app)
    .post("/auth/mfa/verify")
    .send({ mfaToken: loginRes.body.mfaToken, totp });
}

// Locks in the fix for otplib's default window:0 (zero drift tolerance) — see lib/totp.ts and
// CLAUDE.md. Before the fix, ANY clock difference between the server and the authenticator app
// rejected an otherwise-correct code; this asserts the configured ±1 step (~90s) tolerance
// actually takes effect, and that it doesn't swallow a code from further away than that.
describe("MFA TOTP drift window", () => {
  it("accepts a code generated for the current step", async () => {
    const { user, totpSecret } = await createAdmin();
    const res = await loginAndVerify(user.email, codeAtOffset(totpSecret, 0));
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
  });

  it("accepts a code generated one step in the past (phone clock slightly behind)", async () => {
    const { user, totpSecret } = await createAdmin();
    const res = await loginAndVerify(user.email, codeAtOffset(totpSecret, -STEP_MS));
    expect(res.status).toBe(200);
  });

  it("accepts a code generated one step in the future (phone clock slightly ahead)", async () => {
    const { user, totpSecret } = await createAdmin();
    const res = await loginAndVerify(user.email, codeAtOffset(totpSecret, STEP_MS));
    expect(res.status).toBe(200);
  });

  it("rejects a code from 3 steps away — the window doesn't swallow everything", async () => {
    const { user, totpSecret } = await createAdmin();
    const res = await loginAndVerify(user.email, codeAtOffset(totpSecret, -3 * STEP_MS));
    expect(res.status).toBe(401);
  });

  it("rejects a code generated from a different secret entirely", async () => {
    const { user } = await createAdmin();
    const wrongSecret = authenticator.generateSecret();
    const res = await loginAndVerify(user.email, codeAtOffset(wrongSecret, 0));
    expect(res.status).toBe(401);
  });
});
