import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";

const [manifestPath, bundlePath, label, output] = process.argv.slice(2);
if (!manifestPath || !bundlePath || !label || !output) {
  throw new Error("Usage: node sdk/pack-zap.mjs manifest.json bundle-directory version output.json");
}

const maxBytes = 4 * 1024 * 1024;
const maxRegistrationBytes = 6 * 1024 * 1024;
const extensions = new Set("html css js mjs json svg png jpg jpeg webp gif avif woff woff2 ttf mp3 mp4 wasm".split(" "));
const digest = (value) => createHash("sha256").update(value).digest("hex");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const root = resolve(bundlePath);
const files = new Map();
let bytes = 0;

async function collect(directory, prefix = "") {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + item.name;
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(item.name) || path.length > 240) {
      throw new Error(`Invalid asset path: ${path}`);
    }
    const source = join(directory, item.name);
    if (item.isDirectory()) {
      await collect(source, path + "/");
      continue;
    }
    if (!item.isFile() || !extensions.has(item.name.split(".").at(-1)) || !item.name.includes(".")) {
      throw new Error(`Unsupported asset: ${path}`);
    }
    const data = await readFile(source);
    bytes += data.length;
    if (bytes > maxBytes || files.size >= 256) throw new Error("ZAP bundle exceeds 4 MiB or 256 files");
    files.set(path, data);
  }
}

await collect(root);
if (!bytes || !manifest.entry?.endsWith(".html") || !files.get(manifest.entry)?.length) {
  throw new Error("ZAP requires a nonempty HTML entry file");
}
const paths = [...files.keys()].sort();
const sha256 = digest(paths.map((path) => `${path}\n${digest(files.get(path))}\n`).join(""));
const definition = {
  manifest: { ...manifest, api: 2, bytes, sha256 },
  files: Object.fromEntries(paths.map((path) => [path, files.get(path).toString("base64")])),
};
const registration = JSON.stringify({ label, definition }) + "\n";
if (Buffer.byteLength(registration) > maxRegistrationBytes) {
  throw new Error("ZAP registration exceeds 6 MiB after JSON encoding");
}
await writeFile(output, registration);
