import { ZooApp } from "../../sdk/src/index.ts";
import { checklistHome } from "./checklist.ts";

const baseUrl = process.env.ZOO_URL;
const accessToken = process.env.ZOO_ACCESS_TOKEN;
if (!baseUrl || !accessToken) throw new Error("Set ZOO_URL and ZOO_ACCESS_TOKEN");

const app = new ZooApp({ baseUrl, accessToken });
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

await app.connect(async (event) => {
  const home = checklistHome(event);
  if (home) await app.publish(home);
}, stop.signal);
