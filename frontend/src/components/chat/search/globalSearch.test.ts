import { describe, expect, it } from "vite-plus/test";

import {
  appendSearchItems,
  parseSearchRouteParams,
  beforeFromEndDay,
  endDayFromBefore,
  searchItemKey,
  searchRequestPath,
  type SearchFileItem,
  type SearchMessageItem,
} from "./globalSearch";

const message: SearchMessageItem = {
  id: "m1",
  channel_id: "c1",
  channel_name: "general",
  is_dm: false,
  parent_id: null,
  user_id: "u1",
  author: null,
  snippet: "会議の資料",
  created_at: "2026-11-21T01:02:03.456",
};
const file: SearchFileItem = {
  ...message,
  id: "a1",
  message_id: "m9",
  file_name: "資料.pdf",
  content_type: "application/pdf",
  file_size: 1024,
  width: null,
  height: null,
  is_sensitive: false,
};

describe("parseSearchRouteParams", () => {
  it("restores numeric queries the router parsed as JSON", () => {
    expect(parseSearchRouteParams({ q: 2026 }).q).toBe("2026");
    expect(parseSearchRouteParams({ q: { nested: true } }).q).toBeUndefined();
  });
});

describe("end day", () => {
  it("includes the chosen end day by sending the next day as before", () => {
    expect(beforeFromEndDay("2026-11-30")).toBe("2026-12-01");
    expect(endDayFromBefore("2026-12-01")).toBe("2026-11-30");
    expect(beforeFromEndDay(undefined)).toBeUndefined();
  });
});

describe("searchItemKey", () => {
  it("keeps a message and an attachment with the same id apart", () => {
    expect(searchItemKey(message)).not.toBe(searchItemKey({ ...file, id: message.id }));
  });
});

/** 端末のタイムゾーンを一時的に替える（Node は `TZ` の変更をすぐ反映する）。 */

describe("searchRequestPath", () => {
  it("encodes the query, kind and cursor", () => {
    expect(searchRequestPath("a&b %", "messages", null)).toBe(
      "/api/search?q=a%26b+%25&type=messages",
    );
    const cursor = '{"m":24323,"at":null,"id":null}';
    const url = new URL(searchRequestPath("会議", "files", cursor), "https://zoo.test");
    expect(url.searchParams.get("q")).toBe("会議");
    expect(url.searchParams.get("type")).toBe("files");
    expect(url.searchParams.get("cursor")).toBe(cursor);
  });
});

it("appends pages without duplicating overlapping items", () => {
  const second = { ...message, id: "m2" };
  expect(appendSearchItems([message], [message, second]).map((item) => item.id)).toEqual([
    "m1",
    "m2",
  ]);
});
