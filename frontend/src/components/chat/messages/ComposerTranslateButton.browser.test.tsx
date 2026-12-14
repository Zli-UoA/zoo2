import "../../../styles.css";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { EncryptedChannelContext } from "../../../lib/e2ee/messageDecryption";
import { ComposerTranslateButton } from "./ComposerTranslateButton";

vi.mock("../../../lib/labs", () => ({ useLabFeature: () => true }));

const draft = vi.hoisted(() => ({
  calls: [] as { text: string; target: string; form?: string }[],
  /** 応答を待たせるとき、ここで解決する。 */
  release: null as (() => void) | null,
  hold: false,
}));
vi.mock("../../../lib/api/messageTranslation", () => ({
  translateDraftWithConfig: async (
    _config: unknown,
    request: { text: string; target: string; form?: string },
  ) => {
    draft.calls.push(request);
    if (draft.hold) await new Promise<void>((resolve) => (draft.release = resolve));
    return `[${request.target}] ${request.text}`;
  },
}));

function Harness({ encrypted = false }: { encrypted?: boolean }) {
  const [value, setValue] = useState("");
  return (
    <LocaleProvider>
      <EncryptedChannelContext.Provider value={encrypted}>
        <ComposerTranslateButton channelId="channel-1" value={value} onChange={setValue} />
        <textarea aria-label="下書き" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="button" onClick={() => setValue("")}>
          送信
        </button>
      </EncryptedChannelContext.Provider>
    </LocaleProvider>
  );
}

async function translateTo(name: string) {
  await userEvent.click(screen.getByRole("button", { name: "下書きを翻訳" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
}

beforeEach(() => {
  draft.calls = [];
  draft.hold = false;
  draft.release = null;
});

describe("ComposerTranslateButton", () => {
  it("is not shown in encrypted channels", () => {
    render(<Harness encrypted />);
    expect(screen.queryByRole("button", { name: "下書きを翻訳" })).toBeNull();
  });

  it("replaces the draft, sends the Japanese form, and undoes until the draft is edited", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "下書き" });
    await userEvent.type(input, "hello");
    await translateTo("日本語（だ・である）");
    await waitFor(() => expect(input).toHaveValue("[ja] hello"));
    expect(draft.calls).toEqual([
      { channelId: "channel-1", text: "hello", target: "ja", form: "plain" },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "翻訳を元に戻す" }));
    expect(input).toHaveValue("hello");

    await translateTo("英語");
    await waitFor(() => expect(input).toHaveValue("[en] hello"));
    await userEvent.type(input, "!");
    expect(screen.queryByRole("button", { name: "翻訳を元に戻す" })).toBeNull();
  });

  it("forgets the undo once the draft is sent, even if the same text is typed again", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "下書き" });
    await userEvent.type(input, "hi");
    await translateTo("英語");
    await waitFor(() => expect(input).toHaveValue("[en] hi"));
    await userEvent.click(screen.getByRole("button", { name: "送信" }));
    await userEvent.type(input, "[[en] hi");
    expect(input).toHaveValue("[en] hi");
    expect(screen.queryByRole("button", { name: "翻訳を元に戻す" })).toBeNull();
  });

  it("does not overwrite a draft edited while waiting, even if it returns to the same text", async () => {
    draft.hold = true;
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "下書き" });
    await userEvent.type(input, "ab");
    await translateTo("英語");
    await waitFor(() => expect(draft.release).not.toBeNull());
    await userEvent.type(input, "c{Backspace}");
    expect(input).toHaveValue("ab");
    draft.release?.();
    await waitFor(() => expect(screen.getByRole("button", { name: "下書きを翻訳" })).toBeEnabled());
    expect(input).toHaveValue("ab");
  });

  it("drops a pending translation when the previous one is undone", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "下書き" });
    await userEvent.type(input, "hi");
    await translateTo("英語");
    await waitFor(() => expect(input).toHaveValue("[en] hi"));

    draft.hold = true;
    await translateTo("韓国語");
    await waitFor(() => expect(draft.release).not.toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "翻訳を元に戻す" }));
    expect(input).toHaveValue("hi");
    draft.release?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(input).toHaveValue("hi");
  });
});
