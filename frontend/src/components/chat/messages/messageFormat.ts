import { mentionTokens, mfmUrlEnd } from "./mentions";
import type { MegolmCiphertext, MessageDisplayData } from "../../../lib/electric/types";
import type { TFunction } from "i18next";
import { DEFAULT_LOCALE, INTL_LOCALES, type Locale } from "../../../lib/i18n/locale";
import { parseUtcTimestamp } from "../../../lib/timestamps";

/**
 * `messageFeedQuery` の select 結果。`users` の結合がまだ届いていない行では
 * `user_name` / `display_name` が undefined になる（左結合）。
 */
export interface FeedMessage {
  display_data?: MessageDisplayData;
  id: string;
  /** 所属チャンネル。メッセージリンクの作成に使う（フィードの行には必ず入る）。 */
  channel_id?: string;
  user_id: string;
  content: string;
  card?: string | null;
  components?: string | null;
  app_blocks?: string | null;
  app_attachments?: string | null;
  app_unfurls?: string | null;
  app_origin_id?: string | null;
  mcp_app_name?: string | null;
  apub?: boolean;
  apub_visibility?: string | null;
  is_bot?: boolean | null;
  app_id?: string | null;
  avatar_url?: string | null;
  created_at: string;
  updated_at?: string | null;
  deleted_at?: string | null;
  /** 返信先のルートメッセージ。`null` はチャンネル直下。 */
  parent_id: string | null;
  thread_archive_at?: string | null;
  /** 暗号化チャンネルの暗号文。平文の行は `null`（docs/e2ee.md）。 */
  ciphertext?: MegolmCiphertext | null;
  /** 暗号化したセッションの `membership_epoch`（int8 なので文字列）。 */
  epoch?: string | null;
  revision?: number;
  message_kind?: string | null;
  forwarded_message_ids?: string[] | null;
  user_name?: string | null;
  display_name?: string | null;
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

/** 投稿者名。表示名 → ユーザー名 → id の順にフォールバックする。 */
export function authorLabel(message: FeedMessage): string {
  return message.display_name || message.user_name || message.user_id;
}

/** 本文をリンク化するための断片。`text` はそのまま、`link` は href として描く。 */
export type MessageTextSegment = { kind: "text" | "link" | "mention"; value: string };

/**
 * `http(s)` URL の候補。ホスト部の先頭 1 文字を要求して `https://.` のような
 * 断片を拾わない。`<` `>` と引用符・空白で終端し、`javascript:` などはそもそも
 * 開始スキームが合わないため拾わない。`\b` で語中（`foohttps://`）を防ぐ。
 */
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`/.?#][^\s<>"'`]*/gi;

/** 約物だけが残って `https://` になった断片を弾く（ホスト部が 1 文字以上ある）。 */
const URL_HAS_HOST = /^https?:\/\/./i;

/** URL 末尾に紛れ込みやすい約物（日本語の句読点を含む）。 */
const TRAILING_PUNCTUATION = /[.,;:!?、。！？…]+$/;

/** 閉じ括弧 → 対応する開き括弧。URL 内で釣り合っていなければ文の約物とみなす。 */
const CLOSING_BRACKETS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
  "）": "（",
  "】": "【",
  "》": "《",
  "」": "「",
  "』": "『",
  "〕": "〔",
};

function countOccurrences(value: string, char: string): number {
  let total = 0;
  for (const current of value) {
    if (current === char) {
      total += 1;
    }
  }
  return total;
}

/** 文末の約物を URL から落とす。閉じ括弧は対応する開き括弧が無いときだけ落とす。 */
function trimUrlEnd(candidate: string): string {
  let url = candidate.replace(TRAILING_PUNCTUATION, "");
  for (;;) {
    const last = url.at(-1);
    if (!last) {
      return url;
    }
    const opener = CLOSING_BRACKETS[last];
    if (!opener || countOccurrences(url, last) <= countOccurrences(url, opener)) {
      return url;
    }
    url = url.slice(0, -1);
  }
}

/**
 * 本文を素のテキストと URL の断片に分ける。文字列の連結だけで組み立てるため、
 * 描画側で React が値をエスケープし、`href` は常に `http(s)` で始まる。
 */
export function messageTextSegments(
  content: string,
  hasExactName?: (name: string) => boolean,
): MessageTextSegment[] {
  const segments: MessageTextSegment[] = [];
  let cursor = 0;
  for (const match of content.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    // [資料](https://example.org)~~@@alice~~ では、行の強調にもリンクの後の宛先を残す。
    const candidate = match[0];
    const end = candidate.includes("@@")
      ? mfmUrlEnd(candidate, candidate.indexOf("://") + 3)
      : candidate.length;
    const url = trimUrlEnd(candidate.slice(0, end));
    if (!url || !URL_HAS_HOST.test(url)) {
      continue;
    }
    if (start > cursor) {
      segments.push({ kind: "text", value: content.slice(cursor, start) });
    }
    segments.push({ kind: "link", value: url });
    cursor = start + url.length;
  }
  if (cursor < content.length) {
    segments.push({ kind: "text", value: content.slice(cursor) });
  }
  const parts: MessageTextSegment[] =
    segments.length > 0 ? segments : [{ kind: "text", value: content }];
  return parts.flatMap((part): MessageTextSegment[] => {
    if (part.kind !== "text") return [part];
    const result: MessageTextSegment[] = [];
    let position = 0;
    for (const { start, token: original, raw, trimmed } of mentionTokens(part.value)) {
      const exact = raw !== trimmed && !/^(channel|here)$/i.test(trimmed) && hasExactName?.(raw);
      const token = exact ? original : original.replace(/\.+$/, "");
      if (!exact && !trimmed) continue;
      if (start > position) result.push({ kind: "text", value: part.value.slice(position, start) });
      result.push({ kind: "mention", value: token });
      position = start + token.length;
    }
    if (position < part.value.length)
      result.push({ kind: "text", value: part.value.slice(position) });
    return result.length ? result : [part];
  });
}

/**
 * スクリーンリーダーへ `aria-live` で読み上げる新着メッセージの要約。
 * 改行・連続空白は 1 つに畳み、長文は `maxLength` 文字（コードポイント単位）で切る。
 */
export function newMessageAnnouncement(message: FeedMessage, t: TFunction, maxLength = 80): string {
  const collapsed = message.content.replace(/\s+/g, " ").trim();
  const characters = Array.from(collapsed);
  const excerpt =
    characters.length > maxLength ? `${characters.slice(0, maxLength).join("")}…` : collapsed;
  const author = authorLabel(message);
  return excerpt
    ? t("messages.announcement", { author, excerpt })
    : t("messages.announcementAuthor", { author });
}

/** `Date` を時計表示（HH:mm）に整える。 */
export function formatClock(date: Date, locale: Locale = DEFAULT_LOCALE): string {
  return new Intl.DateTimeFormat(INTL_LOCALES[locale], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

/** 端末の暦で、今日なら時刻のみ、今年なら月日、別の年なら年月日を添える。 */
export function formatTime(
  value: string,
  locale: Locale = DEFAULT_LOCALE,
  now: Date = new Date(),
): string {
  const date = parseUtcTimestamp(value);
  if (Number.isNaN(date.getTime())) return value;
  const time = formatClock(date, locale);
  if (isSameLocalDay(date, now)) return time;
  const monthDay = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  const day =
    date.getFullYear() === now.getFullYear()
      ? monthDay
      : `${String(date.getFullYear()).padStart(4, "0")}/${monthDay}`;
  return `${day} ${time}`;
}

/** タイトル属性向けの完全な日時。 */
export function fullTimestamp(value: string, locale: Locale = DEFAULT_LOCALE): string {
  const date = parseUtcTimestamp(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(INTL_LOCALES[locale]);
}

/** 端末ローカルの暦日が同じか。 */
export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** 端末ローカルの暦日キー（YYYY-MM-DD）。並べ替えや比較に使う。 */
export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 日付区切りのラベル。今日/昨日は相対表記、それ以前は「2026年6月10日(水)」。
 * `now` を渡せるようにしてテストを端末タイムゾーンから切り離す。
 */
export function formatRelativeDay(date: Date, now: Date, t: TFunction, locale: Locale): string {
  if (isSameLocalDay(date, now)) {
    return t("dates.today");
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDay(date, yesterday)) {
    return t("dates.yesterday");
  }
  return new Intl.DateTimeFormat(INTL_LOCALES[locale], {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(date);
}

/** メッセージの日付区切りラベル。 */
export function formatDateSeparator(
  value: string,
  t: TFunction,
  locale: Locale,
  now: Date = new Date(),
): string {
  const date = parseUtcTimestamp(value);
  return Number.isNaN(date.getTime()) ? value : formatRelativeDay(date, now, t, locale);
}
