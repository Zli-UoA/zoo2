import { expect, open, test } from "nsh/test";

interface StubRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | null;
}

function post(id: string, content: string, createdAt: string) {
  return {
    id,
    user_id: "u2",
    user_name: "bob",
    display_name: "Bob",
    content,
    created_at: createdAt,
    apub: true,
    visibility: "public",
    remote: false,
    replies: 0,
    reposts: 0,
    likes: 0,
  };
}

test("Home live inserts new posts above a scrolled timeline and reveals them", async () => {
  let head = Array.from({ length: 20 }, (_, index) =>
    post(`p-${index}`, `Post ${index}`, `2026-12-30 01:${String(index).padStart(2, "0")}:00.000`),
  );
  let entryRequests = 0;
  const app = await open("./test/HomeLiveFixture.tsx", {
    locale: "en-US",
    network: {
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: head };
      },
      "POST https://zoo.test/api/home/entries": (request: StubRequest) => {
        entryRequests += 1;
        const body = JSON.parse(request.body ?? "{}") as { entries?: string[] };
        const ids = new Set(body.entries ?? []);
        return {
          status: 200,
          body: head.filter((item) => ids.has(item.id)),
        };
      },
    },
  });
  await app.waitFor("text:Post 0");
  await app.scroll("id:home-timeline", 320);
  const anchors = ["Post 2", "Post 3", "Post 4", "Post 5", "Post 6"];
  const anchor = anchors.find((label) => {
    const layout = app.layout(`text:${label}`);
    return layout !== null && !layout.hidden && !layout.clipped;
  });
  expect(anchor).toBeDefined();
  const before = app.layout(`text:${anchor}`);

  head = [
    post("live-1", "Live new post 1", "2026-12-30 02:00:00.000"),
    post("live-2", "Live new post 2", "2026-12-30 02:01:00.000"),
    ...head,
  ];
  await app.press("id:live-trigger");
  await app.waitFor("id:home-new-posts");
  await app.waitFor("text:View new posts (2)");
  expect(entryRequests).toBe(0);
  const after = app.layout(`text:${anchor}`);
  expect(after?.y).toBe(before?.y);

  await app.press("id:home-new-posts");
  await app.waitFor("text:Live new post 1");
  await app.waitFor("id:home-new-posts", { state: "gone" });
  const first = app.layout("text:Live new post 1");
  const second = app.layout("text:Live new post 2");
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first!.y).toBeLessThan(second!.y);
});

test("Home live revalidates visible posts when the head drops them", async () => {
  let head = Array.from({ length: 50 }, (_, index) =>
    post(`p-${index}`, `Post ${index}`, `2026-12-30 01:${String(index % 60).padStart(2, "0")}:00.000`),
  );
  let requestedIds: string[] = [];
  let requestedTimeline: string | null = null;
  const app = await open("./test/HomeLiveFixture.tsx", {
    locale: "en-US",
    network: {
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: head };
      },
      "POST https://zoo.test/api/home/entries": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as {
          entries?: string[];
          timeline?: string;
        };
        requestedIds = body.entries ?? [];
        requestedTimeline = body.timeline ?? null;
        return {
          status: 200,
          body: requestedIds.map((id) =>
            post(id, `Updated ${id}`, "2026-12-30 01:00:00.000"),
          ),
        };
      },
    },
  });
  await app.waitFor("text:Post 0");
  await app.scroll("id:home-timeline", 320);

  head = Array.from({ length: 50 }, (_, index) =>
    post(`fresh-${index}`, `Fresh ${index}`, `2026-12-30 03:${String(index % 60).padStart(2, "0")}:00.000`),
  );
  await app.press("id:live-trigger");
  await app.waitFor("text:View new posts (50)");
  expect(requestedTimeline).toBe("home");
  expect(requestedIds.length).toBeGreaterThan(0);
  await app.waitFor(`text:Updated ${requestedIds[0]}`);

  await app.press("id:home-new-posts");
  await app.waitFor("text:Fresh 0");
  await app.waitFor("id:home-new-posts", { state: "gone" });
});

test("Home live refreshes the head at the top and updates existing post content", async () => {
  let head = [
    post("p-1", "Original first", "2026-12-30 01:00:00.000"),
    post("p-2", "Original second", "2026-12-30 01:01:00.000"),
  ];
  const app = await open("./test/HomeLiveFixture.tsx", {
    locale: "en-US",
    network: {
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: head };
      },
    },
  });
  await app.waitFor("text:Original first");

  head = [
    post("live-top", "Live at top", "2026-12-30 02:00:00.000"),
    post("p-1", "Edited first", "2026-12-30 01:00:00.000"),
    head[1],
  ];
  await app.press("id:live-trigger");
  await app.waitFor("text:Live at top");
  await app.waitFor("text:Edited first");
  expect(app.shows("id:home-new-posts")).toBe(false);
  expect(app.shows("text:Original first")).toBe(false);
  const newest = app.layout("text:Live at top");
  const edited = app.layout("text:Edited first");
  expect(newest).not.toBeNull();
  expect(edited).not.toBeNull();
  expect(newest!.y).toBeLessThan(edited!.y);
});

test("Home live opens only while visible and online", async () => {
  const head = [post("p-1", "Only post", "2026-12-30 01:00:00.000")];
  const app = await open("./test/HomeLiveFixture.tsx", {
    locale: "en-US",
    network: {
      "GET https://zoo.test/api/home*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/home") return { status: 200, body: [] };
        return { status: 200, body: head };
      },
    },
  });
  await app.waitFor("text:active 1 starts 1 stops 0");
  await app.setLifecycle("background");
  await app.waitFor("text:active 0 starts 1 stops 1");
  await app.setLifecycle("active");
  await app.waitFor("text:active 1 starts 2 stops 1");
  await app.setNetworkState({ kind: "none" });
  await app.waitFor("text:active 0 starts 2 stops 2");
  await app.setNetworkState({ kind: "wifi" });
  await app.waitFor("text:active 1 starts 3 stops 2");
});
