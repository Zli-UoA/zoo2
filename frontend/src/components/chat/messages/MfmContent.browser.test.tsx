import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { MfmContent } from "./MfmContent";
import "../../../styles.css";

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
