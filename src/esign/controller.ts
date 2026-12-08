import { Request, Response } from "express";
import * as service from "./service";

export async function start(req: Request, res: Response) {
  const { investmentId } = req.validated!.params as { investmentId: string };
  const result = await service.startOrResumeEnvelope(req.user!.sub, investmentId);
  res.status(200).json(result);
}

export async function preview(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const pdfBytes = await service.renderPreview(req.user!.sub, envelopeId);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", "inline; filename=agreement-preview.pdf");
  res.status(200).send(pdfBytes);
}

export async function presignSignature(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.presignSignatureUpload(req.user!.sub, envelopeId, req.body);
  res.status(200).json(result);
}

export async function sign(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.signEnvelope(req.user!.sub, envelopeId, req.body, {
    ip: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(200).json(result);
}

export async function download(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.getDownloadUrl(req.user!.sub, envelopeId);
  res.status(200).json(result);
}

export async function getPartyDetails(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.getPartyDetails(req.user!.sub, envelopeId);
  res.status(200).json(result);
}

export async function correctPartyDetails(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.correctPartyDetails(req.user!.sub, envelopeId, req.body, {
    ip: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(200).json(result);
}

export async function getAgreementTerms(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.getAgreementTerms(req.user!.sub, envelopeId);
  res.status(200).json(result);
}

export async function correctAgreementTerms(req: Request, res: Response) {
  const { envelopeId } = req.validated!.params as { envelopeId: string };
  const result = await service.correctAgreementTerms(req.user!.sub, envelopeId, req.body, {
    ip: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(200).json(result);
}
