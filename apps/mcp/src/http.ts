import { createServer as createNodeServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, OAuthError, bearerAuthChallengeResponse } from "@modelcontextprotocol/server";
import { ZooError } from "../../../sdk/src/index.ts";
import { createServer } from "./tools.ts";
import { createZoo, isMcpToken, REQUEST_TIMEOUT_MS } from "./zoo.ts";

export const PUBLIC_ORIGIN = "https://api.zli.chat";
// Only this ClusterIP receives credentials for the MCP resource.
export const ZOO_BACKEND = "http://backend-mcp.zoo2.svc.cluster.local:9465";
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource/mcp";
const oauthRoutes = new Map([
  [RESOURCE_METADATA, "GET"], ["/.well-known/oauth-authorization-server", "GET"],
  ["/mcp/oauth/authorize", "GET"], ["/mcp/oauth/register", "POST"],
  ["/mcp/oauth/token", "POST"], ["/mcp/oauth/revoke", "POST"],
]);
const MAX_BODY_BYTES = 128 * 1024;
const PRIVATE_RESPONSE = "private, no-store, no-transform";
const logError = () => console.error("Zoo MCP HTTP transport error.");

export function createHttpServer({
  baseUrl = ZOO_BACKEND,
  postUrl = baseUrl,
  origin = PUBLIC_ORIGIN,
}: { baseUrl?: string; postUrl?: string; origin?: string } = {}) {
  const host = new URL(origin).host;
  const resourceMetadataUrl = origin + RESOURCE_METADATA;
  // Initialize needs a token, but no tool scopes. Let clients discover the options in metadata.
  const challenge = (message: string) => bearerAuthChallengeResponse(new OAuthError("invalid_token", message), {
    resourceMetadataUrl,
  });
  const handle = toNodeHandler({
    async fetch(request) {
      const url = new URL(request.url);
      if (oauthRoutes.has(url.pathname)) {
        const headers = new Headers();
        const contentType = request.headers.get("content-type");
        if (contentType) headers.set("content-type", contentType);
        try {
          const upstream = await fetch(baseUrl + url.pathname + url.search, {
            method: request.method, headers, redirect: "manual",
            body: request.method === "POST" ? await request.arrayBuffer() : undefined,
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          });
          const publicHeaders = new Headers({ "cache-control": PRIVATE_RESPONSE, "referrer-policy": "no-referrer" });
          if (url.pathname !== "/mcp/oauth/authorize") publicHeaders.set("access-control-allow-origin", "*");
          for (const name of ["content-type", "location", "retry-after"]) {
            const value = upstream.headers.get(name);
            if (value) publicHeaders.set(name, value);
          }
          return new Response(upstream.body, { status: upstream.status, headers: publicHeaders });
        } catch {
          return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
        }
      }

      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!isMcpToken(token)) return challenge("A Zoo MCP OAuth access token is required.");

      const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = AbortSignal.any([request.signal, deadline]);
      const zoo = createZoo({ baseUrl, accessToken: token, oauth: true }, postUrl, signal);
      let auth;
      try {
        auth = await zoo.authenticate(signal);
      } catch (error) {
        if (error instanceof ZooError) {
          if (error.status === 401 || error.status === 403) return challenge("Invalid or expired MCP token.");
          if (error.status === 429) return new Response("Zoo MCP rate limit reached.", {
            status: 429, headers: { "retry-after": "60" },
          });
        }
        return new Response("Zoo MCP authentication unavailable.", { status: deadline.aborted ? 504 : 502 });
      }
      const mcp = createMcpHandler(() => createServer(token, zoo, signal), {
        legacy: "stateless",
        maxRequestBodySize: MAX_BODY_BYTES,
        maxSubscriptions: 0,
        onerror: logError,
        // SDK diagnostics may include user-controlled request data.
        logger: { warn: logError },
      });
      const response = await mcp.fetch(request, { authInfo: { token, clientId: auth.client_id, scopes: auth.scopes, resource: new URL(origin + "/mcp"), expiresAt: auth.expires_at, resourceMetadataUrl } });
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
    const path = request.url?.split("?", 1)[0];
    const oauthMethod = path && oauthRoutes.get(path);
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200).end("ok");
    } else if (request.headers.host !== host || !request.url?.startsWith("/") || request.url.startsWith("//")) {
      response.writeHead(404).end();
    } else if (oauthMethod) {
      if (request.method === "OPTIONS" && path !== "/mcp/oauth/authorize") {
        response.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": oauthMethod,
          "access-control-allow-headers": "content-type" }).end();
      } else if (request.method !== oauthMethod) {
        response.writeHead(405, { allow: oauthMethod }).end();
      } else {
        void handle(request, response).catch(() => response.destroy());
      }
    } else if (request.url !== "/mcp") {
      response.writeHead(404).end();
    } else if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      response.writeHead(403).end();
    } else if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
    } else if ((request.headersDistinct.authorization?.length ?? 0) > 1) {
      response.writeHead(401, { "www-authenticate": challenge("Duplicate authorization").headers.get("www-authenticate")! }).end();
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
