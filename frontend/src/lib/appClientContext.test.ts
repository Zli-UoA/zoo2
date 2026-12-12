import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { appClientContext } from "./appClientContext";

describe("appClientContext", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends the resolved IANA time zone and the interface language", () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(appClientContext("ja")).toEqual({ client_timezone: zone, client_locale: "ja" });
  });

  it("leaves the time zone out when the runtime cannot resolve one", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new RangeError("no time zone data");
    });
    expect(appClientContext("en")).toEqual({ client_locale: "en" });
  });
});
