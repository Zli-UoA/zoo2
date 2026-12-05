import { expect, it, vi } from "vite-plus/test";
import type { ChannelNoteSummary } from "../../../lib/api/channelNotes";
import { fetchAllActiveNotePages } from "./activeNotePages";

const page = Array.from(
  { length: 50 },
  (_, index) =>
    ({
      id: `note-${index}`,
      position: index,
      order_token: "token-a",
    }) as ChannelNoteSummary,
);

it("deduplicates rows and continues from each page cursor", async () => {
  const fetchPage = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce([page[0], { ...page[0], id: "tail", position: 50 }]);
  const result = await fetchAllActiveNotePages(fetchPage, () => {});
  expect(result).toHaveLength(51);
  expect(result[50]!.id).toBe("tail");
  expect(fetchPage.mock.calls).toEqual([[undefined], ["token-a 49 note-49"]]);
});

it("restarts from the first page for at most two cursor conflicts", async () => {
  const restartedPage = page.map((note, index) => ({
    ...note,
    id: `restarted-${index}`,
    order_token: "token-b",
  }));
  const fetchPage = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ status: 409 })
    .mockResolvedValueOnce(restartedPage)
    .mockResolvedValueOnce([]);
  expect(await fetchAllActiveNotePages(fetchPage, () => {})).toEqual(restartedPage);
  expect(fetchPage.mock.calls).toEqual([
    [undefined],
    ["token-a 49 note-49"],
    [undefined],
    ["token-b 49 restarted-49"],
  ]);
  const failing = vi.fn().mockRejectedValue({ status: 409 });
  await expect(fetchAllActiveNotePages(failing, () => {})).rejects.toEqual({ status: 409 });
  expect(failing).toHaveBeenCalledTimes(3);
});

it("rejects a non-progressing cursor instead of accepting an incomplete list", async () => {
  const fetchPage = vi.fn().mockResolvedValue(page);
  await expect(fetchAllActiveNotePages(fetchPage, () => {})).rejects.toThrow(
    "cursor did not advance",
  );
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it("checks request ownership before starting another page or retry", async () => {
  const fetchPage = vi.fn().mockResolvedValue(page);
  const abort = new DOMException("Aborted", "AbortError");
  await expect(
    fetchAllActiveNotePages(fetchPage, () => {
      throw abort;
    }),
  ).rejects.toBe(abort);
  expect(fetchPage).toHaveBeenCalledTimes(1);
});
