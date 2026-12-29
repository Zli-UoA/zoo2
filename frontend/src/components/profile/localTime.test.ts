import { describe, expect, it } from "vite-plus/test";
import { localTimeParts, untilNextMinute } from "./localTime";

const at = (iso: string) => Date.parse(iso);

describe("localTimeParts", () => {
  it("shows the place, the time and the offset as UTC", () => {
    const parts = localTimeParts(at("2026-12-27T05:05:00Z"), "Asia/Tokyo", "ja", "Asia/Tokyo");
    expect(parts).toEqual({ place: "日本標準時", time: "14:05", offset: "UTC+09:00" });
  });

  it("follows daylight saving at its start and end", () => {
    const ny = (iso: string) =>
      localTimeParts(at(iso), "America/New_York", "en", "America/New_York");
    // 2026-03-08 02:00 EST becomes 03:00 EDT.
    expect(ny("2026-03-08T06:59:00Z")).toMatchObject({ time: "01:59 AM", offset: "UTC-05:00" });
    expect(ny("2026-03-08T07:00:00Z")).toMatchObject({ time: "03:00 AM", offset: "UTC-04:00" });
    // 2026-11-01 02:00 EDT becomes 01:00 EST.
    expect(ny("2026-11-01T05:59:00Z")).toMatchObject({ time: "01:59 AM", offset: "UTC-04:00" });
    expect(ny("2026-11-01T06:00:00Z")).toMatchObject({ time: "01:00 AM", offset: "UTC-05:00" });
  });

  it("adds the date when it differs from the viewer's, across the date line", () => {
    const now = at("2026-12-27T11:00:00Z");
    // Kiritimati is UTC+14, Pago Pago UTC-11: 25 hours apart.
    const ahead = localTimeParts(now, "Pacific/Kiritimati", "en", "Pacific/Pago_Pago");
    expect(ahead?.time).toMatch(/Mon, Dec 28.*01:00 AM/);
    expect(ahead?.offset).toBe("UTC+14:00");
    const behind = localTimeParts(now, "Pacific/Pago_Pago", "en", "Pacific/Kiritimati");
    expect(behind?.time).toMatch(/Sun, Dec 27.*12:00 AM/);
    expect(behind?.offset).toBe("UTC-11:00");
    // The same day shows only the time.
    expect(localTimeParts(now, "Asia/Tokyo", "en", "Asia/Seoul")?.time).toBe("08:00 PM");
  });

  it("keeps offsets that are not whole hours", () => {
    const now = at("2026-12-27T00:00:00Z");
    expect(localTimeParts(now, "Asia/Kathmandu", "en", "UTC")).toMatchObject({
      time: "05:45 AM",
      offset: "UTC+05:45",
    });
    expect(localTimeParts(now, "Australia/Eucla", "en", "UTC")).toMatchObject({
      time: "08:45 AM",
      offset: "UTC+08:45",
    });
    expect(localTimeParts(now, "UTC", "en", "UTC")?.offset).toBe("UTC+00:00");
  });

  it("gives up on names this browser cannot read, so only the identifier is shown", () => {
    expect(localTimeParts(Date.now(), "Mars/Olympus_Mons", "en")).toBeNull();
  });
});

describe("untilNextMinute", () => {
  it("waits for the next minute boundary", () => {
    expect(untilNextMinute(at("2026-12-27T00:00:59.500Z"))).toBe(500);
    expect(untilNextMinute(at("2026-12-27T00:01:00Z"))).toBe(60_000);
  });
});
