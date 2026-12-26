// @vitest-environment happy-dom
import { expect, it, vi } from "vite-plus/test";
import { observeMessageReads } from "./useMessageNotificationReads";

it("times each new event independently and cancels interrupted or covered exposures", () => {
  vi.useFakeTimers();
  const root = document.createElement("div");
  root.innerHTML = '<div data-readable-message="m"><div data-readable-content></div></div>';
  document.body.append(root);
  const row = root.firstElementChild!;
  const send = vi.fn();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(row);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
  const rect = vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 500, 100));
  const watch = observeMessageReads(
    root,
    new Map([
      ["m", ["mention"]],
      ["child", ["reply"]],
    ]),
    send,
  );
  try {
    const scroll = () => window.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(350);
    watch.update(
      new Map([
        ["m", ["mention", "reaction", "mirror"]],
        ["child", ["reply"]],
      ]),
    );
    vi.advanceTimersByTime(50);
    expect(send.mock.calls).toEqual([[["mention"]]]);
    watch.update(
      new Map([
        ["m", ["reaction", "mirror"]],
        ["child", ["reply"]],
      ]),
    );
    rect.mockReturnValue(new DOMRect(0, -60, 500, 100));
    scroll();
    vi.advanceTimersByTime(500);
    rect.mockReturnValue(new DOMRect(0, 20, 500, 100));
    scroll();
    vi.advanceTimersByTime(399);
    hit.mockReturnValue(document.body);
    scroll();
    vi.advanceTimersByTime(400);
    expect(send).toHaveBeenCalledTimes(1);
    hit.mockReturnValue(row);
    scroll();
    vi.advanceTimersByTime(400);
    expect(send).toHaveBeenLastCalledWith(["reaction", "mirror"]);
    watch.update(new Map([["m", ["late"]]]));
    watch.close();
    vi.advanceTimersByTime(500);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    watch.close();
    root.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("times replies inside the mobile thread modal and restarts after another dialog closes", () => {
  vi.useFakeTimers();
  const thread = document.createElement("div");
  thread.setAttribute("aria-modal", "true");
  const root = document.createElement("div");
  root.innerHTML = '<div data-readable-message="reply"><div data-readable-content></div></div>';
  thread.append(root);
  document.body.append(thread);
  const row = root.firstElementChild!;
  const send = vi.fn();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "elementFromPoint").mockReturnValue(row);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 360, 640));
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 360, 100));
  const watch = observeMessageReads(root, new Map([["reply", ["notice"]]]), send);
  try {
    vi.advanceTimersByTime(300);
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    thread.append(dialog);
    window.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    expect(send).not.toHaveBeenCalled();
    dialog.remove();
    window.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(399);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([[["notice"]]]);
  } finally {
    watch.close();
    thread.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
