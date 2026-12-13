import "../../../styles.css";
import { render, screen, waitFor } from "@testing-library/react";
import type { AttachmentInfo } from "@zoo/crypto-wasm";
import { expect, it, vi } from "vite-plus/test";

import { DEFAULT_CONFIG } from "../../../lib/config";
import { EncryptedAttachmentError } from "../../../lib/e2ee/attachments";
import type { AttachmentRow } from "../../../lib/electric/types";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import {
  EncryptedAttachmentLoaderContext,
  EncryptedMessageAttachments,
} from "./EncryptedMessageAttachments";

vi.mock("../../../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: DEFAULT_CONFIG }),
}));

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

function attachment(): AttachmentInfo {
  // 行が再マウントされるたびに、復号した本文から同じ中身の新しいオブジェクトが渡される。
  return {
    attachment_id: "0b0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e7f",
    name: "wide.png",
    mimetype: "image/png",
    size: PNG.byteLength,
    width: 3,
    height: 1,
    file: {
      v: "v2",
      key: { kty: "oct", key_ops: ["encrypt", "decrypt"], alg: "A256CTR", k: "key", ext: true },
      iv: "iv",
      hashes: { sha256: "hash" },
    },
  };
}

it(
  "does not fetch and decrypt again when a virtualized row remounts",
  { timeout: 30_000 },
  async () => {
    const loader = vi.fn(async (info: AttachmentInfo) => new Blob([PNG], { type: info.mimetype }));
    const element = () => (
      <LocaleProvider>
        <EncryptedAttachmentLoaderContext.Provider value={loader}>
          <EncryptedMessageAttachments attachments={[attachment()]} />
        </EncryptedAttachmentLoaderContext.Provider>
      </LocaleProvider>
    );

    const first = render(element());
    const image = (await screen.findByRole("img", { name: "wide.png" })) as HTMLImageElement;
    // 画像のデコードは並列で動くブラウザーテストの負荷で1秒を超えることがある。
    await waitFor(() => expect(image.naturalWidth).toBe(3), { timeout: 10_000 });
    first.unmount();

    // 戻ってきた行は、スピナーを挟まずにキャッシュの画像を出す。
    render(element());
    const again = screen.getByRole("img", { name: "wide.png" }) as HTMLImageElement;
    await waitFor(() => expect(again.naturalWidth).toBe(3), { timeout: 10_000 });
    expect(loader).toHaveBeenCalledTimes(1);
  },
);

it("does not reuse decrypted attachments across crypto scopes (another worker or account)", async () => {
  const first = vi.fn(async (info: AttachmentInfo) => new Blob([PNG], { type: info.mimetype }));
  const second = vi.fn(async (info: AttachmentInfo) => new Blob([PNG], { type: info.mimetype }));
  const element = (loader: typeof first) => (
    <LocaleProvider>
      <EncryptedAttachmentLoaderContext.Provider value={loader}>
        <EncryptedMessageAttachments attachments={[attachment()]} />
      </EncryptedAttachmentLoaderContext.Provider>
    </LocaleProvider>
  );

  const view = render(element(first));
  await screen.findByRole("img", { name: "wide.png" });
  // ロックやログアウト、別のアカウントでは Worker が作り直され、キャッシュも別になる。
  view.rerender(element(second));
  await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
  expect(first).toHaveBeenCalledTimes(1);
});

function view(
  loader: (info: AttachmentInfo) => Promise<Blob>,
  attachments: AttachmentInfo[],
  serverAttachments: AttachmentRow[] = [],
) {
  return (
    <LocaleProvider>
      <EncryptedAttachmentLoaderContext.Provider value={loader}>
        <EncryptedMessageAttachments
          attachments={attachments}
          serverAttachments={serverAttachments}
        />
      </EncryptedAttachmentLoaderContext.Provider>
    </LocaleProvider>
  );
}

it("blurs images the server marked sensitive for an NSFW channel", async () => {
  const loader = vi.fn(async (info: AttachmentInfo) => new Blob([PNG], { type: info.mimetype }));
  const info = attachment();
  // 本文には sensitive がないが、NSFW のチャンネルなのでサーバーの行に is_sensitive がある。
  render(view(loader, [info], [{ id: info.attachment_id, is_sensitive: true } as AttachmentRow]));
  expect(await screen.findByRole("button", { expanded: false })).toBeVisible();
  expect(screen.queryByRole("img", { name: "wide.png" })).toBeNull();
  expect(loader).not.toHaveBeenCalled();
});

it("does not fetch or offer to save file types the server would reject", async () => {
  const loader = vi.fn(async () => new Blob(["MZ"]));
  render(
    view(loader, [
      { ...attachment(), name: "請求書.pdf.exe", mimetype: "application/x-msdownload" },
    ]),
  );
  expect(await screen.findByText("請求書.pdf.exe")).toBeVisible();
  expect(screen.queryByRole("button", { name: /請求書/ })).toBeNull();
  expect(loader).not.toHaveBeenCalled();
});

it("does not fetch an undecryptable attachment again when the row remounts", async () => {
  const loader = vi.fn(async (): Promise<Blob> => {
    throw new EncryptedAttachmentError("decrypt");
  });
  const first = render(view(loader, [attachment()]));
  expect(await screen.findByRole("button", { name: /再試行|Retry/ })).toBeVisible();
  first.unmount();

  render(view(loader, [attachment()]));
  expect(screen.getByRole("button", { name: /再試行|Retry/ })).toBeVisible();
  expect(loader).toHaveBeenCalledTimes(1);
});

it("retries a remembered decryption failure when the download button is pressed", async () => {
  const loader = vi
    .fn<(info: AttachmentInfo) => Promise<Blob>>()
    .mockRejectedValueOnce(new EncryptedAttachmentError("decrypt"))
    .mockResolvedValue(new Blob(["archive"], { type: "application/octet-stream" }));
  const archive = { ...attachment(), name: "minutes.bin", mimetype: "application/octet-stream" };
  render(view(loader, [archive]));
  const button = await screen.findByRole("button", { name: /minutes\.bin/ });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  button.click();
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
  // 2 回目の押下は、覚えている失敗を使わずに取り直す。
  await waitFor(() => expect(button).not.toBeDisabled());
  button.click();
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  click.mockRestore();
});

it("retries a PDF preview after decryption fails and downloads the cached result", async () => {
  const loader = vi
    .fn<(info: AttachmentInfo) => Promise<Blob>>()
    .mockRejectedValueOnce(new EncryptedAttachmentError("decrypt"))
    .mockResolvedValue(new Blob(["%PDF-1.7"], { type: "application/pdf" }));
  render(view(loader, [{ ...attachment(), name: "report.pdf", mimetype: "application/pdf" }]));
  // プレビューを開くまで取得しない。
  const open = await screen.findByRole("button", {
    name: /report\.pdf.*プレビュー|Preview.*report\.pdf/,
  });
  expect(loader).not.toHaveBeenCalled();
  open.click();
  const retry = await screen.findByRole("button", { name: /再試行|Retry/ });
  expect(loader).toHaveBeenCalledTimes(1);
  retry.click();
  // 再試行に成功したら、閉じていたプレビューが開いた状態で出る。
  await screen.findByRole("dialog", {}, { timeout: 10_000 });
  const downloads = await screen.findAllByRole("button", {
    name: /report\.pdf.*ダウンロード|Download.*report\.pdf/,
  });
  const download = downloads[downloads.length - 1];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  download.click();
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(loader).toHaveBeenCalledTimes(2);
  click.mockRestore();
});

it("does not fetch a PDF, video or audio until the preview is opened", async () => {
  const loader = vi.fn(async (info: AttachmentInfo) => new Blob(["x"], { type: info.mimetype }));
  render(
    view(loader, [
      { ...attachment(), attachment_id: "a1", name: "clip.mp4", mimetype: "video/mp4" },
      { ...attachment(), attachment_id: "a2", name: "voice.mp3", mimetype: "audio/mpeg" },
      { ...attachment(), attachment_id: "a3", name: "doc.pdf", mimetype: "application/pdf" },
    ]),
  );
  const buttons = await screen.findAllByRole("button", { name: /clip\.mp4|voice\.mp3|doc\.pdf/ });
  expect(buttons.length).toBeGreaterThanOrEqual(3);
  expect(loader).not.toHaveBeenCalled();
});

it("fetches a deferred attachment when its preview is opened", async () => {
  const loader = vi.fn(async (info: AttachmentInfo) => new Blob(["x"], { type: info.mimetype }));
  render(view(loader, [{ ...attachment(), name: "clip.mp4", mimetype: "video/mp4", size: 1 }]));
  const open = await screen.findByRole("button", {
    name: /clip\.mp4.*プレビュー|Preview.*clip\.mp4/,
  });
  expect(loader).not.toHaveBeenCalled();
  open.click();
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
});

it("keeps a PDF over the preview limit as a download without fetching it", async () => {
  const loader = vi.fn(async () => new Blob(["x"]));
  render(
    view(loader, [
      { ...attachment(), name: "big.pdf", mimetype: "application/pdf", size: 13 * 1024 * 1024 },
    ]),
  );
  expect(await screen.findByText("big.pdf")).toBeVisible();
  expect(loader).not.toHaveBeenCalled();
});

it("keeps an over-limit sensitive PDF hidden behind the sensitive cover", async () => {
  const loader = vi.fn(async () => new Blob(["x"]));
  const info = {
    ...attachment(),
    name: "big.pdf",
    mimetype: "application/pdf",
    size: 13 * 1024 * 1024,
  };
  render(view(loader, [info], [{ id: info.attachment_id, is_sensitive: true } as AttachmentRow]));
  expect(await screen.findByRole("button", { expanded: false })).toBeVisible();
  expect(screen.queryByText("big.pdf")).toBeNull();
  expect(loader).not.toHaveBeenCalled();
});

it("retries a remembered decryption failure on the first press after the row is shown again", async () => {
  const loader = vi
    .fn<(info: AttachmentInfo) => Promise<Blob>>()
    .mockRejectedValueOnce(new EncryptedAttachmentError("decrypt"))
    .mockResolvedValue(new Blob(["%PDF-1.7"], { type: "application/pdf" }));
  const pdf = { ...attachment(), name: "again.pdf", mimetype: "application/pdf" };
  const first = render(view(loader, [pdf]));
  (
    await screen.findByRole("button", { name: /again\.pdf.*プレビュー|Preview.*again\.pdf/ })
  ).click();
  await screen.findByRole("button", { name: /再試行|Retry/ });
  // 行が画面外に出て戻る（再マウント）と、失敗の記憶から「再試行」が出る。
  first.unmount();
  render(view(loader, [pdf]));
  (await screen.findByRole("button", { name: /再試行|Retry/ })).click();
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
});
