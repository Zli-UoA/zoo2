import { http, HttpResponse } from "msw";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { MfmContent } from "./MfmContent";
import "../../../styles.css";

it("uses the supplied emoji without requesting the workspace catalog", async () => {
  await startMockServer();
  let metadataRequests = 0;
  mockServer.use(
    http.get("*/api/emojis", () => {
      metadataRequests++;
      return HttpResponse.json([]);
    }),
    http.get("*/joined-wide.png", () => {
      return HttpResponse.arrayBuffer(
        Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII=",
          ),
          (c) => c.charCodeAt(0),
        ).buffer,
        { headers: { "content-type": "image/png" } },
      );
    }),
  );
  render(
    <MfmContent
      content="Hello :wide: world"
      emojis={{ wide: { url: "/joined-wide.png", width: 3, height: 1 } }}
    />,
  );
  const image = screen.getByRole("img", { name: ":wide:" }) as HTMLImageElement;
  image.loading = "eager";
  await image.decode();
  expect(metadataRequests).toBe(0);
});

it("suppresses $[clickable] button and onClickEvent when interactive={false}", () => {
  let clicked = 0;
  const view = render(
    <MfmContent
      content="$[clickable.ev=ping Press me]"
      interactive={false}
      onClickEvent={() => {
        clicked += 1;
      }}
    />,
  );
  expect(view.container.textContent).toContain("Press me");
  expect(screen.queryByRole("button", { name: "Press me" })).toBeNull();
  view.container.firstElementChild?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(clicked).toBe(0);
  view.unmount();
});
