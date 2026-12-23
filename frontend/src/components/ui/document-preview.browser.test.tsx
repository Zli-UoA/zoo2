import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { expect, it } from "vite-plus/test";

import emailUrl from "../../../.storybook/fixtures/sample.eml?url";
import msgUrl from "../../../.storybook/fixtures/sample.msg?url";
import docxUrl from "../../../.storybook/fixtures/sample.docx?url";
import xlsxUrl from "../../../.storybook/fixtures/sample.xlsx?url";
import zipUrl from "../../../.storybook/fixtures/sample.zip?url";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { MediaPreview } from "./media-preview";
import "../../styles.css";

it.each([
  ["sample.eml", "message/rfc822", emailUrl, "Hello from email."],
  ["sample.msg", "application/vnd.ms-outlook", msgUrl, "A memo."],
  [
    "sample.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    docxUrl,
    "Document preview",
  ],
  [
    "sample.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xlsxUrl,
    "Example",
  ],
])("opens %s through the real worker only on request", async (name, contentType, src, expected) => {
  const view = render(
    <LocaleProvider>
      <MediaPreview src={src} name={name} contentType={contentType} />
    </LocaleProvider>,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(view.container.querySelector("pre")).toBeNull();
  fireEvent.click(screen.getByRole("button"));
  await screen.findByRole("dialog", {}, { timeout: 10_000 });
  // Mail with an HTML body opens rendered; the inert text form is one click away.
  const textButton = await waitFor(
    () => {
      const found =
        screen.queryByRole("button", { name: "テキスト" }) ??
        screen.getByRole("dialog").querySelector("pre");
      if (!found) throw new Error("preview not ready");
      return found;
    },
    { timeout: 10_000 },
  );
  if (textButton instanceof HTMLButtonElement) {
    expect(document.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
    fireEvent.click(textButton);
  }
  await waitFor(
    () => expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toContain(expected),
    { timeout: 10_000 },
  );
  expect(document.querySelector('img[src*="tracking"]')).toBeNull();
});

it("opens files inside a ZIP with the same viewer", async () => {
  render(
    <LocaleProvider>
      <MediaPreview src={zipUrl} name="sample.zip" contentType="application/zip" />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByRole("button"));
  const preview = await screen.findByRole(
    "button",
    { name: "readme.txtをプレビュー" },
    { timeout: 10_000 },
  );
  fireEvent.click(preview);
  await screen.findByText("Archive text", {}, { timeout: 10_000 });
  expect(screen.getAllByRole("dialog")).toHaveLength(1); // The nested modal makes the parent inert.
});
it("does not offer to preview or save executables inside a ZIP", async () => {
  const bytes = zipSync({ "readme.txt": strToU8("safe"), "setup.exe": strToU8("MZ") });
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  try {
    render(
      <LocaleProvider>
        <MediaPreview src={url} name="tools.zip" contentType="application/zip" />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("button", { name: "readme.txtをプレビュー" }, { timeout: 10_000 });
    expect(screen.getByText("setup.exe")).toBeVisible();
    expect(screen.queryByRole("button", { name: /setup\.exe/ })).toBeNull();
    expect(screen.getByText("安全のため、この種類のファイルは開けません")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});
it("renders HTML attachments only in a script-less, fetch-less sandboxed frame", async () => {
  const html = '<h1>見出し</h1><script>alert(1)</script><img src="https://t.example/p.gif">';
  const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  try {
    render(
      <LocaleProvider>
        <MediaPreview src={src} name="page.html" contentType="text/html" />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    const frame = await screen.findByTitle("HTMLの表示", {}, { timeout: 10_000 });
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toMatch(
      /^<!doctype html><meta http-equiv="Content-Security-Policy"/,
    );
    expect(frame.getAttribute("srcdoc")).toContain("img-src data:");
    fireEvent.click(screen.getByRole("button", { name: "ソース" }));
    expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe(html);
    expect(screen.queryByTitle("HTMLの表示")).toBeNull();
  } finally {
    URL.revokeObjectURL(src);
  }
});
