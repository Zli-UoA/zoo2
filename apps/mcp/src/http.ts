import { createServer as createNodeServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { ZooError } from "../../../sdk/src/index.ts";
import { createServer } from "./tools.ts";
import { createZoo, isAccessToken, REQUEST_TIMEOUT_MS } from "./zoo.ts";

export const PUBLIC_ORIGIN = "https://api.zli.chat";
// The Zoo API and MCP endpoint are the same first-party resource. The only
// destinations for a Zoo App token are the production backend's ClusterIP services.
export const ZOO_BACKEND = "http://backend.zoo2.svc.cluster.local:8000";
export const ZOO_MCP_BACKEND = "http://backend-mcp.zoo2.svc.cluster.local:9465";
const MAX_BODY_BYTES = 128 * 1024;
const PRIVATE_RESPONSE = "private, no-store, no-transform";
const logError = () => console.error("Zoo MCP HTTP transport error.");

export function createHttpServer({
  baseUrl = ZOO_BACKEND,
  postUrl = baseUrl,
  origin = PUBLIC_ORIGIN,
}: { baseUrl?: string; postUrl?: string; origin?: string } = {}) {
  const host = new URL(origin).host;
  const handle = toNodeHandler({
    async fetch(request) {
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!isAccessToken(token)) {
        return new Response("Zoo App access token required.", {
          status: 401,
          headers: { "www-authenticate": "Bearer" },
        });
      }

      const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = AbortSignal.any([request.signal, deadline]);
      const zoo = createZoo({ baseUrl, accessToken: token }, postUrl, signal);
      let auth;
      try {
        auth = await zoo.verifyBotToken(signal);
      } catch (error) {
        if (error instanceof ZooError) {
          switch (error.status) {
            case 401: return new Response("Invalid or expired Zoo App token.", {
              status: 401,
              headers: { "www-authenticate": 'Bearer error="invalid_token"' },
            });
            case 403: return new Response("Zoo Bot App token required.", { status: 403 });
            case 429: return new Response("Zoo App rate limit reached.", {
              status: 429,
              headers: { "retry-after": "60" },
            });
          }
        }
        return new Response("Zoo App authentication unavailable.", { status: deadline.aborted ? 504 : 502 });
      }
      const mcp = createMcpHandler(() => createServer(token, zoo, signal), {
        legacy: "stateless",
        maxRequestBodySize: MAX_BODY_BYTES,
        maxSubscriptions: 0,
        onerror: logError,
        // SDK diagnostics may include user-controlled request data.
        logger: { warn: logError },
      });
      const response = await mcp.fetch(request, { authInfo: { token, clientId: auth.installation_id, scopes: auth.scopes } });
      // The SDK supplies its own Cache-Control for SSE. Keep no-store and no-transform on the wire.
      response.headers.set("cache-control", PRIVATE_RESPONSE);
      return response;
    },
  }, { maxRequestBodySize: MAX_BODY_BYTES, onerror: logError });

  const server = createNodeServer({
    maxHeaderSize: 8 * 1024,
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    response.setHeader("cache-control", PRIVATE_RESPONSE);
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200).end("ok");
    } else if (request.headers.host !== host || request.url !== "/mcp") {
      response.writeHead(404).end();
    } else if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      response.writeHead(403).end();
    } else if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
    } else if ((request.headersDistinct.authorization?.length ?? 0) > 1) {
      response.writeHead(401, { "www-authenticate": "Bearer" }).end();
    } else if (request.headers["mcp-session-id"] !== undefined) {
      response.writeHead(400).end("Zoo MCP does not issue session IDs.");
    } else {
      void handle(request, response).catch(() => {
        logError();
        response.destroy();
      });
    }
  });
  server.setTimeout(25_000, (socket) => socket.destroy());
  return server;
}
