import { Request, Response, NextFunction } from "express";
import { ZodError, ZodType } from "zod";
import { ValidationError } from "../errors/AppError";

/** The specific refusal code an issue carries (`params.errorCode`, e.g. lib/latinName.ts's NAME_NOT_LATIN), else the generic one. */
function validationErrorOf(error: ZodError): ValidationError {
  const codeOf = (i: (typeof error.issues)[number]) => (i.code === "custom" && typeof i.params?.errorCode === "string" ? (i.params.errorCode as string) : undefined);
  const code = error.issues.map(codeOf).find((c) => c !== undefined);
  return new ValidationError(error.flatten(), code);
}

export function validateBody(schema: ZodType) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(validationErrorOf(result.error));
    }
    req.body = result.data;
    next();
  };
}

// req.query is a getter in Express 5 that doesn't reliably retain properties written via
// Object.assign — coerced/defaulted values (e.g. page/pageSize) silently vanish on the next
// read. Stash the parsed result on req.validated instead; controllers read it from there.
export function validateQuery(schema: ZodType) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(validationErrorOf(result.error));
    }
    req.validated = { ...req.validated, query: result.data };
    next();
  };
}

export function validateParams(schema: ZodType) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      return next(validationErrorOf(result.error));
    }
    req.validated = { ...req.validated, params: result.data };
    next();
  };
}
