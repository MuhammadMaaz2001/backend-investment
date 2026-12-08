import { Request, Response } from "express";
import { requireStepUp, currentRequestContext } from "../security/stepUp";
import { countRevealAttempt, revealManualDestination } from "./revealDestination";
import { railSettingsForRead, setDefaultOutboundRail } from "./channel";
import { switchPaymentToAirwallex, switchPaymentToManual } from "./channelSwitch";
import { raiseManualPaid, raiseManualReturn, type ManualPaidItemInput } from "./manualPaid";
import { getManualPaymentOptions, raiseManualPayment } from "./manualPayIn";
import { listManualQueue, recentManualAccounts } from "./manualQueue";
import type { ManualQueueQuery } from "./manualSchema";

const meta = (req: Request) => ({ ip: req.ip, userAgent: req.get("user-agent") ?? null });
const admin = (req: Request) => ({ id: req.user!.sub, roles: req.user!.roles });
const paymentIdOf = (req: Request) => (req.validated!.params as { paymentId: string }).paymentId;
const investmentIdOf = (req: Request) => (req.validated!.params as { id: string }).id;

// ---------- settings

export async function getSettings(_req: Request, res: Response) {
  res.status(200).json(await railSettingsForRead());
}

// The super admin alone, with a fresh authenticator code: it decides where every future outgoing payment goes.
export async function setOutboundRail(req: Request, res: Response) {
  await requireStepUp(req.user!.sub, currentRequestContext()?.stepUpCode);
  const body = req.body as { rail: "airwallex" | "manual"; reason: string };
  res.status(200).json(await setDefaultOutboundRail(admin(req), body.rail, body.reason, { ip: req.ip }));
}

// ---------- the queue and the exception switch

export async function queue(req: Request, res: Response) {
  res.status(200).json(await listManualQueue(req.validated!.query as ManualQueueQuery));
}

export async function accounts(_req: Request, res: Response) {
  res.status(200).json(await recentManualAccounts());
}

export async function payManually(req: Request, res: Response) {
  const reason = (req.body as { reason?: string }).reason ?? "Paid by hand instead of through the bank network.";
  res.status(200).json(await switchPaymentToManual(req.user!.sub, paymentIdOf(req), reason, { ip: req.ip }));
}

export async function useAirwallex(req: Request, res: Response) {
  res.status(200).json(await switchPaymentToAirwallex(req.user!.sub, paymentIdOf(req), { ip: req.ip }));
}

// The whole destination of a payment to be paid by hand: every role needs a fresh authenticator code, every attempt is counted, nothing is cached.
export async function revealDestination(req: Request, res: Response) {
  await countRevealAttempt(req.user!.sub);
  await requireStepUp(req.user!.sub, currentRequestContext()?.stepUpCode);
  const result = await revealManualDestination(req.user!.sub, paymentIdOf(req), { ip: req.ip });
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.status(200).json(result);
}

// ---------- recording

type ItemBody = Omit<ManualPaidItemInput, "paymentId">;
const clean = (paymentId: string, b: ItemBody): ManualPaidItemInput => ({ paymentId, paidOn: b.paidOn, sendingAccount: b.sendingAccount, bankReference: b.bankReference ?? null, fee: b.fee ?? null, note: b.note ?? null });

export async function manualPaidBulk(req: Request, res: Response) {
  const body = req.body as { items: (ItemBody & { paymentId: string })[] };
  res.status(201).json(await raiseManualPaid(admin(req), body.items.map((i) => clean(i.paymentId, i)), meta(req)));
}

export async function manualPaidSingle(req: Request, res: Response) {
  res.status(201).json(await raiseManualPaid(admin(req), [clean(paymentIdOf(req), req.body as ItemBody)], meta(req)));
}

export async function manualReturned(req: Request, res: Response) {
  res.status(201).json(await raiseManualReturn(admin(req), paymentIdOf(req), req.body as { returnedOn: string; bankReference?: string | null; note?: string | null }, meta(req)));
}

// ---------- pay-in

export async function manualPaymentOptions(req: Request, res: Response) {
  const query = req.validated!.query as { amount?: string };
  res.status(200).json(await getManualPaymentOptions(investmentIdOf(req), query.amount ?? null));
}

export async function manualPayment(req: Request, res: Response) {
  res.status(201).json(await raiseManualPayment(admin(req), investmentIdOf(req), req.body, meta(req)));
}
