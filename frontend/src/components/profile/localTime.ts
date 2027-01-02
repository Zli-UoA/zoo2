/** Parts of another user's local time, as shown on their profile. */
export type LocalTimeParts = {
  /** The zone's localized generic name (日本時間, Pacific Time). Empty when unknown. */
  place: string;
  /** Hours and minutes there, with the date when it differs from the viewer's. */
  time: string;
  /** `UTC+09:00`, `UTC-03:30`, `UTC+00:00`. */
  offset: string;
};

/**
 * The time at `now` in `zone` for a viewer in `viewerZone` (the device's by default). Null
 * when this browser cannot read the zone: then only its identifier is shown. Daylight saving,
 * the date line and offsets such as +05:45 come from the browser's tzdb at that instant.
 */
export function localTimeParts(
  now: number,
  zone: string,
  locale: string,
  viewerZone?: string,
): LocalTimeParts | null {
  let day: string;
  let viewerDay: string;
  let clock: string;
  let offsetName: string | undefined;
  let place = "";
  try {
    const dayFormat = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
    day = new Intl.DateTimeFormat("en-CA", { ...dayFormat, timeZone: zone }).format(now);
    viewerDay = new Intl.DateTimeFormat("en-CA", { ...dayFormat, timeZone: viewerZone }).format(
      now,
    );
    clock = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      ...(day !== viewerDay && { month: "short", day: "numeric", weekday: "short" }),
    }).format(now);
    offsetName = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(now)
      .find((part) => part.type === "timeZoneName")?.value;
  } catch {
    return null;
  }
  try {
    place =
      new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "longGeneric" })
        .formatToParts(now)
        .find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch {
    // Older engines without generic names show the time without a place.
  }
  // "GMT+09:00", or "GMT" for no offset.
  const offset = `UTC${offsetName?.replace(/^GMT/, "") || "+00:00"}`;
  return { place, time: clock, offset };
}

/** Milliseconds until the next minute starts, when the shown time changes. */
export function untilNextMinute(now: number) {
  return 60_000 - (now % 60_000);
}
