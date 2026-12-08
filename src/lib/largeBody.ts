import express from "express";
import type { Request } from "express";

// The two writes that carry a legal disclaimer (up to DISCLAIMER_MAX_HTML_CHARS of HTML) are bigger than JSON_BODY_LIMIT.
// app.ts leaves exactly these to `largeJsonBody`, which each route runs AFTER its guards, so nobody unauthenticated can make the
// server read a large body. Everything else keeps JSON_BODY_LIMIT.
const LARGE_BODY_LIMIT = "1mb";

export const largeJsonBody = express.json({ limit: LARGE_BODY_LIMIT });

const LARGE_BODY_ROUTES: { method: string; path: RegExp }[] = [
  { method: "POST", path: /^\/admin\/packages\/?$/ },
  { method: "PATCH", path: /^\/admin\/packages\/[^/]+\/?$/ },
  { method: "PUT", path: /^\/admin\/pools\/settings\/disclaimer\/?$/ },
];

export function isLargeBodyRoute(req: Pick<Request, "method" | "path">): boolean {
  return LARGE_BODY_ROUTES.some((r) => r.method === req.method && r.path.test(req.path));
}
