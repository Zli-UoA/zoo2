/**
 * The caller's time zone and interface language, sent with app commands and shortcuts. The server copies
 * them into the event's `data.client_timezone` / `data.client_locale` (docs/apps.md「対話イベントの共通の値」),
 * so an app such as a reminder bot can read "tomorrow at 9" in the person's own time zone.
 */
export function appClientContext(locale: string): {
  client_timezone?: string;
  client_locale: string;
} {
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    // Without a resolvable zone the app falls back to its own default.
    timeZone = undefined;
  }
  return { ...(timeZone ? { client_timezone: timeZone } : {}), client_locale: locale };
}
