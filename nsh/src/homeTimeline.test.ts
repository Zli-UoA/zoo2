import { expect, test } from "nsh/test";
import type { HomePost } from "./types";
import {
  countNewHomePosts,
  homeEntryId,
  mergeHomeTimelineWindow,
} from "./homeTimeline";

function post(id: string, entryId: string | null = null, content = id): HomePost {
  return {
    id,
    user_id: "u1",
    user_name: "alice",
    display_name: "Alice",
    content,
    created_at: "2026-12-30 01:00:00.000",
    apub: true,
    visibility: "public",
    channel_id: null,
    channel_name: null,
    remote: false,
    avatar_url: null,
    parent_id: null,
    parent: null,
    likes: 0,
    liked: false,
    my_reaction: null,
    reactions: [],
    replies: 0,
    reposts: 0,
    reposted: false,
    reposted_by: null,
    entry_id: entryId,
    quote: null,
    media: [],
    tree_depth: null,
  };
}

test("home timeline uses repost entry ids and counts the new prefix", () => {
  const repost = post("p1", "entry-1");
  expect(homeEntryId(repost)).toBe("entry-1");
  expect(homeEntryId(post("p2"))).toBe("p2");
  expect(
    countNewHomePosts(
      [post("n1"), post("n2"), repost, post("p2")],
      [post("p1", "entry-1"), post("p2")],
    ),
  ).toBe(2);
  expect(countNewHomePosts([post("n1"), post("n2")], [post("p2")])).toBe(2);
  expect(countNewHomePosts([post("p1"), post("p2")], [post("p1")])).toBe(0);
});

test("home timeline keeps older pages when prepending a refreshed head", () => {
  const history = post("old-1");
  const tail = post("old-2");
  const current = [post("p1"), post("p2"), history, tail];
  const refreshedP2 = post("p2", null, "edited");
  const refreshedHead = [post("new-1"), post("p1"), refreshedP2];
  const merged = mergeHomeTimelineWindow(current, refreshedHead, [], [], false);
  expect(merged.map((entry) => entry.id)).toEqual([
    "new-1",
    "p1",
    "p2",
    "old-1",
    "old-2",
  ]);
  expect(merged[2].content).toBe("edited");
  expect(merged[3]).toBe(history);
  expect(merged[4]).toBe(tail);
  expect(merged[1]).toBe(current[0]);
});

test("home timeline applies visible updates and removes deleted visible rows", () => {
  const a = post("a");
  const b = post("b");
  const c = post("c");
  const refreshedB = post("b", null, "updated");
  const merged = mergeHomeTimelineWindow(
    [a, b, c],
    [post("a")],
    ["a", "b", "c"],
    [refreshedB],
    true,
  );
  expect(merged.map((entry) => entry.id)).toEqual(["a", "b"]);
  expect(merged[1]).toBe(refreshedB);
});

test("home timeline defers a disjoint head while scrolled away, then replaces at top", () => {
  const a = post("a");
  const b = post("b");
  const current = [a, b];
  const head = [post("new-1"), post("new-2")];
  const kept = mergeHomeTimelineWindow(current, head, [], [], false);
  expect(kept).toEqual(current);
  expect(kept[0]).toBe(a);
  const replaced = mergeHomeTimelineWindow(current, head, [], [], true);
  expect(replaced.map((entry) => entry.id)).toEqual(["new-1", "new-2"]);
});

test("home timeline accepts an authoritative complete window", () => {
  const merged = mergeHomeTimelineWindow(
    [post("a"), post("b"), post("c")],
    [post("a")],
    ["a", "b", "c"],
    [],
    true,
  );
  expect(merged.map((entry) => entry.id)).toEqual(["a"]);
});
