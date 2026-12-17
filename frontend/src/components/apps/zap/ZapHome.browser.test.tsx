import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { ZapHome } from "./ZapHome";

vi.mock("../../../lib/desktop", () => ({ isDesktopSession: () => true }));
vi.mock("../../../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: { apiBaseUrl: "https://api.zoo.test" } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("デスクトップでは QR と同じ公開 Web URL をコピーし、失敗しても手動で選択できる", async () => {
  const copy = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error("denied"));
  const id = "96f706ae-daa2-41b9-b35d-14eaf3c8c340";
  const url = `${window.location.origin}/zap/${id}?preview=${id}&page=probe.html%23C%20%2B%20D%252B`;
  render(
    <LocaleProvider>
      <ZapHome appId={id} previewVersion={id} page="probe.html#C + D%2B" />
    </LocaleProvider>,
  );
  expect(screen.queryByRole("link")).toBeNull();
  const button = await screen.findByRole("button");
  fireEvent.click(button);
  await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
  expect(copy).toHaveBeenCalledWith(url);
  fireEvent.click(button);
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(toast.success).toHaveBeenCalledOnce();
  const input = screen.getByRole<HTMLInputElement>("textbox");
  input.focus();
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe(url);
});
