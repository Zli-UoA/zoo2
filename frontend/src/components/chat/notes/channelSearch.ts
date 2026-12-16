import { defaultParseSearch } from "@tanstack/react-router";

/** モバイル・TUI のリンクでは数字だけの ID も引用符なし。数値からは元の桁を復元できないため URL の値を使う。 */
export function parseAppSearch(search: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = defaultParseSearch(search);
  if (typeof parsed.message === "number" || typeof parsed.thread === "number") {
    const raw = new URLSearchParams(search);
    for (const key of ["message", "thread"]) {
      if (typeof parsed[key] === "number") parsed[key] = raw.get(key);
    }
  }
  return parsed;
}

/** ノートを開いているときの `?notes=` の値。 */
export type ChannelNotesTab = "active";

export interface ChannelSearch {
  message?: string;
  thread?: string;
  notes?: ChannelNotesTab;
  note?: string;
}

export function validateChannelSearch(search: Record<string, unknown>): ChannelSearch {
  // 削除済みノートの一覧は廃止した。以前の `?notes=deleted` のリンクはノート一覧を開く。
  const notes = search.notes === "active" || search.notes === "deleted" ? "active" : undefined;
  const note =
    search.notes === "active" && typeof search.note === "string" && search.note.length > 0
      ? search.note
      : undefined;
  return {
    message: typeof search.message === "string" ? search.message : undefined,
    thread: typeof search.thread === "string" ? search.thread : undefined,
    notes,
    note,
  };
}

export function stripNotesSearch(
  prev: ChannelSearch,
  overrides?: Pick<ChannelSearch, "message" | "thread">,
): ChannelSearch {
  return {
    message: overrides !== undefined && "message" in overrides ? overrides.message : prev.message,
    thread: overrides !== undefined && "thread" in overrides ? overrides.thread : prev.thread,
    notes: undefined,
    note: undefined,
  };
}
