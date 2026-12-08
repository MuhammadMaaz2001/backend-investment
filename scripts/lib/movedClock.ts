import { s3 } from "../../src/lib/s3";

/**
 * A clock that can be set to any moment for the rest of the process, for dev scripts that must run the REAL services "as of" another day
 * (the maturity scenario seed). It replaces the global `Date` with a subclass whose `new Date()` and `Date.now()` answer the moved time; a Date
 * built from an argument, `Date.UTC`, `Date.parse` and every Date made before the replacement behave as always (and still pass `instanceof Date`).
 * Time keeps running from the moment it was set.
 *
 * The one outside party that checks the clock is the object store: it refuses a request signed more than a few minutes away from its own time. The S3
 * client is therefore told how far the clock has been moved (`systemClockOffset`), so what it signs is real time.
 *
 * Nothing here is reachable from the API or the running server: only a script that imports it can move time, and it must put it back (`restore`).
 */

type DateConstructorLike = DateConstructor;

const RealDate: DateConstructorLike = Date;
let offsetMs = 0;
let installed = false;

function install(): void {
  if (installed) return;
  class MovedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offsetMs);
      else super(...(args as [number]));
    }
    static now(): number {
      return RealDate.now() + offsetMs;
    }
    // A Date made by the real class (before the swap, or by a library that kept it) is still a Date.
    static [Symbol.hasInstance](value: unknown): boolean {
      return value instanceof RealDate;
    }
  }
  globalThis.Date = MovedDate as unknown as DateConstructorLike;
  installed = true;
}

function tellObjectStore(): void {
  // The SDK adds this to the clock it reads when it signs; it reads the (moved) clock, so subtracting the move gives real time.
  (s3.config as { systemClockOffset: number }).systemClockOffset = offsetMs === 0 ? 0 : -offsetMs;
}

/** Makes "now" the given moment (it then keeps ticking). */
export function moveClockTo(moment: Date): void {
  install();
  offsetMs = moment.getTime() - RealDate.now();
  tellObjectStore();
}

/** Puts the real time back. Safe to call more than once. */
export function restoreClock(): void {
  offsetMs = 0;
  if (installed) {
    globalThis.Date = RealDate;
    installed = false;
  }
  tellObjectStore();
}

/** The time as the code under the clock sees it. */
export function clockNow(): Date {
  return new RealDate(RealDate.now() + offsetMs);
}

/** Runs `fn` and always puts the real time back afterwards. */
export async function withMovedClock<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    restoreClock();
  }
}
