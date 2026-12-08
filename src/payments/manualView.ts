import { z } from "zod";
import type { PaymentTransaction } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { actorEntity, resolveActors, type ActorRef } from "../lib/actors";
import { env } from "../config/env";
import { NO_SWITCH_OPTIONS, switchOptionsFor, type SwitchOptions } from "./switchRules";

/**
 * What an admin sees of a payment's channel on a payout line or a refund: `paymentChannel`, and, once it was recorded as paid by hand, who
 * recorded it and who confirmed it and what they entered. Admin responses only: no investor or agent response carries any of it (the
 * investor-visibility guard tests hold that).
 */

export const manualPaymentViewSchema = z.object({
  paidOn: z.string().nullable(),
  sendingAccount: z.string().nullable(),
  bankReference: z.string().nullable(),
  fee: z.string().nullable(),
  note: z.string().nullable(),
  recordedBy: actorEntity.nullable(),
  confirmedBy: actorEntity.nullable(),
});

export type ManualPaymentView = z.infer<typeof manualPaymentViewSchema>;

/** The fields every admin read of an outbound payment carries beside `manual`: how it is paid and whether it can be moved (payments/switchRules.ts). */
export const switchOptionsFields = {
  canSwitchToManual: z.boolean().meta({ description: "True when 'Pay manually instead' would be accepted now. Read-only: the same rules POST /admin/payments/outbound/{paymentId}/pay-manually enforces." }),
  canSwitchToAirwallex: z.boolean().meta({ description: "True when the payment is on the manual rail and 'Send through Airwallex instead' would be accepted now (a connected server, nothing recorded or waiting)." }),
  cannotSwitchReason: z.string().nullable().meta({ description: "Why neither switch is possible, in a plain sentence; null when one is." }),
  switchNeedsCheck: z.boolean().meta({ description: "True when canSwitchToManual is offered but the request will first ask Airwallex whether it already holds a live transfer for this payment (a send was attempted, or it failed); that answer can still refuse it." }),
};

export interface PaymentChannelView extends SwitchOptions {
  paymentChannel: "airwallex" | "manual";
  manual: ManualPaymentView | null;
}

/** What a read spreads into a payment's view when nothing was loaded for it. */
export const NO_PAYMENT_VIEW: PaymentChannelView = { paymentChannel: "airwallex", manual: null, ...NO_SWITCH_OPTIONS };

type PaymentForView = Pick<PaymentTransaction, "id" | "channel" | "status" | "airwallexRef" | "sendClaimedAt" | "sendAttempts" | "paidOn" | "sendingAccount" | "bankReference" | "fees" | "manualNote" | "manualRecordedBy" | "manualRequestId">;

export async function manualViewsFor(payments: (PaymentForView | null)[]): Promise<Map<string, PaymentChannelView>> {
  const rows = payments.filter((p): p is PaymentForView => p !== null);
  const requestIds = rows.map((p) => p.manualRequestId).filter((v): v is string => Boolean(v));
  const requests = requestIds.length ? await prisma.approvalRequest.findMany({ where: { id: { in: requestIds } }, select: { id: true, checker: true } }) : [];
  const checkerOf = new Map(requests.map((r) => [r.id, r.checker]));
  const actors = await resolveActors(prisma, [...rows.map((p) => p.manualRecordedBy), ...requests.map((r) => r.checker)]);
  const actor = (id: string | null | undefined): ActorRef | null => (id ? (actors.get(id) ?? { id, name: null, email: null }) : null);

  // Which payments have a manual record waiting, in one query.
  const live = rows.length ? await prisma.manualPaymentRecordItem.findMany({ where: { paymentTransactionId: { in: rows.map((p) => p.id) }, active: true }, select: { paymentTransactionId: true } }) : [];
  const waiting = new Set(live.map((i) => i.paymentTransactionId));

  const out = new Map<string, PaymentChannelView>();
  for (const p of rows) {
    const channel = p.channel === "manual" ? "manual" : "airwallex";
    out.set(p.id, {
      ...switchOptionsFor(p, waiting.has(p.id), env.AIRWALLEX_CONNECTED),
      paymentChannel: channel,
      manual: p.manualRequestId
        ? {
            paidOn: p.paidOn ? p.paidOn.toISOString().slice(0, 10) : null,
            sendingAccount: p.sendingAccount,
            bankReference: p.bankReference,
            fee: p.fees ? p.fees.toFixed(2) : null,
            note: p.manualNote,
            recordedBy: actor(p.manualRecordedBy),
            confirmedBy: actor(checkerOf.get(p.manualRequestId)),
          }
        : null,
    });
  }
  return out;
}
