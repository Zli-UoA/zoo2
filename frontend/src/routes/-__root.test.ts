import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { Route } from "./__root";

it("publishes an absolute Open Graph image backed by a public asset", async () => {
  const head = await Route.options.head?.(
    {} as Parameters<NonNullable<typeof Route.options.head>>[0],
  );

  expect(head?.meta).toContainEqual({ property: "og:title", content: "Zoo" });
  expect(head?.meta).toContainEqual({ property: "og:type", content: "website" });
  const imageUrl = "https://zli.chat/icons/icon-512.png";
  expect(head?.meta).toContainEqual({ property: "og:image", content: imageUrl });
  const asset = new URL("../../public/icons/icon-512.png", import.meta.url);
  expect(readFileSync(asset).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
});
