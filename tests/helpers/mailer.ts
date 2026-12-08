/**
 * Stand-in for src/lib/mailer.ts, swapped in via vi.mock in tests/setup.ts so the suite can
 * NEVER send a real email through Resend. Every call the app makes to sendEmail(...) lands
 * here instead, recorded in `sentEmails` so tests can assert on what would have been sent
 * (recipient, subject, text, html) without needing network access or a real Resend API key.
 */

export interface SentEmail {
  to: string;
  subject: string;
  body: string;
  html?: string;
  headers?: Record<string, string>;
}

export const sentEmails: SentEmail[] = [];

// Lets a test simulate a flaky mail provider (Resend down, rate-limited, etc.) without touching
// the real network — the notifications module's retry/bounded-attempts/idempotency behavior
// (tests/notifications/*.test.ts) needs a controllable failure, not just a stubbed success.
let failuresRemaining = 0;
let failureMessage = "Simulated send failure";

export function failNextSends(count: number, message = "Simulated send failure"): void {
  failuresRemaining = count;
  failureMessage = message;
}

// The same, but only once `successes` more sends have gone through (a step that emails twice, where only the second may fail).
let successesBeforeFailing = 0;

export function failSendsAfter(successes: number, count: number, message = "Simulated send failure"): void {
  successesBeforeFailing = successes;
  failNextSends(count, message);
}

// While a hold is on, a send waits (as a slow provider's round trip would) and is recorded only when the hold is released.
// A caller that awaits the mailer therefore hangs; one that does not carries on. Off by default: with no hold, sendEmail
// records the email synchronously, before its first await, exactly as before.
let gate: Promise<void> | null = null;

export function holdSends(): () => void {
  let release!: () => void;
  gate = new Promise<void>((resolve) => {
    release = () => {
      gate = null;
      resolve();
    };
  });
  return release;
}

export async function sendEmail(to: string, subject: string, body: string, html?: string, headers?: Record<string, string>): Promise<void> {
  if (gate) await gate;
  if (failuresRemaining > 0 && successesBeforeFailing > 0) {
    successesBeforeFailing -= 1;
  } else if (failuresRemaining > 0) {
    failuresRemaining -= 1;
    throw new Error(failureMessage);
  }
  sentEmails.push({ to, subject, body, html, ...(headers ? { headers } : {}) });
}

export function clearSentEmails(): void {
  gate = null;
  sentEmails.length = 0;
  failuresRemaining = 0;
  successesBeforeFailing = 0;
}
