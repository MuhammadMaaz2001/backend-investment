import { Request, Response } from "express";
import * as service from "./adminService";
import { auditContextOf } from "../lib/auditLog";
import { listDataBindings } from "./merge";
import { raiseTemplatePublish } from "./templatePublish";
import { renderTemplatePreview } from "./templatePreview";
import { getPackageAgreementTemplate, setPackageAgreementTemplate } from "./packageAgreement";
import type { TemplatePreviewInput } from "./adminSchema";

function templateId(req: Request): string {
  return (req.validated!.params as { id: string }).id;
}
function fieldId(req: Request): string {
  return (req.validated!.params as { id: string; fieldId: string }).fieldId;
}
function roleId(req: Request): string {
  return (req.validated!.params as { id: string; roleId: string }).roleId;
}
function investmentId(req: Request): string {
  return (req.validated!.params as { investmentId: string }).investmentId;
}

export async function presignTemplate(req: Request, res: Response) {
  const result = await service.presignTemplateUpload(req.body);
  res.status(200).json(result);
}

export async function registerTemplate(req: Request, res: Response) {
  const result = await service.registerTemplate(req.user!.sub, req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function listTemplates(_req: Request, res: Response) {
  const result = await service.listTemplates();
  res.status(200).json(result);
}

export async function getTemplate(req: Request, res: Response) {
  const result = await service.getTemplateDetail(templateId(req));
  res.status(200).json(result);
}

export async function getTemplateFile(req: Request, res: Response) {
  const { bytes, fileName } = await service.getTemplateFile(templateId(req));
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(bytes);
}

export async function updateTemplate(req: Request, res: Response) {
  const result = await service.updateTemplate(templateId(req), req.body, auditContextOf(req));
  res.status(200).json(result);
}

export async function createVersion(req: Request, res: Response) {
  const result = await service.createVersionFrom(req.user!.sub, templateId(req), req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function previewTemplate(req: Request, res: Response) {
  const { bytes, fileName } = await renderTemplatePreview(templateId(req), req.body as TemplatePreviewInput);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(bytes);
}

export async function publishTemplate(req: Request, res: Response) {
  const result = await raiseTemplatePublish({ id: req.user!.sub, roles: req.user!.roles }, templateId(req), { ...auditContextOf(req), userAgent: req.get("user-agent") ?? null });
  res.status(200).json(result);
}

export async function createRole(req: Request, res: Response) {
  const result = await service.createTemplateRole(templateId(req), req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function updateRole(req: Request, res: Response) {
  const result = await service.updateTemplateRole(templateId(req), roleId(req), req.body, auditContextOf(req));
  res.status(200).json(result);
}

export async function deleteRole(req: Request, res: Response) {
  const result = await service.deleteTemplateRole(templateId(req), roleId(req), auditContextOf(req));
  res.status(200).json(result);
}

export async function createField(req: Request, res: Response) {
  const result = await service.createField(templateId(req), req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function updateField(req: Request, res: Response) {
  const result = await service.updateField(templateId(req), fieldId(req), req.body, auditContextOf(req));
  res.status(200).json(result);
}

export async function deleteField(req: Request, res: Response) {
  const result = await service.deleteField(templateId(req), fieldId(req), auditContextOf(req));
  res.status(200).json(result);
}

export async function dataBindings(_req: Request, res: Response) {
  res.status(200).json({ bindings: listDataBindings() });
}

export async function fieldPresets(_req: Request, res: Response) {
  res.status(200).json(service.listFieldPresets());
}

export async function presignCountersignature(req: Request, res: Response) {
  const result = await service.presignCountersignatureUpload(investmentId(req), req.body);
  res.status(200).json(result);
}

export async function registerCountersignature(req: Request, res: Response) {
  const result = await service.registerCountersignature(investmentId(req), req.user!.sub, req.body, auditContextOf(req));
  res.status(201).json(result);
}

export async function getCountersignature(req: Request, res: Response) {
  const result = await service.getCountersignature(investmentId(req), auditContextOf(req));
  res.status(200).json(result);
}

// The package's agreement (mounted on the admin packages router: /admin/packages/:id/agreement-template).
export async function getPackageAgreement(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await getPackageAgreementTemplate(id));
}

export async function setPackageAgreement(req: Request, res: Response) {
  const { id } = req.validated!.params as { id: string };
  res.status(200).json(await setPackageAgreementTemplate(id, req.body, auditContextOf(req)));
}
