import type { Server } from "node:http";

/**
 * Time limits on the HTTP server. Node's defaults let a client hold a connection open for five minutes while it
 * trickles a request in (a slow-loris holds a socket per request); this API's requests are all short — uploads go
 * straight to storage, not through it — so the whole request, headers included, gets a bound.
 *
 *   headersTimeout   how long the client has to finish sending the request headers
 *   requestTimeout   how long to receive the whole request (headers + body)
 *   keepAliveTimeout idle connection time; kept above a typical load balancer's idle timeout (60 s) so the proxy, not
 *                    this server, is the one that closes an idle connection
 */
export function applyServerTimeouts(server: Server, requestTimeoutMs: number): void {
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = Math.min(30_000, requestTimeoutMs);
  server.keepAliveTimeout = 65_000;
}
