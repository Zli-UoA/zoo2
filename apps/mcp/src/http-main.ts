import { createHttpServer } from "./http.ts";

const server = createHttpServer();
server.listen(3002, "0.0.0.0");
process.on("SIGTERM", () => server.close());
