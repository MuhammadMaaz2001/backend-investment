import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { validateBody, validateParams } from "../middleware/validate";
import * as controller from "./controller";
import {
  correctAgreementTermsSchema,
  correctPartyDetailsSchema,
  envelopeIdParamSchema,
  investmentIdParamSchema,
  signaturePresignSchema,
  signEnvelopeSchema,
} from "./schema";
import { roleGuard } from "../middleware/roleGuard";
import { INVESTOR_ROLES } from "../config/constants";

export const esignRouter = Router();

esignRouter.use(authGuard, roleGuard(INVESTOR_ROLES));

esignRouter.post("/investments/:investmentId/envelope", validateParams(investmentIdParamSchema), controller.start);
esignRouter.get("/envelopes/:envelopeId/preview", validateParams(envelopeIdParamSchema), controller.preview);
esignRouter.get("/envelopes/:envelopeId/party-details", validateParams(envelopeIdParamSchema), controller.getPartyDetails);
esignRouter.patch(
  "/envelopes/:envelopeId/party-details",
  validateParams(envelopeIdParamSchema),
  validateBody(correctPartyDetailsSchema),
  controller.correctPartyDetails,
);
esignRouter.get("/envelopes/:envelopeId/terms", validateParams(envelopeIdParamSchema), controller.getAgreementTerms);
esignRouter.patch(
  "/envelopes/:envelopeId/terms",
  validateParams(envelopeIdParamSchema),
  validateBody(correctAgreementTermsSchema),
  controller.correctAgreementTerms,
);
esignRouter.post(
  "/envelopes/:envelopeId/signature-uploads/presign",
  validateParams(envelopeIdParamSchema),
  validateBody(signaturePresignSchema),
  controller.presignSignature,
);
esignRouter.post(
  "/envelopes/:envelopeId/sign",
  validateParams(envelopeIdParamSchema),
  validateBody(signEnvelopeSchema),
  controller.sign,
);
esignRouter.get("/envelopes/:envelopeId/download", validateParams(envelopeIdParamSchema), controller.download);
