import { refreshAppSurfaces } from "../../lib/appSurfaceEvents";
import { Select } from "../ui/select";
import { Input } from "../ui/input";
import { MessageCard, parseMessageCard, type CardData } from "./messages/MessageCard";
import { openApp } from "./AppIdentity";
import { Suspense, lazy, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import type { FeedMessage } from "./messages/messageFormat";
import { apiPath } from "../../lib/api/path";
import { appClientContext } from "../../lib/appClientContext";
// 部品の描画は MFM やリンクの描画を伴うので、部品のある画面になったときだけ読み込む
const ComponentTree = lazy(() =>
  import("./components/ComponentTree").then((m) => ({ default: m.ComponentTree })),
);
import { parseComponents } from "./components/parse";
import { AppFileLink } from "./components/AppFileLink";

type Block =
  | { type: "card"; card: CardData }
  | { type: "text"; text: string }
  | { type: "button"; action_id: string; label: string; value?: string }
  | { type: "input"; action_id: string; label: string; required?: boolean }
  | { type: "select"; action_id: string; label: string; options: string[] };
export function parseBlocks(value: unknown): Block[] {
  if (!Array.isArray(value) || value.length > 50) return [];
  return value.filter((b): b is Block => {
    if (!b || typeof b !== "object") return false;
    if (b.type === "card") return parseMessageCard(JSON.stringify(b.card)) !== null;
    if (b.type === "text") return typeof b.text === "string";
    if (
      !["button", "input", "select"].includes(b.type) ||
      typeof b.action_id !== "string" ||
      typeof b.label !== "string"
    )
      return false;
    return (
      b.type !== "select" ||
      (Array.isArray(b.options) && b.options.every((s: unknown) => typeof s === "string"))
    );
  });
}
export function hasCardBlocks(value?: string | null): boolean {
  try {
    return parseBlocks(JSON.parse(value ?? "[]")).some((b) => b.type === "card");
  } catch {
    return false;
  }
}
/**
 * App の画面（ホーム・モーダル・一時メッセージ）とメッセージの部品。
 * `blocks` は保存した文書（`{"components":[...]}` か旧形式の `{"blocks":[...]}`）か、旧形式の配列。
 */
export function AppBlocks(props: Parameters<typeof LegacyBlocks>[0]) {
  const doc = parseComponents(props.blocks);
  if (doc)
    return (
      <Suspense fallback={null}>
        <ComponentTree
          document={doc}
          appId={props.appId}
          surfaceId={props.surfaceId}
          messageId={props.messageId}
          channelId={props.channelId}
          submit={props.submit}
          onDone={props.onDone}
        />
      </Suspense>
    );
  const legacy =
    props.blocks && typeof props.blocks === "object" && !Array.isArray(props.blocks)
      ? (props.blocks as { blocks?: unknown }).blocks
      : props.blocks;
  return <LegacyBlocks {...props} blocks={legacy} />;
}

function LegacyBlocks({
  blocks,
  appId,
  surfaceId,
  messageId,
  channelId,
  submit = false,
  onDone,
}: {
  blocks: unknown;
  appId: string;
  surfaceId?: string;
  messageId?: string;
  channelId?: string | null;
  submit?: boolean;
  onDone?: () => void;
}) {
  // i18next's language is the LocaleProvider's locale (the same value AppsDialog sends).
  const { t, i18n } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function invoke(kind: string, actionId?: string, value?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await client.request(apiPath`/api/apps/${appId}/invoke`, {
        method: "POST",
        body: {
          kind,
          surface_id: surfaceId,
          message_id: messageId,
          channel_id: channelId,
          action_id: actionId,
          values: {
            ...values,
            ...(actionId ? { [actionId]: value ?? values[actionId] ?? "" } : {}),
          },
          ...appClientContext(i18n.language),
        },
      });
      refreshAppSurfaces();
      if (kind === "submit") onDone?.();
    } catch {
      setError(t("apps.actionError"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      autoComplete="off"
      className="my-2 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void invoke("submit");
      }}
    >
      {parseBlocks(blocks).map((b, index) => {
        if (b.type === "card") return <MessageCard key={index} card={b.card} attachment />;
        if (b.type === "text")
          return (
            <p key={index} className="whitespace-pre-wrap break-words text-sm">
              {b.text}
            </p>
          );
        if (b.type === "button")
          return (
            <Button
              key={b.action_id}
              type="button"
              size="sm-wrap"
              variant="outline"
              disabled={busy}
              onClick={() => void invoke("action", b.action_id, b.value)}
            >
              {b.label}
            </Button>
          );
        return (
          <label key={b.action_id} className="flex flex-col gap-1 text-sm">
            {b.label}
            {b.type === "input" ? (
              <Input
                required={b.required}
                maxLength={4000}
                value={values[b.action_id] ?? ""}
                onChange={(e) => setValues({ ...values, [b.action_id]: e.target.value })}
              />
            ) : (
              <Select
                className="w-full"
                value={values[b.action_id] ?? ""}
                onChange={(e) => {
                  const value = e.target.value;
                  setValues({ ...values, [b.action_id]: value });
                  if (!submit) void invoke("action", b.action_id, value);
                }}
              >
                <option value="" />
                {b.options.map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </Select>
            )}
          </label>
        );
      })}
      {submit ? (
        <Button type="submit" disabled={busy}>
          {t("apps.submit")}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
export function MessageAppContent({ message }: { message: FeedMessage }) {
  if (
    !message.app_blocks &&
    !message.app_attachments &&
    !message.app_unfurls &&
    !message.components
  )
    return null;
  return <ConnectedMessageAppContent message={message} />;
}
function ConnectedMessageAppContent({ message }: { message: FeedMessage }) {
  const shell = useShell();
  const { config } = useCollections();
  const { t } = useTranslation();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [error, setError] = useState("");
  let unfurls: {
    app_id: string;
    name: string;
    url?: string;
    card?: unknown;
    components?: unknown;
  }[] = [];
  try {
    const value: unknown = JSON.parse(message.app_unfurls ?? "[]");
    if (Array.isArray(value))
      unfurls = value.filter((v) => typeof v?.app_id === "string" && typeof v?.name === "string");
  } catch {
    /* Ignore malformed link metadata. */
  }
  let blocks: unknown = [];
  let files: { id: string; name: string; size?: number | null }[] = [];
  try {
    blocks = JSON.parse(message.app_blocks ?? "[]");
  } catch {
    /* Keep text readable. */
  }
  try {
    const parsed: unknown = JSON.parse(message.app_attachments ?? "[]");
    if (Array.isArray(parsed))
      files = parsed
        .filter((v) => typeof v?.id === "string" && typeof v?.name === "string")
        .map((v) => ({
          id: v.id,
          name: v.name,
          size: typeof v.size_bytes === "number" ? v.size_bytes : null,
        }));
  } catch {
    /* Keep text readable. */
  }
  async function resolveFileUrl(id: string) {
    const result = await client.get<{ url: string }>(apiPath`/api/app-files/${id}/download`);
    if (!result.url.startsWith("https://")) throw new Error("Unsupported file URL");
    return result.url;
  }
  async function download(id: string) {
    try {
      window.open(await resolveFileUrl(id), "_blank", "noopener,noreferrer");
    } catch {
      setError(t("apps.actionError"));
    }
  }
  const doc = parseComponents(message.components);
  const appId = message.app_origin_id || message.app_id;
  return (
    <>
      {doc ? (
        // Webhook と Slack 取り込みの部品は app_origin_id がないので、操作部品は押せない状態で表示する
        <Suspense fallback={null}>
          <ComponentTree
            document={doc}
            appId={message.app_origin_id}
            messageId={message.id}
            channelId={shell.selectedChannelId}
            attachments={files}
          />
        </Suspense>
      ) : null}
      {!doc && appId && parseBlocks(blocks).length ? (
        <AppBlocks
          blocks={blocks}
          appId={appId!}
          messageId={message.id}
          channelId={shell.selectedChannelId}
        />
      ) : null}
      {unfurls.map((unfurl, index) => {
        const unfurlDoc = parseComponents(unfurl.components);
        const card = unfurlDoc ? null : parseMessageCard(JSON.stringify(unfurl.card));
        return card || unfurlDoc ? (
          // 展開ごとの部品の状態（開いている確認など）が、並びが変わっても別の展開へ移らないよう、アプリと URL で区別する
          <div key={`${unfurl.app_id}:${unfurl.url ?? index}`}>
            <button
              className="text-xs text-muted-foreground"
              type="button"
              onClick={() => openApp(unfurl.app_id)}
            >
              {unfurl.name} · APP
            </button>
            {unfurlDoc ? (
              <Suspense fallback={null}>
                <ComponentTree
                  document={unfurlDoc}
                  appId={unfurl.app_id}
                  messageId={message.id}
                  channelId={shell.selectedChannelId}
                />
              </Suspense>
            ) : (
              <MessageCard card={card!} />
            )}
            {unfurl.url && shell.selectedChannelId ? (
              <div className="flex gap-2">
                {(["details", "comments"] as const).map((kind) => (
                  <Button
                    key={kind}
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void client
                        .request(apiPath`/api/apps/${unfurl.app_id}/entities/requests`, {
                          method: "POST",
                          body: {
                            kind,
                            url: unfurl.url,
                            message_id: message.id,
                            channel_id: shell.selectedChannelId,
                          },
                        })
                        .catch(() => setError(t("apps.actionError")));
                    }}
                  >
                    {t(`apps.entity.${kind}`)}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null;
      })}
      {files.map((file) => (
        <AppFileLink key={file.id} file={file} resolveUrl={resolveFileUrl} open={download} />
      ))}
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
}
