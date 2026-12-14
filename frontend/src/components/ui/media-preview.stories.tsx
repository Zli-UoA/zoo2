import { strToU8, zipSync } from "fflate";
import { expect, userEvent, waitFor, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";
import cjkUrl from "../../../.storybook/fixtures/cjk.pdf?url";
import jpxUrl from "../../../.storybook/fixtures/jpx.pdf?url";
import pdfUrl from "../../../.storybook/fixtures/media.pdf?url";
import audioUrl from "../../../.storybook/fixtures/media.wav?url";
import videoUrl from "../../../.storybook/fixtures/media.webm?url";
import plainMailUrl from "../../../.storybook/fixtures/html-tags-in-plain-mail.eml?url";
import emailUrl from "../../../.storybook/fixtures/sample.eml?url";
import msgUrl from "../../../.storybook/fixtures/sample.msg?url";
import docxUrl from "../../../.storybook/fixtures/sample.docx?url";
import xlsxUrl from "../../../.storybook/fixtures/sample.xlsx?url";
import pptxUrl from "../../../.storybook/fixtures/sample.pptx?url";
import odtUrl from "../../../.storybook/fixtures/sample.odt?url";
import zipUrl from "../../../.storybook/fixtures/sample.zip?url";
import { MediaPreview } from "./media-preview";

const meta = {
  title: "Components/Media/MediaPreview",
  component: MediaPreview,
  parameters: { a11y: { test: "error" } },
  args: { name: "sample.png", contentType: "image/png" },
} satisfies Meta<typeof MediaPreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Loading: Story = { args: { loading: true } };
export const Image: Story = {
  args: {
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII=",
    width: 640,
    height: 480,
  },
};
const thumbnailUrl =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
export const Thumbnail: Story = {
  args: { ...Image.args, thumbnailSrc: thumbnailUrl },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("img", { name: "sample.png" })).toHaveAttribute(
      "src",
      thumbnailUrl,
    );
    await userEvent.click(canvas.getByRole("button", { name: /sample\.png/ }));
    const dialog = await within(canvasElement.ownerDocument.body).findByRole("dialog");
    await expect(within(dialog).getByRole("img", { name: "sample.png" })).toHaveAttribute(
      "src",
      Image.args!.src,
    );
  },
};
export const PDF: Story = {
  args: { src: pdfUrl, name: "sample.pdf", contentType: "application/pdf" },
};
export const MultiPagePDF: Story = {
  args: { src: pdfUrl, name: "sample.pdf", contentType: "application/pdf", initialOpen: true },
  play: async ({ canvasElement }) => {
    await assertPdfPainted(canvasElement);
    const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
    const user = userEvent.setup();
    const pageInput = within(dialog).getByRole("textbox", { name: "ページ番号" });
    const scrollRegion = within(dialog).getByRole("region", { name: "PDFページ一覧" });
    await expect(pageInput).toHaveValue("1");
    await user.click(within(dialog).getByRole("button", { name: "次のページ" }));
    await waitFor(() => expect(pageInput).toHaveValue("2"), { timeout: 10_000 });
    const page3 = dialog.querySelector('[data-pdf-page="3"]') as HTMLElement;
    scrollRegion.scrollTop = page3.offsetTop;
    await waitFor(() => expect(pageInput).toHaveValue("3"), { timeout: 10_000 });
    await user.click(pageInput);
    await user.keyboard("10{Enter}");
    await waitFor(() => expect(pageInput).toHaveValue("10"), { timeout: 10_000 });
    await waitFor(
      async () => {
        const canvas = dialog.querySelector(
          '[data-pdf-page="10"] canvas',
        ) as HTMLCanvasElement | null;
        await expect(canvas?.width).toBeGreaterThan(0);
        const context = canvas?.getContext("2d");
        if (!context || !canvas) throw new Error("page 10 canvas is unavailable");
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] > 0 && (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250)) {
            return;
          }
        }
        throw new Error("page 10 has not been painted");
      },
      { timeout: 10_000 },
    );
  },
};
export const ZoomedPDF: Story = {
  args: { src: pdfUrl, name: "sample.pdf", contentType: "application/pdf", initialOpen: true },
  play: async ({ canvasElement }) => {
    await assertPdfPainted(canvasElement);
    const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
    const user = userEvent.setup();
    const pageInput = within(dialog).getByRole("textbox", { name: "ページ番号" });
    const scrollRegion = within(dialog).getByRole("region", { name: "PDFページ一覧" });
    await user.click(within(dialog).getByRole("button", { name: "次のページ" }));
    await waitFor(() => expect(pageInput).toHaveValue("2"), { timeout: 10_000 });
    const slot = (page: number) => dialog.querySelector(`[data-pdf-page="${page}"]`) as HTMLElement;
    const canvasWidth = () =>
      (slot(2).querySelector("canvas") as HTMLCanvasElement | null)?.width ?? 0;
    await waitFor(() => expect(canvasWidth()).toBeGreaterThan(0), { timeout: 10_000 });
    const pixelsBefore = canvasWidth();
    const widthBefore = slot(2).getBoundingClientRect().width;
    const zoomIn = within(dialog).getByRole("button", { name: "拡大" });
    const zoomOut = within(dialog).getByRole("button", { name: "縮小" });
    await user.click(zoomIn);
    await user.click(zoomIn);
    await expect(within(dialog).getByText("150%")).toBeVisible();
    await waitFor(() => expect(slot(2).getBoundingClientRect().width).toBeGreaterThan(widthBefore));
    await expect(pageInput).toHaveValue("2");
    // 拡大すると、描画の画素数も増える（引き伸ばしてぼやけない）。
    await waitFor(() => expect(canvasWidth()).toBeGreaterThan(pixelsBefore), { timeout: 10_000 });
    for (let i = 0; i < 4; i += 1) await user.click(zoomOut);
    // 50% では、100% のときの表示幅の半分になる（表示領域が狭くても縮む）。
    await waitFor(() =>
      expect(slot(2).getBoundingClientRect().width).toBeLessThan(widthBefore * 0.6),
    );
    await expect(within(dialog).getByText("50%")).toBeVisible();
    await expect(zoomOut).toBeDisabled();
    // 縮小しても、ページは表示領域の左右中央に残る。
    await waitFor(async () => {
      const region = scrollRegion.getBoundingClientRect();
      const rect = slot(2).getBoundingClientRect();
      // 縦スクロールバーを除いた、実際に使える幅の中心と比べる。
      const center = region.left + scrollRegion.clientLeft + scrollRegion.clientWidth / 2;
      await expect(Math.abs(rect.left + rect.width / 2 - center)).toBeLessThan(4);
    });
    // 最終ページを縮小しても、そのページが上端にそろう。
    await user.click(pageInput);
    await user.keyboard("12{Enter}");
    await waitFor(() => expect(pageInput).toHaveValue("12"), { timeout: 10_000 });
    await user.click(zoomIn);
    await user.click(zoomOut);
    await waitFor(() =>
      expect(
        Math.abs(slot(12).getBoundingClientRect().top - scrollRegion.getBoundingClientRect().top),
      ).toBeLessThan(20),
    );
  },
};
export const Video: Story = {
  args: { src: videoUrl, name: "sample.webm", contentType: "video/webm" },
};
export const Audio: Story = {
  args: { src: audioUrl, name: "sample.wav", contentType: "audio/wav" },
};
export const Failed: Story = { args: { failed: true, onRetry: () => {} } };
export const Narrow: Story = {
  ...Image,
  decorators: [
    (Story) => (
      <div style={{ width: 280 }}>
        <Story />
      </div>
    ),
  ],
};

export const Email: Story = {
  args: { src: emailUrl, name: "sample.eml", contentType: "message/rfc822", initialOpen: true },
  play: async ({ canvasElement }) => {
    await showMailText(within(canvasElement.ownerDocument.body));
    await assertPreviewText(canvasElement, "Hello from email.");
  },
};
export const AmbiguousEmail: Story = {
  args: {
    src: plainMailUrl,
    name: "html-tags.eml",
    contentType: "message/rfc822",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => {
    await assertPreviewText(
      canvasElement,
      "Use <br> to break a line. End the document with </html>",
    );
    const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
    const toggles = within(dialog)
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("aria-pressed"));
    await expect(toggles[2]).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(toggles[0]);
    const frame = await within(dialog).findByTitle(/HTML/);
    await expect(frame).toHaveAttribute("sandbox", "");
  },
};
export const Outlook: Story = {
  args: {
    src: msgUrl,
    name: "sample.msg",
    contentType: "application/vnd.ms-outlook",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "A memo."),
};
export const Word: Story = {
  args: {
    src: docxUrl,
    name: "sample.docx",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "Document preview"),
};
export const Spreadsheet: Story = {
  args: {
    src: xlsxUrl,
    name: "sample.xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "Example"),
};
export const Slides: Story = {
  args: {
    src: pptxUrl,
    name: "sample.pptx",
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "Slide preview"),
};
export const OpenDocument: Story = {
  args: {
    src: odtUrl,
    name: "sample.odt",
    contentType: "application/vnd.oasis.opendocument.text",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "OpenDocument preview"),
};
export const Archive: Story = {
  args: { src: zipUrl, name: "sample.zip", contentType: "application/zip", initialOpen: true },
};
const odsContent = `<?xml version="1.0"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:spreadsheet><table:table table:name="Sheet1">
    <table:table-row>
      <table:table-cell><text:p>Item</text:p></table:table-cell>
      <table:table-cell><text:p>金額</text:p></table:table-cell>
    </table:table-row>
    <table:table-row>
      <table:table-cell><text:p>Example</text:p></table:table-cell>
      <table:table-cell><text:p>123</text:p></table:table-cell>
    </table:table-row>
  </table:table></office:spreadsheet></office:body>
</office:document-content>`;
/** ODS は行とセルの単位で表示する。拡張子がなくても、ファイル内の `mimetype` で判別する。 */
export const OpenDocumentSpreadsheet: Story = {
  args: {
    src: URL.createObjectURL(
      new Blob(
        [
          zipSync({
            mimetype: strToU8("application/vnd.oasis.opendocument.spreadsheet"),
            "content.xml": strToU8(odsContent),
          }),
        ],
        { type: "application/vnd.oasis.opendocument.spreadsheet" },
      ),
    ),
    name: "budget.ods",
    contentType: "application/vnd.oasis.opendocument.spreadsheet",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "Example\t123"),
};
/** ZIP の中の実行ファイルは、直接の添付と同じく、プレビューも保存もさせない。 */
export const ArchiveWithExecutable: Story = {
  args: {
    src: URL.createObjectURL(
      new Blob([zipSync({ "readme.txt": strToU8("Archive text"), "setup.exe": strToU8("MZ") })], {
        type: "application/zip",
      }),
    ),
    name: "tools.zip",
    contentType: "application/zip",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => {
    const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
    await within(dialog).findByText("setup.exe", {}, { timeout: 10_000 });
    await expect(within(dialog).queryByRole("button", { name: /setup\.exe/ })).toBeNull();
  },
};
export const Text: Story = {
  args: {
    src: "data:text/plain,Text%20preview",
    name: "sample.txt",
    contentType: "text/plain",
    initialOpen: true,
  },
  play: async ({ canvasElement }) => assertPreviewText(canvasElement, "Text preview"),
};

async function assertPreviewText(canvasElement: HTMLElement, expected: string) {
  const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
  await waitFor(() => expect(dialog.querySelector("pre")?.textContent).toContain(expected), {
    timeout: 10_000,
  });
}

export const JapanesePDF: Story = {
  args: { src: cjkUrl, name: "cjk.pdf", contentType: "application/pdf", initialOpen: true },
  play: async ({ canvasElement }) => assertPdfPainted(canvasElement),
};
export const JPEG2000PDF: Story = {
  args: { src: jpxUrl, name: "jpx.pdf", contentType: "application/pdf", initialOpen: true },
  play: async ({ canvasElement }) => assertPdfPainted(canvasElement),
};
/**
 * The mail's HTML body opens in a sandboxed frame; switch to its text form to read it.
 * The toggle is found by `aria-pressed` (second of the pair) so this works in every locale.
 */
async function showMailText(scope: ReturnType<typeof within>) {
  const frame = await scope.findByTitle(/HTML/, {}, { timeout: 10_000 });
  await expect(frame.getAttribute("sandbox")).toBe("");
  const toggles = scope
    .getAllByRole("button")
    .filter((b: HTMLElement) => b.hasAttribute("aria-pressed"));
  await expect(toggles).toHaveLength(2);
  await userEvent.click(toggles[1]);
}
async function assertPdfPainted(canvasElement: HTMLElement) {
  const dialog = within(canvasElement.ownerDocument.body).getByRole("dialog");
  await waitFor(
    async () => {
      await expect(within(dialog).queryByRole("status")).toBeNull();
      await expect(within(dialog).queryByRole("alert")).toBeNull();
      await expect(dialog.querySelector("canvas")?.width).toBeGreaterThan(0);
    },
    { timeout: 10_000 },
  );
}

export const EmbeddedEmail: Story = {
  args: { src: emailUrl, name: "sample.eml", contentType: "message/rfc822", embedded: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await showMailText(canvas);
    await waitFor(
      async () => {
        await expect(canvas.getByText("Hello from email.", { exact: false })).toBeVisible();
      },
      { timeout: 10_000 },
    );
    await expect(within(canvasElement.ownerDocument.body).queryByRole("dialog")).toBeNull();
  },
};
