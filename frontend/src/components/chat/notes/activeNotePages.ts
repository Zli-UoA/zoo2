import {
  activeNotesCursor,
  NOTES_PAGE_SIZE,
  type ChannelNoteSummary,
} from "../../../lib/api/channelNotes";

const MAX_ACTIVE_NOTES = 500;

/** Request cancellation and result application stay with the owner of the list. */
export async function fetchAllActiveNotePages(
  fetchPage: (after?: string) => Promise<ChannelNoteSummary[]>,
  assertCurrent: () => void,
): Promise<ChannelNoteSummary[]> {
  for (let attempt = 0; ; attempt += 1) {
    const items: ChannelNoteSummary[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let after: string | undefined;
    try {
      while (items.length < MAX_ACTIVE_NOTES) {
        const data = await fetchPage(after);
        assertCurrent();
        for (const note of data) {
          if (seenIds.has(note.id)) continue;
          seenIds.add(note.id);
          items.push(note);
        }
        if (data.length < NOTES_PAGE_SIZE || items.length >= MAX_ACTIVE_NOTES) return items;
        const next = activeNotesCursor(data[data.length - 1]!);
        if (seenCursors.has(next)) throw new Error("Active notes cursor did not advance");
        seenCursors.add(next);
        after = next;
      }
      return items;
    } catch (error) {
      assertCurrent();
      if (
        !(
          typeof error === "object" &&
          error !== null &&
          "status" in error &&
          Number(error.status) === 409 &&
          attempt < 2
        )
      )
        throw error;
    }
  }
}
