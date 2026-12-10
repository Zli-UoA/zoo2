import { createHttpServer, ZOO_MCP_BACKEND } from "./http.ts";

const server = createHttpServer({ postUrl: ZOO_MCP_BACKEND });
server.listen(3002, "0.0.0.0");
process.on("SIGTERM", () => server.close());
