// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { MfmChannelsProvider } from "./MfmChannels";
import { Composer } from "./Composer";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const send = vi.fn(async () => true);
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  send.mockClear();
  await act(async () =>
    root.render(
      createElement(LocaleProvider, {
        children: createElement(MfmChannelsProvider, {
          channels: [
            { id: "general", channel_name: "general", deleted_at: null },
            { id: "dev", channel_name: "開発", deleted_at: null },
            { id: "dm", channel_name: "dm-secret", deleted_at: null, is_dm: true },
            { id: "deleted", channel_name: "deleted", deleted_at: "2026-10-24T00:00:00Z" },
          ],
          children: createElement(Composer, {
            commands: [
              { app_id: "one", app_name: "First App", name: "echo" },
              { app_id: "two", app_name: "Second App", name: "echo" },
            ],
            onSend: send,
            mentionUsers: [
              {
                id: "alice",
                user_name: "alice",
                display_name: "Alice",
                created_at: "2026-10-24T00:00:00Z",
                updated_at: null,
              },
            ],
            mentionMemberIds: new Set(["alice"]),
          }),
        }),
      }),
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function input(value: string) {
  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    textarea.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      value,
    );
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
}
function options() {
  return Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
}
async function press(key: string) {
  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  return textarea;
}
it("inserts a member mention with Enter without sending, then sends the inserted username", async () => {
  const textarea = await input("hello @ali");
  expect(container.querySelector('[role="listbox"]')?.textContent).toContain("@alice");
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(textarea.value).toBe("hello @alice ");
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(send).toHaveBeenCalledWith("hello @alice");
});
it("keeps one candidate per person and submits both prefixes as typed", async () => {
  const textarea = await input("@alice @@");
  expect(options()).toHaveLength(1);
  expect(options()[0].textContent).toContain("@@alice");
  await press("Enter");
  expect(textarea.value).toBe("@alice @@alice ");
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(send).toHaveBeenCalledWith("@alice @@alice");
});
it("ignores IME Enter and dismisses suggestions with Escape", async () => {
  const textarea = await input("@ali");
  await act(async () => {
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
  });
  expect(textarea.value).toBe("@ali");
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(container.querySelector('[role="listbox"]')).toBeNull();
});

it("supports MFM arrow selection, Escape and IME without interfering with mentions", async () => {
  const textarea = await input("$");
  expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(8);
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
  });
  expect(textarea.value).toBe("$");
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(container.querySelector('[role="listbox"]')).toBeNull();
  await input("@ali");
  expect(container.querySelector('[role="listbox"]')?.textContent).toContain("@alice");
});

it("keeps suggestions visible during composition and leaves IME keys untouched", async () => {
  const textarea = container.querySelector("textarea")!;
  for (const value of ["$je", "@al"]) {
    await act(async () =>
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
    );
    await input(value);
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain(
      value.startsWith("$") ? "$[jelly]" : "@alice",
    );
    for (const key of ["Enter", "ArrowDown", "Tab", "Escape"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => textarea.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(textarea.value).toBe(value);
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    }
    expect(send).not.toHaveBeenCalled();
    await act(async () =>
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
    );
    const imeEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => textarea.dispatchEvent(imeEnter));
    expect(textarea.value).toBe(value);
    await act(async () =>
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(textarea.value).toBe(value.startsWith("$") ? "$[jelly ]" : "@alice ");
  }
});

it("inserts a channel without sending and excludes DM/deleted entries", async () => {
  const textarea = await input("See #");
  expect(options().map((item) => item.textContent)).toEqual(["#general", "#開発"]);
  await press("ArrowDown");
  await press("Enter");
  expect(textarea.value).toBe("See #開発 ");
  expect(send).not.toHaveBeenCalled();
});
it("keeps duplicate commands distinct and sends to the selected App", async () => {
  const textarea = await input("/ec");
  expect(options()).toHaveLength(2);
  await press("ArrowDown");
  await press("Tab");
  expect(textarea.value).toBe("/echo ");
  await input("/echo hello");
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(send).toHaveBeenCalledWith("/echo hello", "two");
});
it("keeps channel IME keys untouched and permits dismissal", async () => {
  const textarea = await input("#開");
  await act(async () =>
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    ),
  );
  expect(textarea.value).toBe("#開");
  expect(send).not.toHaveBeenCalled();
  await press("Escape");
  expect(container.querySelector('[role="listbox"]')).toBeNull();
});
it("clears a selected App when the command name is changed", async () => {
  await input("/ec");
  await press("Enter");
  await input("ordinary message");
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(send).toHaveBeenCalledWith("ordinary message");
});
