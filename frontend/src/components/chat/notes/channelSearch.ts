export type ChannelNotesTab = "active" | "deleted";

export interface ChannelSearch {
  message?: string;
  thread?: string;
  notes?: ChannelNotesTab;
  note?: string;
}

export function validateChannelSearch(search: Record<string, unknown>): ChannelSearch {
  const notes = search.notes === "active" || search.notes === "deleted" ? search.notes : undefined;
  const note =
    notes !== undefined && typeof search.note === "string" && search.note.length > 0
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
