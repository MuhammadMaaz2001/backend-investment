import type { Router } from "express";
import { app } from "../../src/app";
import { DEV_ROUTER_MOUNTS, ROUTER_MOUNTS, WEBHOOK_MOUNT } from "../../src/routerMounts";
import { authGuard, enrollmentGuard } from "../../src/middleware/authGuard";

/**
 * Every route the app serves, with the guard that stands in front of it, read off the real routers (not a hand-kept list).
 * Shared by tests/security/route-inventory.test.ts (who may call what) and tests/openapi/audiences.test.ts (which portal each is for).
 */

type Handler = ((...args: never[]) => unknown) & { roles?: string[]; rateLimitName?: string; liveCheck?: boolean };
interface Layer {
  name: string;
  handle: Handler & { stack?: Layer[] };
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> };
}

export interface RouteInfo {
  method: string;
  path: string;
  auth: "none" | "bearer" | "enrollment";
  roles: string[] | null;
  limits: string[];
  /** The route re-reads the account from the database (middleware/liveAdminGuard.ts). */
  live: boolean;
}

function join(mount: string, path: string): string {
  return (mount + (path === "/" ? "" : path)).replace(/\/+$/, "") || "/";
}

export function walk(router: Router, mount: string): RouteInfo[] {
  const routes: RouteInfo[] = [];
  const inherited: Handler[] = []; // router.use(...) middleware that precedes the routes after it
  for (const layer of (router as unknown as { stack: Layer[] }).stack) {
    if (!layer.route) {
      inherited.push(layer.handle);
      continue;
    }
    const handlers = [...inherited, ...layer.route.stack.map((s) => s.handle)];
    const roleLists = handlers.filter((h) => Array.isArray(h.roles)).map((h) => h.roles as string[]);
    // Every roleGuard in front of the route must pass, so the effective list is their intersection.
    const roles = roleLists.length === 0 ? null : roleLists.reduce((acc, list) => acc.filter((r) => list.includes(r))).sort();
    const auth = handlers.includes(authGuard as unknown as Handler) ? "bearer" : handlers.includes(enrollmentGuard as unknown as Handler) ? "enrollment" : "none";
    const limits = handlers.filter((h) => h.rateLimitName).map((h) => h.rateLimitName as string);
    const live = handlers.some((h) => h.liveCheck === true);
    for (const method of Object.keys(layer.route.methods)) {
      routes.push({ method: method.toUpperCase(), path: join(mount, layer.route.path), auth, roles, limits, live });
    }
  }
  return routes;
}

export function routeInventory(): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const layer of (app as unknown as { router: { stack: Layer[] } }).router.stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        routes.push({ method: method.toUpperCase(), path: layer.route.path, auth: "none", roles: null, limits: [], live: false });
      }
    }
  }
  for (const { path, router } of [WEBHOOK_MOUNT, ...DEV_ROUTER_MOUNTS, ...ROUTER_MOUNTS]) routes.push(...walk(router, path));
  return routes.sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));
}

export const routeKey = (r: RouteInfo) => `${r.method} ${r.path}`;
