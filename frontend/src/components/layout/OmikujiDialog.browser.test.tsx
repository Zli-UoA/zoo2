import "../../styles.css";

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";

import { LocaleProvider } from "../i18n/LocaleProvider";
import { omikujiStorageKey } from "../../lib/omikuji";
import { OmikujiButton, OmikujiProvider } from "./OmikujiDialog";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("zoo-locale", "ja");
});

const newYear = () => new Date(2027, 0, 1, 12);

function omikuji(userId: string | null, now = newYear) {
  return (
    <LocaleProvider>
      <OmikujiProvider userId={userId} now={now}>
        <OmikujiButton />
      </OmikujiProvider>
    </LocaleProvider>
  );
}

it("shows once on New Year's Day and reopens from the button", async () => {
  const view = render(omikuji("alice"));
  const dialog = await screen.findByRole("dialog", { name: "2027年 元旦おみくじ" });
  expect(dialog.textContent).toContain("大吉");
  expect(omikujiStorageKey("alice")).toBe("zoo:omikuji:v1:alice");
  expect(localStorage.getItem("zoo:omikuji:v1:alice")).toBe("2027");

  await userEvent.click(screen.getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  view.unmount();
  render(omikuji("alice"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "おみくじを見る" }));
  expect(await screen.findByRole("dialog", { name: "2027年 元旦おみくじ" })).toBeVisible();
});

it("keeps a different result per user and hides the feature on other days", async () => {
  const view = render(omikuji("bob"));
  const dialog = await screen.findByRole("dialog", { name: "2027年 元旦おみくじ" });
  expect(dialog.textContent).toContain("大凶");
  view.unmount();

  render(omikuji("alice", () => new Date(2027, 0, 2, 12)));
  expect(screen.queryByRole("button", { name: "おみくじを見る" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the dialog scrollable in a short landscape viewport", async () => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(800, 360);
  try {
    render(omikuji("alice"));
    const dialog = await screen.findByRole("dialog", { name: "2027年 元旦おみくじ" });
    expect(getComputedStyle(dialog).overflowY).toBe("auto");
    expect(dialog.scrollHeight).toBeGreaterThan(dialog.clientHeight);
    const close = screen.getByRole("button", { name: "閉じる" });
    close.scrollIntoView();
    await userEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    await page.viewport(width, height);
  }
});

it("updates the entrance and opens when the local date changes", async () => {
  let now = new Date(2026, 11, 31, 23, 59);
  const view = render(omikuji("alice", () => now));
  expect(screen.queryByRole("button", { name: "おみくじを見る" })).toBeNull();

  now = new Date(2027, 0, 1, 0, 0, 1);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(await screen.findByRole("dialog", { name: "2027年 元旦おみくじ" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: "おみくじを見る" }));
  expect(await screen.findByRole("dialog")).toBeVisible();

  now = new Date(2027, 0, 2, 0, 0, 1);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("button", { name: "おみくじを見る" })).toBeNull();
  view.unmount();
});
