import "../../styles.css";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { OnboardingProvider, OnboardingButton } from "./OnboardingTour";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("zoo-locale", "ja");
});
function tour(userId: string | null) {
  return (
    <LocaleProvider>
      <OnboardingProvider key={userId} userId={userId}>
        <OnboardingButton />
      </OnboardingProvider>
    </LocaleProvider>
  );
}
it("persists skipping, reopens at the beginning, and isolates accounts", async () => {
  const view = render(tour("alice"));
  await userEvent.click(await screen.findByRole("button", { name: "次へ" }));
  await userEvent.click(screen.getByRole("button", { name: "スキップ" }));
  await waitFor(() =>
    expect(screen.queryByRole("complementary", { name: "使い方ツアー" })).toBeNull(),
  );
  expect(localStorage.getItem("zoo:onboarding:v1:alice")).toBe("done");
  view.unmount();
  const returning = render(tour("alice"));
  expect(screen.queryByRole("complementary", { name: "使い方ツアー" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "初期ツアーを開く" }));
  expect(await screen.findByRole("heading", { name: "Zooへようこそ" })).toBeVisible();
  returning.rerender(tour("bob"));
  expect(await screen.findByRole("complementary", { name: "使い方ツアー" })).toBeVisible();
  expect(localStorage.getItem("zoo:onboarding:v1:bob")).toBeNull();
});
it("can dismiss with Escape even when storage is blocked", async () => {
  const getItem = localStorage.getItem.bind(localStorage);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (key: string) {
    if (key.startsWith("zoo:onboarding:")) throw new Error("blocked");
    return getItem(key);
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  try {
    render(tour("alice"));
    await screen.findByRole("complementary", { name: "使い方ツアー" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "使い方ツアー" })).toBeNull(),
    );
  } finally {
    vi.restoreAllMocks();
  }
});
it("does not open automatically before the account is known", () => {
  render(tour(null));
  expect(screen.queryByRole("complementary", { name: "使い方ツアー" })).toBeNull();
});

it("moves through real destinations, including Slack, and preserves the tour", async () => {
  const navigate = vi.fn();
  const view = render(
    <LocaleProvider>
      <OnboardingProvider userId="alice" onStepChange={navigate} channelSelected={false}>
        <OnboardingButton />
      </OnboardingProvider>
    </LocaleProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "次へ" }));
  expect(navigate).toHaveBeenLastCalledWith("channels");
  expect(screen.getByRole("button", { name: "次へ" })).toBeDisabled();
  view.rerender(
    <LocaleProvider>
      <OnboardingProvider userId="alice" onStepChange={navigate} channelSelected>
        <OnboardingButton />
      </OnboardingProvider>
    </LocaleProvider>,
  );
  for (let i = 0; i < 3; i += 1)
    await userEvent.click(screen.getByRole("button", { name: "次へ" }));
  expect(navigate.mock.calls.map(([step]) => step)).toEqual([
    "channels",
    "messages",
    "notifications",
    "slack",
  ]);
  expect(await screen.findByRole("heading", { name: "Slackと連携する" })).toBeVisible();
  expect(localStorage.getItem("zoo:onboarding:v1:alice")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "戻る" }));
  expect(navigate).toHaveBeenLastCalledWith("notifications");
});

it.each([
  { label: "IME composition", isComposing: true, keyCode: 27 },
  { label: "Safari IME key code", isComposing: false, keyCode: 229 },
])("leaves the tour open when Escape cancels $label", async ({ isComposing, keyCode }) => {
  render(
    <LocaleProvider>
      <OnboardingProvider userId="alice">
        <input aria-label="Message" />
      </OnboardingProvider>
    </LocaleProvider>,
  );
  const input = screen.getByRole("textbox", { name: "Message" });
  await userEvent.click(input);
  fireEvent.keyDown(input, { key: "Escape", isComposing, keyCode });
  expect(screen.getByRole("complementary", { name: "使い方ツアー" })).toBeVisible();
  expect(localStorage.getItem("zoo:onboarding:v1:alice")).toBeNull();
  fireEvent.keyDown(input, { key: "Escape", isComposing: false, keyCode: 27 });
  await waitFor(() =>
    expect(screen.queryByRole("complementary", { name: "使い方ツアー" })).toBeNull(),
  );
  expect(localStorage.getItem("zoo:onboarding:v1:alice")).toBe("done");
});
