import "../../styles.css";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { http, HttpResponse } from "msw";
import { mockServer, startMockServer } from "../../test/browser-setup";
import { ActivityPubContent, ActivityPubEmoji, ActivityPubText } from "./ActivityPubEmoji";

vi.mock("../../lib/electric/collections-context", () => ({
  useOptionalCollections: () => ({ config: { apiBaseUrl: "http://localhost:8000" } }),
}));

it.each([16, "1.5em"])(
  "keeps the wide emoji slot when the image fails at size %s",
  async (size) => {
    await startMockServer();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      http.get("*/api/activitypub/emoji-images/:id", async () => {
        await pending;
        return new HttpResponse(null, { status: 404 });
      }),
    );
    const imageId = "a".repeat(63) + (typeof size === "number" ? "1" : "2");
    render(
      <div style={{ fontSize: 14 }}>
        <ActivityPubEmoji
          emoji={{ image_id: imageId, name: ":wide:", url: "", width: 120, height: 40 }}
          size={size}
        />
        <span data-testid="following">After</span>
      </div>,
    );
    await document.fonts.ready;
    const image = screen.getByRole("img", { name: ":wide:" });
    const initial = image.parentElement!.getBoundingClientRect();
    const following = screen.getByTestId("following").getBoundingClientRect();
    expect(initial.width / initial.height).toBeCloseTo(3);
    // Measure the reserved slot before the browser error event, independently
    // of lazy-loading and network scheduling on the CI worker.
    fireEvent.error(image);
    release();
    await waitFor(() =>
      expect(screen.queryByRole("img", { name: ":wide:" })).not.toBeInTheDocument(),
    );
    const fallback = screen.getByText(":wide:").getBoundingClientRect();
    expect(fallback.width).toBe(initial.width);
    expect(fallback.height).toBe(initial.height);
    expect(screen.getByTestId("following").getBoundingClientRect().left).toBe(following.left);
    expect(screen.getByTestId("following").getBoundingClientRect().top).toBe(following.top);
  },
);

it("preserves a remote Kitchen-named Emoji tag instead of replacing its image", async () => {
  await startMockServer();
  const imageId = "b".repeat(64);
  mockServer.use(
    http.get("*/api/activitypub/emoji-images/:id", () => new HttpResponse(null, { status: 204 })),
  );
  render(
    <ActivityPubContent
      text=":kitchen_1f431_1f600:"
      emojis={[
        {
          name: ":kitchen_1f431_1f600:",
          image_id: imageId,
          url: "https://peer.example/custom-cat.png",
        },
      ]}
    />,
  );
  const image = screen.getByRole("img", { name: ":kitchen_1f431_1f600:" });
  expect(image.getAttribute("src")).toBe(
    `http://localhost:8000/api/activitypub/emoji-images/${imageId}`,
  );
});

it.each([":blobcat:", ":blobcat@emoji.example:"])(
  "renders %s in display names and MFM without changing code spans",
  (name) => {
    const emoji = { image_id: "a".repeat(64), name, url: "" };
    render(
      <>
        <ActivityPubText text={`Alice ${name}`} emojis={[emoji]} />
        <ActivityPubContent text={`**${name}** \`${name}\``} emojis={[emoji]} />
      </>,
    );
    expect(screen.getAllByRole("img", { name })).toHaveLength(2);
    expect(screen.getByText(name).tagName).toBe("CODE");
  },
);

it("matches the instance in a shortcode against the ID of a bare Emoji tag", () => {
  const code = ":blobcat@emoji.example:";
  const emoji = {
    image_id: "a".repeat(64),
    name: ":blobcat:",
    id: "https://emoji.example/emojis/blobcat",
    url: "https://cdn.example/blobcat.png",
  };
  render(
    <>
      <ActivityPubText text={code} emojis={[emoji]} />
      <ActivityPubContent text={code} emojis={[emoji]} />
    </>,
  );
  expect(screen.getAllByRole("img", { name: code })).toHaveLength(2);
});
