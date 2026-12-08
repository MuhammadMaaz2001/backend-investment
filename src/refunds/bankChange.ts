import type { RefundDestination } from "./destination";

// What an approver is told about the account a refund goes to: when its details last changed (as
// they were when the refund was raised — the details that will be sent) and whether the investor
// changed them again afterwards. A refund to a freshly changed account is the classic takeover
// route, so the approver is never left to wonder.

export interface BankDetailsChange {
  changedAt: string | null;
  daysAgo: number | null;
  changedAfterRaised: boolean;
  note: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function describeBankDetailsChange(input: {
  destination: Pick<RefundDestination, "source" | "detailsChangedAt">;
  raisedAt: Date;
  /** The account's details-changed time now; undefined when the account could not be found. */
  currentChangedAt: Date | null | undefined;
  now?: Date;
}): BankDetailsChange | null {
  if (input.destination.source !== "investor_account") return null;
  const now = input.now ?? new Date();
  const changedAt = input.destination.detailsChangedAt ?? null;
  const daysAgo = changedAt ? Math.max(0, Math.floor((now.getTime() - Date.parse(changedAt)) / DAY_MS)) : null;
  const changedAfterRaised = Boolean(input.currentChangedAt && input.currentChangedAt.getTime() > input.raisedAt.getTime());

  let note: string;
  if (daysAgo === null) note = "When these bank details were last changed was not recorded.";
  else if (daysAgo === 0) note = "The investor's bank details were changed today.";
  else note = `The investor's bank details were changed ${daysAgo} ${daysAgo === 1 ? "day" : "days"} ago.`;
  if (changedAfterRaised) {
    note += " They were changed again after this refund was raised; the refund still goes to the details as they were when it was raised.";
  }
  return { changedAt, daysAgo, changedAfterRaised, note };
}
