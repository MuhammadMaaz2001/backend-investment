import { Request, Response } from "express";
import * as service from "./service";
import { getDisclaimerForInvestor } from "../pools/settings";
import { recordFundsReceived } from "./activation";
import { declarePaymentSent as declarePaymentSentService } from "./paymentSent";
import { generatePaymentInstructions } from "./paymentInstructions";
import { cancelDraftInvestment } from "./cancel";
import { auditContextOf } from "../lib/auditLog";

function investmentIdParam(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}

function metaFrom(req: Request) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? null };
}

export async function commit(req: Request, res: Response) {
  const { resumed, ...result } = await service.commit(req.user!.sub, req.body);
  // 200 when handing back an already-existing draft (resume), 201 only when a new row was
  // actually created — see service.ts's commit() for why resuming skips validation entirely.
  res.status(resumed ? 200 : 201).json(result);
}

export async function list(req: Request, res: Response) {
  const result = await service.listMine(req.user!.sub);
  res.status(200).json(result);
}

export async function poolingDisclaimer(_req: Request, res: Response) {
  res.status(200).json(await getDisclaimerForInvestor());
}

export async function get(req: Request, res: Response) {
  const result = await service.getMine(req.user!.sub, investmentIdParam(req));
  res.status(200).json(result);
}

export async function update(req: Request, res: Response) {
  const result = await service.updateDraft(req.user!.sub, investmentIdParam(req), req.body);
  res.status(200).json(result);
}

export async function fundingInstructions(req: Request, res: Response) {
  const result = await service.getFundingInstructions(req.user!.sub, investmentIdParam(req));
  res.status(200).json(result);
}

export async function declarePaymentSent(req: Request, res: Response) {
  const result = await declarePaymentSentService(req.user!.sub, investmentIdParam(req));
  res.status(200).json(result);
}

export async function cancel(req: Request, res: Response) {
  const result = await cancelDraftInvestment(auditContextOf(req), investmentIdParam(req));
  res.status(200).json(result);
}

export async function paymentInstructions(req: Request, res: Response) {
  const { bytes, filename } = await generatePaymentInstructions(req.user!.sub, investmentIdParam(req));
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  // Personal financial details — never let a shared cache or the browser keep a copy around.
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(Buffer.from(bytes));
}

// Local/manual testing entry point — retired as "the" real path by Slice 3, 6.7's Airwallex
// webhook (payments/), which now calls activation.ts's recordFundsReceived directly. Kept,
// unchanged, for testing without a live webhook/ngrok tunnel. Its router (devRoutes.ts) is mounted only when
// `isProduction` is false, so in production the path does not exist; it is admin-only besides — see CLAUDE.md's payments-webhook entry.
export async function devRecordFundsReceived(req: Request, res: Response) {
  const result = await recordFundsReceived(
    req.user!.sub,
    req.user!.roles,
    investmentIdParam(req),
    req.body.amountReceived,
    metaFrom(req),
  );
  res.status(200).json(result);
}
