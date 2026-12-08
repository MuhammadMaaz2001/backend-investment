import { Request, Response } from "express";
import * as service from "./service";
import * as bank from "./bank/service";
import { cancelBankAccountChange, confirmBankAccountChange, resendBankChangeCode, submitBankAccountChange } from "./bank/changes";

// Never log req.body in this file: it carries the account number or IBAN, and the confirmation code.

export async function getOwn(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  res.status(200).json(await bank.getOwnBankAccount(investor.id));
}

export async function requirements(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  res.status(200).json(await bank.getOwnBankRequirements(investor.id, (req.validated!.query as { country: string }).country));
}

export async function submit(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  const outcome = await submitBankAccountChange({ investorId: investor.id, ip: req.ip ?? null }, req.body);
  res.status(outcome.status === "pending_confirmation" ? 202 : 200).json({ outcome });
}

export async function confirm(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  res.status(200).json(await confirmBankAccountChange({ investorId: investor.id, userId: req.user!.sub, ip: req.ip ?? null }, req.params.changeId as string, req.body.code));
}

export async function resend(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  res.status(200).json(await resendBankChangeCode({ investorId: investor.id, ip: req.ip ?? null }, req.params.changeId as string));
}

export async function cancel(req: Request, res: Response) {
  const investor = await service.resolveOwnInvestorProfile(req.user!.sub);
  res.status(200).json(await cancelBankAccountChange({ investorId: investor.id, userId: req.user!.sub, ip: req.ip ?? null }, req.params.changeId as string));
}

export async function adminGet(req: Request, res: Response) {
  res.status(200).json(await bank.getInvestorBankAccountForAdmin(req.params.investorId as string));
}
