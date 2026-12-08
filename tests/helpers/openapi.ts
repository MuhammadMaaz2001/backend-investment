import { openApiDocument } from "../../src/openapi/document";

/**
 * The OpenAPI document the API describes itself with, as the JSON a client would receive.
 *
 * GET /openapi.json is served in development only (src/app.ts), and the tests run as NODE_ENV=test, so they read the very
 * same object the route serves (its handler is `res.json(openApiDocument)`) instead of asking the route for it.
 * tests/security/environment.test.ts proves the route itself: served in development, absent elsewhere.
 */
export async function getOpenApiDocument(): Promise<{ status: 200; body: any }> {
  return { status: 200, body: JSON.parse(JSON.stringify(openApiDocument)) };
}
