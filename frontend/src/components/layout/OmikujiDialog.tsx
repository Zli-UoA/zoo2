import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { SparklesIcon } from "lucide-react";

import {
  omikujiNewYear,
  omikujiRank,
  omikujiStorageKey,
  omikujiZodiacEmoji,
} from "../../lib/omikuji";
import { readStorageValue, writeStorageValue } from "../../lib/storage";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { OmikujiOpenContext } from "./omikuji-context";

const OmikujiContext = createContext<(() => void) | null>(null);

const currentDate = () => new Date();
const SUN_RAYS = Array.from({ length: 14 }, (_, index) => index * (360 / 14));
const BADGE_RAYS = Array.from({ length: 16 }, (_, index) => index * (360 / 16));

/** 元日の判定を現在日時から求め、日付が変わったら更新する。 */
function useOmikujiYear(now: () => Date): number | null {
  const nowRef = useRef(now);
  nowRef.current = now;
  const [year, setYear] = useState(() => omikujiNewYear(nowRef.current()));

  useEffect(() => {
    let timer: number | undefined;
    const check = () => {
      const current = nowRef.current();
      setYear(omikujiNewYear(current));
      window.clearTimeout(timer);
      const nextMidnight = new Date(
        current.getFullYear(),
        current.getMonth(),
        current.getDate() + 1,
        0,
        0,
        0,
        50,
      );
      timer = window.setTimeout(check, Math.max(1000, nextMidnight.getTime() - current.getTime()));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") check();
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return year;
}

/** 初日の出と連なる山の飾り。文字の読み上げには含めない。 */
function SunriseBackdrop() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      <div className="absolute -top-16 left-1/2 size-56 -translate-x-1/2 rounded-full bg-omikuji-sun/25 blur-3xl" />
      <svg
        viewBox="0 0 400 200"
        preserveAspectRatio="xMidYMid slice"
        className="absolute inset-x-0 top-0 h-56 w-full"
      >
        <g transform="translate(200 185)">
          <g
            className="text-omikuji-sun/45"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          >
            {SUN_RAYS.map((angle) => (
              <line key={angle} x1="0" y1="-70" x2="0" y2="-92" transform={`rotate(${angle})`} />
            ))}
          </g>
        </g>
        <g className="text-omikuji-sun/30">
          <circle cx="200" cy="185" r="78" fill="currentColor" />
        </g>
        <g className="text-omikuji-sun/65">
          <circle cx="200" cy="185" r="58" fill="currentColor" />
        </g>
        <g className="text-omikuji-mountain/25">
          <path
            d="M0 200 L54 132 L98 164 L166 96 L230 164 L292 128 L346 162 L400 122 L400 200 Z"
            fill="currentColor"
          />
        </g>
        <g className="text-omikuji-mountain/40">
          <path
            d="M0 200 L46 166 L92 182 L150 146 L212 186 L270 158 L334 184 L400 152 L400 200 Z"
            fill="currentColor"
          />
        </g>
      </svg>
      <svg
        viewBox="0 0 12 12"
        className="absolute top-5 left-8 size-3 text-omikuji-sun/80 motion-safe:animate-pulse"
      >
        <path d="M6 0 7.4 4.6 12 6 7.4 7.4 6 12 4.6 7.4 0 6 4.6 4.6Z" fill="currentColor" />
      </svg>
      <svg
        viewBox="0 0 12 12"
        className="absolute top-9 right-8 size-2.5 text-omikuji-sun/75 motion-safe:animate-pulse"
      >
        <path d="M6 0 7.4 4.6 12 6 7.4 7.4 6 12 4.6 7.4 0 6 4.6 4.6Z" fill="currentColor" />
      </svg>
      <span className="absolute top-20 left-5 size-1 rounded-full bg-omikuji-sun/70" />
      <span className="absolute top-16 right-4 size-1.5 rounded-full bg-omikuji-sun/60" />
      <span className="absolute top-24 right-10 size-1 rounded-full bg-omikuji-sun/70" />
      <span className="absolute top-24 left-10 size-1.5 rotate-45 rounded-sm bg-omikuji-vermilion/45" />
      <span className="absolute top-28 right-6 size-1.5 rotate-12 rounded-sm bg-omikuji-sun/70" />
      <span className="absolute top-14 left-16 size-1 rotate-45 rounded-sm bg-omikuji-vermilion/40" />
      <span className="absolute top-12 right-16 size-1 rotate-45 rounded-sm bg-omikuji-vermilion/35" />
    </div>
  );
}

/** 門松のまわりに広がる日の光。文字の読み上げには含めない。 */
function BadgeSunburst() {
  return (
    <svg aria-hidden="true" viewBox="0 0 100 100" className="absolute inset-0 size-full">
      <g
        className="text-omikuji-sun/55"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      >
        {BADGE_RAYS.map((angle) => (
          <line key={angle} x1="50" y1="5" x2="50" y2="17" transform={`rotate(${angle} 50 50)`} />
        ))}
      </g>
      <g className="text-omikuji-sun/20">
        <circle cx="50" cy="50" r="31" fill="currentColor" />
      </g>
    </svg>
  );
}

/**
 * 元日に一度だけおみくじを開き、レールのボタンから開き直せるようにする。
 * 結果はユーザー ID と年から決まり、開いた年を端末に覚えて二回目以降は自動で開かない。
 */
export function OmikujiProvider({
  userId,
  children,
  now = currentDate,
}: {
  userId: string | null;
  children: ReactNode;
  /** テストと Storybook で日付を固定する。 */
  now?: () => Date;
}) {
  const year = useOmikujiYear(now);
  const rank = useMemo(
    () => (year !== null && userId ? omikujiRank(userId, year) : null),
    [year, userId],
  );
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (year === null || !userId) {
      setOpen(false);
      return;
    }
    const key = omikujiStorageKey(userId);
    if (readStorageValue(key) === String(year)) return;
    writeStorageValue(key, String(year));
    setOpen(true);
  }, [year, userId]);

  const replay = useMemo(
    () => (year !== null && rank !== null ? () => setOpen(true) : null),
    [year, rank],
  );
  const dialogOpen = open && year !== null && rank !== null;

  return (
    <OmikujiContext.Provider value={replay}>
      <OmikujiOpenContext.Provider value={dialogOpen}>
        {children}
        {dialogOpen ? (
          <OmikujiDialog year={year} rank={rank} open={open} onOpenChange={setOpen} />
        ) : null}
      </OmikujiOpenContext.Provider>
    </OmikujiContext.Provider>
  );
}

export function OmikujiDialog({
  year,
  rank,
  open,
  onOpenChange,
}: {
  year: number;
  rank: ReturnType<typeof omikujiRank>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const zodiac = omikujiZodiacEmoji(year);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-md" showCloseButton={false}>
        <div className="relative overflow-hidden rounded-xl bg-omikuji-sky">
          <SunriseBackdrop />

          <span
            aria-hidden="true"
            className="absolute top-4 left-4 z-10 flex size-10 -rotate-3 items-center justify-center rounded-full bg-omikuji-paper/90 text-xl shadow-sm ring-1 ring-omikuji-vermilion/20"
          >
            {zodiac}
          </span>
          <span
            aria-hidden="true"
            className="absolute top-4 right-4 z-10 flex size-11 -rotate-6 flex-col items-center justify-center rounded-md border-2 border-omikuji-vermilion bg-omikuji-paper/90 text-2xs font-bold leading-tight text-omikuji-vermilion shadow-sm"
          >
            <span>元</span>
            <span>旦</span>
          </span>

          <div className="relative z-10 flex flex-col px-4 pt-6 pb-5">
            <DialogHeader className="mb-4 items-center gap-1.5 text-center">
              <span
                aria-hidden="true"
                className="relative mb-1 flex size-16 items-center justify-center"
              >
                <BadgeSunburst />
                <span className="relative flex size-12 items-center justify-center rounded-full bg-omikuji-paper/90 text-3xl shadow-sm ring-1 ring-omikuji-vermilion/15">
                  🎍
                </span>
              </span>
              <DialogTitle className="text-xl font-bold tracking-widest">
                {t("omikuji.title", { year })}
              </DialogTitle>
              <DialogDescription className="text-xs">{t("omikuji.description")}</DialogDescription>
            </DialogHeader>

            <div className="mx-1 rounded-2xl border border-omikuji-vermilion/20 bg-omikuji-paper px-5 pt-4 pb-5 text-omikuji-paper-foreground shadow-lg">
              <div className="flex items-center justify-between text-2xs font-semibold tracking-widest text-omikuji-vermilion">
                <span aria-hidden="true">御神籤</span>
                <span className="flex items-center gap-1.5 tracking-normal text-omikuji-paper-foreground/75">
                  <span aria-hidden="true">{zodiac}</span>
                  <span>{year}</span>
                </span>
              </div>

              <div className="mt-4 flex items-center justify-center gap-3">
                <span aria-hidden="true" className="h-px flex-1 bg-omikuji-vermilion/25" />
                <p className="text-center text-4xl leading-tight font-black tracking-widest text-omikuji-vermilion drop-shadow-sm">
                  {t(`omikuji.ranks.${rank}`)}
                </p>
                <span aria-hidden="true" className="h-px flex-1 bg-omikuji-vermilion/25" />
              </div>

              <p className="mt-4 text-center text-sm leading-relaxed text-omikuji-paper-foreground/85">
                {t(`omikuji.messages.${rank}`)}
              </p>

              <div className="mt-5 flex items-end justify-between">
                <div aria-hidden="true" className="flex gap-1.5 text-omikuji-vermilion/35">
                  <span className="size-1.5 rounded-full bg-current" />
                  <span className="size-1.5 rounded-full bg-current" />
                  <span className="size-1.5 rounded-full bg-current" />
                </div>
                <span
                  aria-hidden="true"
                  className="flex size-11 -rotate-6 items-center justify-center rounded-md border-2 border-omikuji-vermilion/85 text-sm font-bold text-omikuji-vermilion"
                >
                  福
                </span>
              </div>
            </div>

            <div className="mt-4 flex flex-col items-center gap-3">
              <p className="flex items-center gap-2 text-xs text-foreground/75">
                <span aria-hidden="true" className="size-1 rotate-45 bg-omikuji-vermilion/70" />
                <span>{t("omikuji.wish")}</span>
                <span aria-hidden="true" className="size-1 rotate-45 bg-omikuji-vermilion/70" />
              </p>
              <Button onClick={() => onOpenChange(false)}>{t("common.close")}</Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function OmikujiButton() {
  const { t } = useTranslation();
  const replay = useContext(OmikujiContext);
  if (!replay) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10"
      onClick={replay}
      aria-label={t("omikuji.open")}
      title={t("omikuji.open")}
    >
      <SparklesIcon aria-hidden="true" className="size-5 text-muted-foreground" />
    </Button>
  );
}
