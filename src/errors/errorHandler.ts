import { Request, Response, NextFunction } from "express";
import { AppError, TooManyRequestsError } from "./AppError";
import { LOGGED_ERROR, logger, type LoggedError } from "../lib/logger";

interface ExposableHttpError {
  statusCode?: number;
  status?: number;
  expose?: boolean;
  message: string;
}

// Express/body-parser raise plain errors (not AppError) for things like malformed JSON —
// e.g. express.json() throws a SyntaxError with statusCode:400, expose:true when the request
// body doesn't parse. `expose: true` is the standard http-errors/body-parser convention for
// "this message is safe to show the client" — without this check every one of those collapsed
// into an opaque 500 (root cause of a real incident: POST /auth/register 500'd on malformed
// JSON with no indication it was a client-side body problem).
function isExposableHttpError(err: unknown): err is ExposableHttpError {
  if (typeof err !== "object" || err === null) return false;
  const e = err as ExposableHttpError;
  const statusCode = e.statusCode ?? e.status;
  return e.expose === true && typeof statusCode === "number" && statusCode >= 400 && statusCode < 500;
}

// For the request's log line (lib/logger.ts): the code, and the message only when it is one we wrote (never details).
function noteForLog(res: Response, error: LoggedError) {
  res.locals[LOGGED_ERROR] = error;
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    noteForLog(res, { code: err.code, message: err.message });
    if (err instanceof TooManyRequestsError) res.setHeader("Retry-After", String(err.retryAfterSeconds));
    return res.status(err.statusCode).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
  }

  if (isExposableHttpError(err)) {
    const statusCode = err.statusCode ?? err.status!;
    // Not our message: a JSON parse error quotes the body it could not read.
    noteForLog(res, { code: "BAD_REQUEST" });
    return res.status(statusCode).json({
      error: { code: "BAD_REQUEST", message: err.message },
    });
  }

  // Through the logger's error serializer: a database error is logged by kind and code only, never with the call's
  // arguments (which can hold personal data), and nothing here ever carries a header.
  logger.error({ err, reqId: (req as Request & { id?: unknown }).id }, "Unhandled error");

  noteForLog(res, { code: "INTERNAL_ERROR" });
  return res.status(500).json({
    error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
  });
}