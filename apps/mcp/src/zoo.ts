import { z } from "zod";
import { waitForShared } from "../../../sdk/src/abort.ts";
import { ZooApp, ZooError } from "../../../sdk/src/index.ts";

export const MAX_PAGE = 50;
export const MAX_CONTENT = 2_048;
export const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export const id = z.string().length(36).regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
// Zoo can store client-supplied DM and message IDs in any form accepted by Rust's Uuid.
// MCP clients validate the advertised JSON Schema, which does not carry regex flags.
const hex = "[0-9A-Fa-f]";
const hyphenated = `${hex}{8}(?:-${hex}{4}){3}-${hex}{12}`;
const urn = "[uU][rR][nN]:[uU][uU][iI][dD]:";
export const existingId = z.string().regex(new RegExp(
  `^(?:${hex}{32}|(?:${urn})?${hyphenated}|\\{${hyphenated}\\})(?![\\s\\S])`,
));
const timestamp = z.string().regex(
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/,
);
export const messageCursor = z.strictObject({ created_at: timestamp, id: existingId });

export class ToolError extends Error {}

export function isAccessToken(value: string | undefined): value is string {
  return value?.length === 71 && /^zoo_at_[a-f0-9]{64}$/.test(value);
}

export function isMcpToken(value: string | undefined): value is string {
  return value?.length === 75 && /^zoo_mcp_at_[a-f0-9]{64}$/.test(value);
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const accessToken = env.ZOO_ACCESS_TOKEN;
  if (!isAccessToken(accessToken)) {
    throw new ToolError("Set ZOO_ACCESS_TOKEN to a Zoo App access token.");
  }

  let url: URL;
  try {
    url = new URL(env.ZOO_URL ?? "");
  } catch {
    throw new ToolError("Set ZOO_URL to a Zoo origin.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !(url.protocol === "https:" || (loopback && url.protocol === "http:")) ||
    url.href !== `${url.origin}/`
  ) {
    throw new ToolError("ZOO_URL must be an HTTPS origin or an HTTP loopback origin.");
  }
  return { baseUrl: url.origin, accessToken };
}

// Both the SDK's JSON parser and the Shape reader receive a bounded response.
const fetchZoo: typeof fetch = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: "error", cache: "no-store" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ZooError(response.status, "Zoo App API request failed.");
  }
  if (!response.body) return response;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ToolError("Zoo response exceeded 2 MiB. Try a smaller page.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Response(Buffer.concat(chunks, bytes), {
    status: response.status,
    headers: response.headers,
  });
};

const shapeBoolean = z.union([z.boolean(), z.enum(["t", "f", "true", "false"])]).transform(
  (value) => value === true || value === "t" || value === "true",
);
const channelRow = z.object({
  id: existingId,
  channel_name: z.string().max(255),
  is_dm: shapeBoolean,
  is_private: shapeBoolean,
  archive_at: timestamp.nullable(),
  deleted_at: z.null(),
  encrypted: shapeBoolean.pipe(z.literal(false)),
});
const messageRow = z.object({
  ...messageCursor.shape,
  channel_id: existingId,
  user_id: z.string().max(255),
  parent_id: existingId.nullable(),
  deleted_at: z.null(),
  content: z.string(),
});
const postedMessage = messageRow.pick({ id: true, channel_id: true, parent_id: true });

function page<Row, Cursor>(rows: Row[], limit: number, cursor: (row: Row) => Cursor) {
  return {
    entries: rows.slice(0, limit),
    next_cursor: rows.length > limit ? cursor(rows[limit - 1]) : null,
  };
}

const botAuth = z.object({
  delegated: z.boolean(),
  installation_id: z.string().min(1).max(128),
  scopes: z.array(z.string()).max(128),
});

export function createZoo(
  config: ReturnType<typeof readConfig> & { oauth?: boolean },
  postUrl = config.baseUrl,
  requestSignal?: AbortSignal,
) {
  const app = new ZooApp({ ...config, fetch: fetchZoo });
  const writer = postUrl === config.baseUrl ? app : new ZooApp({
    baseUrl: postUrl, accessToken: config.accessToken, fetch: fetchZoo,
  });
  const mcpAuth = z.object({ client_id: z.string().min(1).max(128), scopes: z.array(z.string()).max(3), expires_at: z.number().int().positive().optional() });
  let botCheck: Promise<z.infer<typeof mcpAuth>> | undefined;

  async function authenticate(signal: AbortSignal) {
    signal.throwIfAborted();
    // HTTP creates a Zoo client per request. Only stdio reuses the client across calls.
    botCheck ??= app.request("GET", "/auth", undefined, requestSignal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .then((result) => {
        if (config.oauth) return mcpAuth.parse(result);
        const auth = botAuth.parse(result);
        if (auth.delegated) throw new ZooError(403, "Use a Bot App token. Delegated user tokens are unsupported.");
        return { client_id: auth.installation_id, scopes: auth.scopes };
      }).catch((error: unknown) => {
        botCheck = undefined;
        throw error;
      });
    return waitForShared(botCheck, signal);
  }

  async function snapshot<Row>(
    name: "channels" | "messages",
    channelId: string | undefined,
    subsets: Record<string, string>[],
    row: z.ZodType<Row>,
    limit: number,
    signal: AbortSignal,
  ) {
    await authenticate(signal);
    const shapeParams: Record<string, string> = { log: "changes_only", replica: "full" };
    if (channelId) shapeParams.channel_id = channelId;

    const initial = await app.shape(name, { ...shapeParams, offset: "now" }, signal);
    const handle = initial.headers.get("electric-handle");
    const offset = initial.headers.get("electric-offset");
    if (!handle || !offset || offset === "now" || offset === "-1") {
      throw new ToolError("Zoo did not provide a Shape position.");
    }
    const message = z.object({ headers: z.object({ operation: z.literal("insert") }), value: row });
    const rows: Row[] = [];
    for (const subset of subsets) {
      const remaining = limit + 1 - rows.length;
      if (remaining === 0) break;
      const response = await app.shape(name, {
        ...shapeParams, ...subset, handle, offset, subset__limit: String(remaining),
      }, signal);
      if (response.headers.get("electric-handle") !== handle) {
        throw new ToolError("Zoo changed the Shape position. Run the read again.");
      }
      const { data } = z.object({ data: z.array(message).max(remaining) }).parse(await response.json());
      rows.push(...data.map(({ value }) => value));
    }
    return rows;
  }

  return {
    authenticate,
    async channels(limit: number, after: string | undefined, signal: AbortSignal) {
      const params: Record<string, string> = { subset__order_by: "id ASC" };
      if (after) {
        params.subset__where = "id > $1";
        params.subset__params = JSON.stringify({ "1": after });
      }
      const rows = await snapshot("channels", undefined, [params], channelRow, limit, signal);
      return page(rows.map(({ id, channel_name, is_dm, is_private, archive_at }) => ({
        id, channel_name, is_dm, is_private, archived: archive_at !== null,
      })), limit, (channel) => channel.id);
    },
    async messages(channelId: string, limit: number, before: z.infer<typeof messageCursor> | undefined, signal: AbortSignal) {
      const base = { subset__order_by: "created_at DESC, id DESC", subset__where: "deleted_at IS NULL" };
      // Electric 1.8.1 does not accept a row comparison. Read adjacent indexed ranges
      // in order, using one Shape position and one combined page budget.
      const subsets = before ? [
        {
          ...base,
          subset__where: "deleted_at IS NULL AND created_at = $1 AND id < $2",
          subset__params: JSON.stringify({ "1": before.created_at, "2": before.id }),
        },
        {
          ...base,
          subset__where: "deleted_at IS NULL AND created_at < $1",
          subset__params: JSON.stringify({ "1": before.created_at }),
        },
      ] : [base];
      const rows = await snapshot("messages", channelId, subsets, messageRow, limit, signal);
      if (rows.some((row) => row.channel_id !== channelId)) {
        throw new ToolError("Zoo returned a message outside the requested channel.");
      }
      return page(rows.map(({ deleted_at: _deletedAt, content, ...message }) => {
        const safeContent = content.replaceAll(config.accessToken, "[redacted]");
        return {
          ...message,
          content: safeContent.slice(0, MAX_CONTENT).replace(/[\uD800-\uDBFF]$/u, ""),
          content_truncated: safeContent.length > MAX_CONTENT,
        };
      }), limit, ({ created_at, id }) => ({ created_at, id }));
    },
    async post(input: { channel_id: string; id: string; content: string; parent_id?: string }, signal: AbortSignal) {
      if (input.content.includes(config.accessToken)) throw new ToolError("Message content contains the App token.");
      await authenticate(signal);
      const result = postedMessage.safeParse(await writer.postMessage(input, signal));
      if (!result.success || result.data.id !== input.id || result.data.channel_id !== input.channel_id) {
        throw new ToolError("Zoo returned an unexpected result.");
      }
      return result.data;
    },
  };
}
