import { useTranslation } from "react-i18next";
import { useLocalDay } from "../../../hooks/useLocalDay";
import { DEFAULT_LOCALE, matchLocale, type Locale } from "../../../lib/i18n/locale";
import { normalizeUtcTimestamp, parseUtcTimestamp } from "../../../lib/timestamps";
import { formatClock, formatTime, fullTimestamp } from "./messageFormat";

/** 解釈できない日時は、`formatTime` と同じく入力をそのまま返す。 */
function clockLabel(createdAt: string, locale: Locale): string {
  const date = parseUtcTimestamp(createdAt);
  return Number.isNaN(date.getTime()) ? createdAt : formatClock(date, locale);
}

export function usePostTimestamp(createdAt: string) {
  const today = useLocalDay();
  const { i18n } = useTranslation();
  const locale = matchLocale(i18n.language ?? DEFAULT_LOCALE) ?? DEFAULT_LOCALE;
  return {
    today,
    dateTime: normalizeUtcTimestamp(createdAt),
    title: fullTimestamp(createdAt, locale),
    label: formatTime(createdAt, locale, today),
    /** 日付を含まない時刻。連投の続きで、同じ日の先頭の下に出す。 */
    clock: clockLabel(createdAt, locale),
  };
}

export function PostTimestamp({ createdAt, className }: { createdAt: string; className?: string }) {
  const { dateTime, title, label } = usePostTimestamp(createdAt);
  return (
    <time className={className} dateTime={dateTime} title={title}>
      {label}
    </time>
  );
}
