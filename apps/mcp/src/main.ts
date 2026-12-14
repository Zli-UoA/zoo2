import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./tools.ts";
import { createZoo, readConfig, ToolError } from "./zoo.ts";

try {
  const config = readConfig(process.env);
  const zoo = createZoo(config);
  serveStdio(() => createServer(config.accessToken, zoo), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 128 * 1024 }),
    onerror: () => console.error("Zoo MCP stdio error."),
  });
} catch (error) {
  console.error(error instanceof ToolError ? error.message : "Could not start Zoo MCP.");
  process.exitCode = 1;
}
