import { BRAND } from "../config/brand";

/**
 * The rules for moving ONE outbound payment between the bank network and the manual rail, in one place: the switch endpoints enforce them
 * (payments/channelSwitch.ts) and the admin reads show them (payments/manualView.ts), so a button is offered exactly when the request would be
 * allowed. Pure: nothing here reads the database or asks Airwallex.
 *
 * To manual: the payment must be `pending` or `failed`, have no Airwallex id, not be claimed for sending, and have no manual record waiting. If a send
 * was ever attempted (or it failed) the switch endpoint must also ask Airwallex whether it holds a live transfer: that call cannot be made in a
 * list read, so a read says `needsCheck` and still offers the switch; the answer comes with the request.
 * Back to Airwallex: only on a server connected to it, while nothing has been recorded or is waiting.
 */

export interface SwitchFacts {
  channel: string;
  status: string;
  airwallexRef: string | null;
  sendClaimedAt: Date | null;
  sendAttempts: number;
  manualRequestId: string | null;
}

export type SwitchBlockKind = "already_with_airwallex" | "being_sent" | "record_waiting" | "already_recorded" | "not_connected";

export interface SwitchBlock {
  kind: SwitchBlockKind;
  message: string;
}

const MOVABLE = ["pending", "failed"];

export function toManualBlock(p: SwitchFacts, hasLiveRecord: boolean): SwitchBlock | null {
  if (!MOVABLE.includes(p.status) || p.airwallexRef) {
    return { kind: "already_with_airwallex", message: "Airwallex already has this payment, or it is finished, so it cannot be paid by hand. Wait for its outcome instead." };
  }
  if (p.sendClaimedAt) return { kind: "being_sent", message: "This payment is being sent right now. Try again in a few minutes." };
  if (hasLiveRecord) return { kind: "record_waiting", message: "This payment already has a manual record waiting for a decision." };
  return null;
}

/** True when moving to manual must first ask Airwallex whether any attempt of this payment became a live transfer. */
export function needsAirwallexCheck(p: SwitchFacts): boolean {
  return p.sendAttempts > 0 || p.status === "failed";
}

export function toAirwallexBlock(p: SwitchFacts, hasLiveRecord: boolean, connected: boolean): SwitchBlock | null {
  if (!connected) return { kind: "not_connected", message: `${BRAND.name} is not connected to Airwallex on this server, so every payment is made and recorded by hand.` };
  if (p.manualRequestId || !MOVABLE.includes(p.status)) {
    return { kind: "already_recorded", message: "This payment has already been recorded as paid by hand, so it cannot go back to the bank network." };
  }
  if (hasLiveRecord) return { kind: "record_waiting", message: "A manual record for this payment is waiting for a decision. Withdraw or reject it first." };
  return null;
}

export interface SwitchOptions {
  canSwitchToManual: boolean;
  canSwitchToAirwallex: boolean;
  /** Why neither switch is possible, in a plain sentence; null when at least one is. */
  cannotSwitchReason: string | null;
  /** Moving to manual would first ask Airwallex whether it already has the payment; the answer can still refuse it. */
  switchNeedsCheck: boolean;
}

export function switchOptionsFor(p: SwitchFacts, hasLiveRecord: boolean, connected: boolean): SwitchOptions {
  if (p.channel === "manual") {
    const back = toAirwallexBlock(p, hasLiveRecord, connected);
    return { canSwitchToManual: false, canSwitchToAirwallex: back === null, cannotSwitchReason: back ? back.message : null, switchNeedsCheck: false };
  }
  const block = toManualBlock(p, hasLiveRecord);
  return { canSwitchToManual: block === null, canSwitchToAirwallex: false, cannotSwitchReason: block ? block.message : null, switchNeedsCheck: block === null && needsAirwallexCheck(p) };
}

/** What a read shows where there is no payment yet. */
export const NO_SWITCH_OPTIONS: SwitchOptions = { canSwitchToManual: false, canSwitchToAirwallex: false, cannotSwitchReason: null, switchNeedsCheck: false };
