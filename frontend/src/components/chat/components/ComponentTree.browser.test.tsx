import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import interactive from "../../../../../crates/zoo-components/fixtures/valid/message-interactive.json";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { ComponentTree } from "./ComponentTree";
import { parseComponents } from "./parse";

const { api, collections } = vi.hoisted(() => ({
  api: { request: vi.fn(async () => ({})), get: vi.fn() },
  // ユーザーとチャンネルの collection がない（同期前・Storybook）状態
  collections: { config: { apiBaseUrl: "" } },
}));
vi.mock("../../../lib/electric/collections-context", () => ({
  useCollections: () => collections,
  useOptionalCollections: () => collections,
}));
vi.mock("../../../lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createConfiguredApiClient: () => api,
}));

const doc = parseComponents(interactive.document)!;

describe("ComponentTree", () => {
  it("asks for confirmation before sending and sends picker values only on submit", async () => {
    render(
      <LocaleProvider>
        <ComponentTree document={doc} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(api.request).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Yes" }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(api.request.mock.calls[0])).toContain('"approve":"yes"');
  });
  it("keeps an app-disabled field fixed inside a submit form", async () => {
    api.request.mockClear();
    const form = parseComponents({
      components: [
        {
          type: 18,
          label: "Fixed",
          component: { type: 23, custom_id: "fixed", disabled: true, default: false },
        },
      ],
    })!;
    render(
      <LocaleProvider>
        <ComponentTree document={form} appId="app" surfaceId="s1" submit />
      </LocaleProvider>,
    );
    const box = await screen.findByRole("checkbox");
    expect(box).toBeDisabled();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(api.request.mock.calls[0])).toContain('"fixed":false');
  });

  it("sends the labelled inputs of an app message with a submit button", async () => {
    api.request.mockClear();
    const message = parseComponents({
      components: [
        { type: 18, label: "Name", component: { type: 4, custom_id: "name", style: 1 } },
      ],
    })!;
    render(
      <LocaleProvider>
        <ComponentTree document={message} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "zoo");
    await userEvent.click(screen.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    const call = JSON.stringify(api.request.mock.calls[0]);
    expect(call).toContain('"kind":"submit"');
    expect(call).toContain('"name":"zoo"');
    // Like commands, component actions carry the caller's language (and time zone when known).
    expect(call).toContain('"client_locale":"ja"');
  });

  it("keeps the old choice when the confirmation is declined", async () => {
    api.request.mockClear();
    const doc = parseComponents({
      components: [
        {
          type: 1,
          components: [
            {
              type: 21,
              custom_id: "plan",
              options: [
                { label: "Free", value: "free", default: true },
                { label: "Paid", value: "paid" },
              ],
              confirm: { title: "Change?", text: "Sure?", confirm: "Yes", deny: "No" },
            },
          ],
        },
      ],
    })!;
    render(
      <LocaleProvider>
        <ComponentTree document={doc} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("radio", { name: "Paid" }));
    await userEvent.click(await screen.findByRole("button", { name: "No" }));
    expect(api.request).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "Free" })).toBeChecked();
  });

  it("resets the inputs when the app updates the document", async () => {
    const make = (value: string) =>
      parseComponents({
        components: [
          { type: 18, label: "Name", component: { type: 4, custom_id: "name", style: 1, value } },
        ],
      })!;
    const view = render(
      <LocaleProvider>
        <ComponentTree document={make("first")} appId="app" surfaceId="s1" submit />
      </LocaleProvider>,
    );
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("first");
    view.rerender(
      <LocaleProvider>
        <ComponentTree document={make("second")} appId="app" surfaceId="s1" submit />
      </LocaleProvider>,
    );
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("second");
  });

  it("keeps typed input when the same document renders again", async () => {
    const doc = {
      components: [
        { type: 18, label: "Name", component: { type: 4, custom_id: "name", style: 1 } },
      ],
    };
    const view = render(
      <LocaleProvider>
        <ComponentTree document={parseComponents(doc)!} appId="app" surfaceId="s1" submit />
      </LocaleProvider>,
    );
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "zoo");
    // 内容が同じ文書（別のオブジェクト）で描画し直しても、入力中の値は消えない
    view.rerender(
      <LocaleProvider>
        <ComponentTree document={parseComponents(doc)!} appId="app" surfaceId="s1" submit />
      </LocaleProvider>,
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("zoo");
  });

  it("closes the confirmation when the confirmed component moves away", async () => {
    api.request.mockClear();
    const button = (id: string, title: string) => ({
      type: 2,
      style: 1,
      label: id,
      custom_id: id,
      confirm: { title, text: title, confirm: "Yes", deny: "No" },
    });
    const a = button("action-a", "A?");
    const b = button("action-b", "B?");
    const doc = (...buttons: object[]) =>
      parseComponents({ components: [{ type: 1, components: buttons }] })!;
    const view = render(
      <LocaleProvider>
        <ComponentTree document={doc(a, b)} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "action-a" }));
    expect(await screen.findByText("A?", { selector: "h2" })).toBeInTheDocument();
    // 確認の表示中に、アプリが部品の順序を入れ替える
    view.rerender(
      <LocaleProvider>
        <ComponentTree document={doc(b, a)} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    // 別の操作（B）の文言で確認を出したまま、A を送ることはない
    await waitFor(() => expect(screen.queryByRole("button", { name: "Yes" })).toBeNull());
    expect(screen.queryByText("B?", { selector: "h2" })).toBeNull();
    expect(api.request).not.toHaveBeenCalled();
  });
  it("closes the confirmation when the document updates with the same component", async () => {
    api.request.mockClear();
    const doc = (label: string) =>
      parseComponents({
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 1,
                label,
                custom_id: "go",
                value: label,
                confirm: { title: "Go?", text: "Go?", confirm: "Yes", deny: "No" },
              },
            ],
          },
        ],
      })!;
    const view = render(
      <LocaleProvider>
        <ComponentTree document={doc("v1")} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "v1" }));
    expect(await screen.findByRole("button", { name: "Yes" })).toBeInTheDocument();
    // 同じ custom_id のまま、アプリが文書を更新する。開いていた確認で古い値を送らない
    view.rerender(
      <LocaleProvider>
        <ComponentTree document={doc("v2")} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Yes" })).toBeNull());
    // 元の文書に戻っても、閉じた確認はひとりでに開かない
    view.rerender(
      <LocaleProvider>
        <ComponentTree document={doc("v1")} appId="app" messageId="m1" channelId="c1" />
      </LocaleProvider>,
    );
    await screen.findByRole("button", { name: "v1" });
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
    expect(api.request).not.toHaveBeenCalled();
  });

  it("does not open a disabled link button", async () => {
    const doc = parseComponents({
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 5, label: "Docs", url: "https://example.com", disabled: true },
          ],
        },
      ],
    })!;
    render(
      <LocaleProvider>
        <ComponentTree document={doc} />
      </LocaleProvider>,
    );
    expect(await screen.findByRole("button", { name: "Docs" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: "Docs" })).toBeNull();
  });
});
