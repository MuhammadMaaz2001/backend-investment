import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

/**
 * HTTP basic auth for the API docs on staging (openapi/serve.ts): one username and password from the environment. Both are compared in
 * constant time (as SHA-256 digests, so their lengths leak nothing either); a missing or wrong pair is a 401 asking the browser for them.
 * The credentials are never logged: the logger blanks the Authorization header.
 */
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

export function credentialsMatch(header: string | undefined, username: string, password: string): boolean {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return false;
  const userOk = timingSafeEqual(digest(decoded.slice(0, colon)), digest(username));
  const passwordOk = timingSafeEqual(digest(decoded.slice(colon + 1)), digest(password));
  return userOk && passwordOk;
}

export function requireBasicAuth(credentials: { username: string; password: string }, realm: string): RequestHandler {
  return (req, res, next) => {
    if (credentialsMatch(req.get("authorization"), credentials.username, credentials.password)) return next();
    res.setHeader("WWW-Authenticate", `Basic realm="${realm}", charset="UTF-8"`);
    res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Sign in to read the API documentation." } });
  };
}
