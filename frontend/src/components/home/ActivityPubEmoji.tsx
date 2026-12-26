import { splitEmojiShortcodes } from "../../lib/emoji/shortcodes";
import { MfmContent } from "../chat/messages/MfmContent";
import { useState, type CSSProperties } from "react";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import { joinUrl, resolvePublicConfig } from "../../lib/config";
import { emojiImageStyle } from "../../lib/emoji/dimensions";
export interface CustomEmoji {
  width?: number | null;
  height?: number | null;
  name: string;
  url: string;
  id?: string | null;
  image_id: string;
  local?: boolean;
  category?: string;
  aliases?: string[];
}
function findEmoji(emojis: CustomEmoji[], code: string): CustomEmoji | undefined {
  const exact = emojis.find((emoji) => emoji.name === code);
  if (exact) return exact;
  const qualified = /^:([A-Za-z0-9_+-]+)@([A-Za-z0-9.-]+):$/.exec(code);
  if (!qualified) return undefined;
  const [, name, host] = qualified;
  const matches = emojis.filter((emoji) => {
    if (emoji.name !== `:${name}:` || !emoji.id) return false;
    try {
      return new URL(emoji.id).hostname === host?.toLowerCase();
    } catch {
      return false;
    }
  });
  const first = matches[0];
  return first && matches.every((emoji) => emoji.image_id === first.image_id)
    ? { ...first, name: code }
    : undefined;
}
export function ActivityPubEmoji({
  emoji,
  className = "inline-block size-[1.3em] align-middle",
  size = "1.3em",
}: {
  emoji: CustomEmoji;
  className?: string;
  size?: string | number;
}) {
  const apiBaseUrl =
    useOptionalCollections()?.config.apiBaseUrl ?? resolvePublicConfig().apiBaseUrl;
  const [failed, setFailed] = useState<string | null>(null);
  const dimensions = emojiImageStyle(emoji, size);
  // カスタムプロパティは React が数値に px を付けないので、ここで文字列に直す。
  const px = (value: string | number | undefined) =>
    typeof value === "number" ? `${value}px` : value;
  const style = {
    "--emoji-height": px(dimensions.height),
    "--emoji-width": px(dimensions.width),
    "--emoji-max-width": px(dimensions.maxWidth),
  } as CSSProperties;
  const local = emoji.local && (/^https?:\/\//.test(emoji.url) || /^\/(?!\/)/.test(emoji.url));
  if (!local && !/^[a-f0-9]{64}$/.test(emoji.image_id)) return <span>{emoji.name}</span>;
  const src = local
    ? emoji.url.startsWith("/")
      ? joinUrl(apiBaseUrl, emoji.url)
      : emoji.url
    : joinUrl(apiBaseUrl, `/api/activitypub/emoji-images/${emoji.image_id}`);
  return (
    <span
      className={`inline-block ${className} h-(--emoji-height) w-(--emoji-width) max-w-(--emoji-max-width) overflow-hidden whitespace-nowrap`}
      style={style}
      title={emoji.name}
    >
      {failed === emoji.image_id ? (
        emoji.name
      ) : (
        <img
          src={src}
          alt={emoji.name}
          className="block h-full w-full object-contain"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(emoji.image_id)}
        />
      )}
    </span>
  );
}
function remoteActorHost(actor?: string) {
  if (!actor) return undefined;
  try {
    const url = new URL(actor);
    return url.protocol === "https:" ? url.host : undefined;
  } catch {
    return undefined;
  }
}

/** Same MFM parser and rendering as channels, retaining remote emoji proxy/fallbacks. */
export function ActivityPubContent({
  text,
  emojis,
  remoteActor,
}: {
  text: string;
  emojis?: CustomEmoji[];
  remoteActor?: string;
}) {
  return (
    <MfmContent
      content={text}
      remoteHost={remoteActorHost(remoteActor)}
      emojis={
        emojis === undefined
          ? undefined
          : Object.fromEntries(emojis.map((emoji) => [emoji.name.replace(/^:|:$/g, ""), emoji]))
      }
      renderEmoji={(name) => {
        const emoji = findEmoji(emojis ?? [], `:${name}:`);
        return emoji ? (
          <ActivityPubEmoji emoji={emoji} className="mfm-custom-emoji" size="1.5em" />
        ) : undefined;
      }}
    />
  );
}
export function ActivityPubText({ text, emojis = [] }: { text: string; emojis?: CustomEmoji[] }) {
  return (
    <>
      {splitEmojiShortcodes(text).map((part, index) => {
        const emoji = findEmoji(emojis, part);
        return emoji ? <ActivityPubEmoji key={`${index}:${emoji.image_id}`} emoji={emoji} /> : part;
      })}
    </>
  );
}
export function FederatedAccount({
  userName,
  actorId,
  remote,
}: {
  userName: string;
  actorId: string;
  remote?: boolean;
}) {
  let host = "";
  if (remote) {
    try {
      host = new URL(actorId).host;
    } catch {
      host = userName.includes("@") ? userName.slice(userName.lastIndexOf("@") + 1) : "";
    }
  }
  const name =
    host && userName.endsWith(`@${host}`) ? userName.slice(0, -host.length - 1) : userName;
  return (
    <span className="break-all">
      <span className="text-foreground">@{name}</span>
      {host ? <span className="text-muted-foreground">@{host}</span> : null}
    </span>
  );
}
