import { useSyncExternalStore, type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { SettingRow } from "../ui/control-panel";
import { Switch } from "../ui/switch";
import {
  StatusContext,
  liveStatus,
  parseInstant,
  useExpiryClock,
  type StatusRow,
} from "./status-context";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "../ui/dropdown-menu";
import { BellOff, Clock3, Globe2, Smile, UserPen, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { localTimeParts, untilNextMinute } from "./localTime";
import { readDeviceZone, watchDeviceZone } from "../../lib/presence/deviceZone";
import { Trans, useTranslation } from "react-i18next";
import { useKitchenCatalog } from "../../hooks/useKitchenCatalog";
import { kitchenParts } from "../../lib/emoji/kitchen";
import { ReactionEmoji } from "../chat/messages/ReactionEmoji";
import { ReactionPicker } from "../chat/messages/ReactionPicker";
import { MfmAccountsProvider } from "../chat/messages/MfmAccounts";
import { useAuthZAccounts } from "../../lib/emoji/accounts";
import { isAvatarSource } from "../chat/AppIdentity";
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from "../ui/avatar";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

export type StatusMember = {
  id: string;
  name: string;
  handle: string;
  avatarUrl?: string | null;
  /** Unknown presence (not loaded or failed) shows no lamp. */
  presence?: "active" | "away";
  emoji: string;
  text: string;
  expiresAt: number | null;
  /**
   * The user's IANA time zone. Null (unset) omits the local time row; undefined is not known
   * from the roster, so the profile reads it when opened.
   */
  timeZone?: string | null;
  /** The own profile revision this value comes from; saves send it as `base_rev`. */
  rev?: number;
};

/** The status saved on the server, as answered (the editor judges the expiry when it shows it). */
export type SavedStatus = { emoji: string; text: string; expiresAt: number | null };

/**
 * Another save landed first. `rev` is the current revision to save from after checking, and
 * `current` the status saved now, shown next to the kept input.
 */
export class StatusConflictError extends Error {
  constructor(
    readonly rev: number,
    readonly current: SavedStatus,
  ) {
    super("profile_conflict");
    this.name = "StatusConflictError";
  }
}

function Glyph({ emoji }: { emoji: string }) {
  const { catalog } = useKitchenCatalog(!!kitchenParts(emoji));
  return (
    <span className="inline-flex max-w-full items-center overflow-hidden">
      <ReactionEmoji emoji={emoji} catalog={catalog} />
    </span>
  );
}

function InlineGlyph({ emoji }: { emoji: string }) {
  return (
    <span className="inline-flex max-w-10 align-middle">
      <Glyph emoji={emoji} />
    </span>
  );
}

/** A row outside the shared roster has no place in the provider's clock, so it watches its own expiry. */
function RowEmoji({ row, now, clock }: { row: StatusRow; now: number; clock: () => number }) {
  const current = useExpiryClock([parseInstant(row.status_expires_at)], now, clock);
  const { emoji } = liveStatus(row, current);
  return emoji ? <InlineGlyph emoji={emoji} /> : null;
}

/** Presence lamp on an avatar. Unknown presence shows nothing. */
export function PresenceBadge({ presence }: { presence?: "active" | "away" }) {
  const { t } = useTranslation();
  if (!presence) return null;
  return (
    <AvatarBadge presence={presence}>
      <span className="sr-only">
        {presence === "active" ? t("userStatus.active") : t("userStatus.away")}
      </span>
    </AvatarBadge>
  );
}
function Lamp({ member }: { member: StatusMember }) {
  return <PresenceBadge presence={member.presence} />;
}
function StatusAvatar({ member, large = false }: { member: StatusMember; large?: boolean }) {
  return (
    <Avatar size={large ? "lg" : "default"}>
      {isAvatarSource(member.avatarUrl) && <AvatarImage src={member.avatarUrl} alt="" />}
      <AvatarFallback>{member.name.slice(0, 1)}</AvatarFallback>
      <Lamp member={member} />
    </Avatar>
  );
}

function Identity({ member, large = false }: { member: StatusMember; large?: boolean }) {
  return (
    <>
      <StatusAvatar member={member} large={large} />
      <span className="flex min-w-0 flex-col items-start">
        <span className="max-w-full truncate font-semibold">{member.name}</span>
        <span className="max-w-full truncate text-xs text-muted-foreground">@{member.handle}</span>
      </span>
    </>
  );
}

export function StatusMenu({
  member,
  now,
  clock,
  onEdit,
  onManualAway,
  manualAway,
  pausedUntil,
  pauseKnown = true,
  settingsRev,
  onPause,
  onMenuOpen,
  profileUrl,
}: {
  member: StatusMember;
  now: number;
  /** Current time for new pause deadlines; `now` may lag behind while nothing expires. */
  clock: () => number;
  onEdit: () => void;
  /** The AuthZ page for the name and icon. The rail's avatar opened it before this menu. */
  profileUrl?: string | null;
  /** `baseRev`: the revision of the settings the menu showed when it opened. */
  onManualAway?: (away: boolean, baseRev?: number) => void;
  /** Whether away is set by hand. Defaults to the shown presence (Storybook). */
  manualAway?: boolean;
  pausedUntil?: number | null;
  /** Whether the pause is known (read); unknown shows neither on nor off. Defaults to true. */
  pauseKnown?: boolean;
  /**
   * The revision of the shown settings (manual away, pause). Kept from the moment the menu opens
   * and passed to the actions, so a change saved elsewhere meanwhile ends in a conflict instead of
   * being overwritten by an action chosen from the older menu.
   */
  settingsRev?: number;
  onPause?: (until: number | null, baseRev?: number) => void;
  /** The menu opened (reads the own settings again if they are still unknown). */
  onMenuOpen?: () => void;
}) {
  const { t } = useTranslation();
  // The toggle follows the manual setting; an unknown lamp still offers going away.
  const live = {
    active: !(manualAway ?? member.presence === "away"),
    paused: pausedUntil != null && pausedUntil > now,
    known: pauseKnown,
    rev: settingsRev,
  };
  // While open, the items stay as they were when the menu opened, so a change from another
  // device (or a pause running out) does not swap the item under the pointer or the keyboard
  // highlight for another action. What they send is then at most a repeat of the current value.
  const [opened, setOpened] = useState<typeof live | null>(null);
  const { active, paused, known, rev } = opened ?? live;
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        setOpened(open ? live : null);
        if (open) onMenuOpen?.();
      }}
    >
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon-touch" />}
        aria-label={t("userStatus.menu", { name: member.name })}
      >
        <StatusAvatar member={member} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-80 max-w-[calc(100vw-1rem)]"
      >
        <div className="flex items-center gap-3 p-3 text-sm">
          <Identity member={member} large />
        </div>
        <DropdownMenuItem onClick={onEdit}>
          <span className="flex w-full min-w-0 items-center gap-2 rounded-md border border-input bg-background px-3 py-2 text-muted-foreground">
            <span className="flex max-w-10">
              {member.emoji ? <Glyph emoji={member.emoji} /> : <Smile />}
            </span>
            <span className="truncate">{t("userStatus.update")}</span>
          </span>
        </DropdownMenuItem>
        {profileUrl && (
          <DropdownMenuLinkItem href={profileUrl}>
            <span className="flex items-center gap-2 px-2 py-1.5">
              <UserPen />
              {t("auth.profile")}
            </span>
          </DropdownMenuLinkItem>
        )}
        {(onManualAway || onPause) && <DropdownMenuSeparator />}
        {onManualAway && (
          <DropdownMenuItem onClick={() => onManualAway(active, rev)}>
            <span className="px-2 py-1.5 whitespace-normal">
              {active ? (
                <Trans i18nKey="userStatus.setAway" components={{ strong: <strong /> }} />
              ) : (
                <Trans i18nKey="userStatus.setActive" components={{ strong: <strong /> }} />
              )}
            </span>
          </DropdownMenuItem>
        )}
        {onPause && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex flex-1 items-center justify-between gap-2 px-2 py-1.5">
                {t("notifications.title")}
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  {paused && <BellOff />}
                  {!known
                    ? t("userStatus.unknown")
                    : paused
                      ? t("userStatus.off")
                      : t("userStatus.on")}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {/* Unknown (the own settings could not be read yet): resuming is offered too. */}
              {(paused || !known) && (
                <>
                  <DropdownMenuItem onClick={() => onPause(null, rev)}>
                    {t("userStatus.resume")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t("userStatus.pause")}</DropdownMenuLabel>
                {(
                  [
                    [30, t("userStatus.minutes30")],
                    [60, t("userStatus.hours1")],
                    [120, t("userStatus.hours2")],
                  ] as const
                ).map(([minutes, label]) => (
                  <DropdownMenuItem
                    key={minutes}
                    onClick={() => onPause(clock() + minutes * 60000, rev)}
                  >
                    <span className="py-1">{label}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function localTime(timestamp: number, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  }).format(timestamp);
}

function StatusEditor({
  member,
  shared,
  clock,
  saving,
  onSave,
  onCancel,
}: {
  member: StatusMember;
  /** The shared status clock's time. It moves back with a wall clock corrected on wake-up. */
  shared: number;
  /** Read at each render so relative expiries start from the moment of editing. */
  clock: () => number;
  /** This editor's save is in flight. */
  saving: boolean;
  onSave: (next: StatusMember) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const now = clock();
  const [picker, setPicker] = useState(false);
  const [failed, setFailed] = useState<"failed" | "conflict" | "cleared" | null>(null);
  // The revision the editor opened with, not the one that arrives while editing: a change saved
  // elsewhere meanwhile must make this save fail instead of being overwritten.
  const [baseRev, setBaseRev] = useState(member.rev);
  // The status saved elsewhere, shown after a conflict until the user copies it into the input.
  const [conflict, setConflict] = useState<SavedStatus | null>(null);
  // "Keep" means the deadline shown when editing started (or the one copied from a conflict),
  // not whatever the own value becomes after a conflict.
  const [kept, setKept] = useState(member.expiresAt);
  // The shared clock follows the own value, which may no longer carry these deadlines (another
  // device saved without one). Re-render when they pass so "keep" and the conflict panel update.
  // Based on the shared clock, so a wall clock set back on wake-up re-arms this timer too.
  useExpiryClock([kept, conflict?.expiresAt ?? null], shared, clock);
  // While saving, the inputs are disabled (as on Android and in the TUI): a change made after
  // sending would not be saved, and closing on success would drop it.
  // After a failure, return focus to the input, which lost it when it was disabled.
  const [refocus, setRefocus] = useState(false);
  useEffect(() => {
    if (!refocus || saving) return;
    setRefocus(false);
    textInput.current?.focus();
  }, [refocus, saving]);
  // Keep the input when saving fails so the user can retry.
  const save = async (next: StatusMember, clearing = false) => {
    setFailed(null);
    try {
      await onSave({ ...next, rev: baseRev });
    } catch (error) {
      if (error instanceof StatusConflictError) {
        // The next save starts from the value now shown, after the user has checked it.
        setBaseRev(error.rev);
        const current = error.current;
        if (clearing) {
          // A rejected clear stays a clear: empty the input so saving again sends the clear,
          // not the value from before it.
          setEmoji("");
          setText("");
          setExpiry("never");
          const at = clock();
          const live = current.expiresAt !== null && current.expiresAt <= at ? null : current;
          if (!live?.emoji && !live?.text) {
            // Nothing to compare: the saved status is already unset.
            setConflict(null);
            setFailed("cleared");
            setRefocus(true);
            return;
          }
        }
        setConflict(current);
        setFailed("conflict");
      } else {
        setFailed("failed");
      }
      setRefocus(true);
    }
  };
  const [emoji, setEmoji] = useState(member.emoji);
  const [text, setText] = useState(member.text);
  const textInput = useRef<HTMLInputElement>(null);

  const [picked, setExpiry] = useState(member.expiresAt ? "keep" : "never");
  const keepAt = kept !== null && kept > now ? kept : null;
  // If the current status expires while editing, "keep" disappears from the list. Save what the
  // list then shows (its first choice) instead of treating the missing deadline as "never".
  const expiry = picked === "keep" && keepAt === null ? "30" : picked;
  const [custom, setCustom] = useState("");
  const tooLong = Array.from(text).length > 100;
  // Relative choices count from the given moment: rendering for the preview, submit for saving.
  const expiryFrom = (at: number) => {
    const end = new Date(at);
    end.setHours(24, 0, 0, 0);
    return expiry === "keep"
      ? keepAt
      : expiry === "never"
        ? null
        : expiry === "today"
          ? end.getTime()
          : expiry === "custom"
            ? Date.parse(custom)
            : at + Number(expiry) * 60000;
  };
  const expiresAt = expiryFrom(now);
  const hasStatus = !!(emoji || text.trim());
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const at = clock();
        const next = expiryFrom(at);
        if (hasStatus && next !== null && !(next > at)) {
          setFailed("failed");
          return;
        }
        // Saving empty text and emoji clears the status, the same as the clear button.
        void save(
          {
            ...member,
            emoji,
            text: text.trim(),
            expiresAt: hasStatus ? next : null,
          },
          !hasStatus,
        );
      }}
    >
      <div className="space-y-2">
        <h3 className="font-semibold">{t("userStatus.status")}</h3>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={t("reactions.tabEmoji")}
            disabled={saving}
            onClick={() => setPicker(true)}
          >
            {emoji ? <Glyph emoji={emoji} /> : <Smile />}
          </Button>
          <ReactionPicker open={picker} onOpenChange={setPicker} onSelect={setEmoji} />
          <Input
            ref={textInput}
            className="min-w-0 flex-1"
            aria-label={t("userStatus.status")}
            aria-invalid={tooLong}
            disabled={saving}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t("userStatus.placeholder")}
          />
          {emoji && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={t("userStatus.removeEmoji")}
              disabled={saving}
              onClick={() => setEmoji("")}
            >
              <X />
            </Button>
          )}
        </div>
        {tooLong && (
          <span role="alert" className="text-xs text-destructive">
            {Array.from(text).length} / 100
          </span>
        )}
      </div>
      <label className="grid gap-2">
        {t("userStatus.expiry")}
        <Select
          className="w-full"
          disabled={!hasStatus || saving}
          value={expiry}
          onChange={(e) => setExpiry(e.target.value)}
        >
          {keepAt && <option value="keep">{t("userStatus.keep")}</option>}
          <option value="30">{t("userStatus.halfHour")}</option>
          <option value="60">{t("userStatus.hour")}</option>
          <option value="today">{t("userStatus.today")}</option>
          <option value="custom">{t("userStatus.custom")}</option>
          <option value="never">{t("userStatus.never")}</option>
        </Select>
      </label>
      {expiry === "custom" && hasStatus && (
        <Input
          type="datetime-local"
          aria-label={t("userStatus.custom")}
          value={custom}
          disabled={saving}
          required
          onChange={(e) => setCustom(e.target.value)}
        />
      )}
      <p className="text-xs text-muted-foreground">{t("userStatus.visibility")}</p>
      {failed === "cleared" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("userStatus.alreadyCleared")}
        </p>
      ) : (
        failed && (
          <p role="alert" className="text-sm text-destructive">
            {failed === "conflict" ? t("userStatus.conflict") : t("userStatus.saveFailed")}
          </p>
        )
      )}
      {conflict && (
        <SavedElsewhere
          status={conflict}
          now={now}
          disabled={saving}
          onUse={() => {
            // Continue in the input. Move focus before the panel (and this button) goes away:
            // otherwise the dialog moves focus from the removed button to itself on the next
            // frame, and what the user has started typing by then stops reaching the input.
            textInput.current?.focus();
            // Judge the expiry when copying, as shown: an expired status copies as unset.
            const at = clock();
            const live = conflict.expiresAt !== null && conflict.expiresAt <= at ? null : conflict;
            setEmoji(live?.emoji ?? "");
            setText(live?.text ?? "");
            setKept(live?.expiresAt ?? null);
            setExpiry(live?.expiresAt ? "keep" : "never");
            setConflict(null);
            setFailed(null);
          }}
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {(member.text || member.emoji) && (
          <Button
            className="mr-auto"
            type="button"
            variant="ghost"
            disabled={saving}
            onClick={() => void save({ ...member, emoji: "", text: "", expiresAt: null }, true)}
          >
            {t("userStatus.clear")}
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          disabled={saving || tooLong || (hasStatus && expiresAt !== null && !(expiresAt > now))}
        >
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}

/** After a conflict: the status saved now, next to the kept input, with a way to start from it. */
function SavedElsewhere({
  status,
  now,
  disabled,
  onUse,
}: {
  status: SavedStatus;
  now: number;
  disabled: boolean;
  onUse: () => void;
}) {
  const { t, i18n } = useTranslation();
  const live = status.expiresAt !== null && status.expiresAt <= now ? null : status;
  return (
    <section
      aria-label={t("userStatus.savedNow")}
      className="space-y-2 rounded-lg bg-muted p-4 text-sm"
    >
      <h3 className="text-xs font-medium text-muted-foreground">{t("userStatus.savedNow")}</h3>
      <div className="flex flex-wrap items-start gap-2 font-medium">
        {live?.emoji && <Glyph emoji={live.emoji} />}
        <span className="whitespace-pre-wrap wrap-anywhere">
          {live?.text || (!live?.emoji && t("userStatus.unset"))}
        </span>
      </div>
      {live?.expiresAt && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Clock3 className="size-4" />
          {t("userStatus.until", { time: localTime(live.expiresAt, i18n.language) })}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onUse}>
          {t("userStatus.useSaved")}
        </Button>
      </div>
    </section>
  );
}

function ProfileStatus({
  member,
  clock,
  zone,
}: {
  member: StatusMember;
  clock: () => number;
  /** The time zone row while it is read separately: loading, or failed with a retry. */
  zone?: { retry?: () => void };
}) {
  const { t, i18n } = useTranslation();
  return (
    <div className="space-y-3 text-sm">
      <div className="space-y-2 rounded-lg bg-muted p-4">
        <h3 className="text-xs font-medium text-muted-foreground">{t("userStatus.status")}</h3>
        <div className="flex flex-wrap items-start gap-2 font-medium">
          {member.emoji && <Glyph emoji={member.emoji} />}
          <span className="whitespace-pre-wrap wrap-anywhere">
            {member.text || (!member.emoji && t("userStatus.unset"))}
          </span>
        </div>
        {member.expiresAt && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Clock3 className="size-4" />
            {t("userStatus.until", {
              time: localTime(member.expiresAt, i18n.language),
            })}
          </p>
        )}
      </div>
      {zone ? (
        <PendingLocalTime retry={zone.retry} />
      ) : (
        member.timeZone && <LocalTime zone={member.timeZone} clock={clock} />
      )}
    </div>
  );
}

/** The local time row while the profile is read: loading, or (with `retry`) failed to load. */
function PendingLocalTime({ retry }: { retry?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3">
      <Globe2 className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <h3 className="text-xs text-muted-foreground">{t("userStatus.local")}</h3>
        {retry ? (
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="text-destructive">
              {t("userStatus.localTimeFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={retry}>
              {t("userStatus.retry")}
            </Button>
          </div>
        ) : (
          <p role="status" className="mt-1 text-muted-foreground">
            {t("common.loading")}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The current time of `clock`, moved at each minute boundary while shown and on returning to
 * the page. A fixed clock (stories) keeps its value, so the timer fires once and stops.
 */
function useMinuteClock(clock: () => number) {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(clock()), untilNextMinute(now) + 50);
    return () => window.clearTimeout(timer);
  }, [now, clock]);
  useEffect(() => {
    const wake = () => {
      if (!document.hidden) setNow(clock());
    };
    document.addEventListener("visibilitychange", wake);
    return () => document.removeEventListener("visibilitychange", wake);
  }, [clock]);
  return now;
}

/** Another user's local time: 「日本時間 14:05（Asia/Tokyo、UTC+09:00）」. */
export function LocalTime({ zone, clock = Date.now }: { zone: string; clock?: () => number }) {
  const { t, i18n } = useTranslation();
  const now = useMinuteClock(clock);
  const parts = localTimeParts(now, zone, i18n.language);
  return (
    <div className="flex items-center gap-3">
      <Globe2 className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 wrap-anywhere">
        <h3 className="text-xs text-muted-foreground">{t("userStatus.local")}</h3>
        <p className="mt-1 font-medium tabular-nums">
          {parts ? t("userStatus.localTime", { ...parts, zone }) : zone}
        </p>
      </div>
    </div>
  );
}

/** A user profile as `GET /api/users/{id}/profile` answers it. */
export type ProfileRow = StatusRow & { time_zone?: string | null };

/**
 * A profile read once when shown, through the profile API that checks who may see it. A user
 * in the shared roster (`member`) shows the roster's status at once and only takes the time
 * zone, which the roster does not carry, from the answer. A user outside it (no shared channel)
 * shows that it is loading, not "unset", and a failure offers a retry.
 */
function LoadedProfileStatus({
  userId,
  member,
  load,
  now: shared,
  clock,
}: {
  userId: string;
  member?: StatusMember;
  load: (userId: string, signal: AbortSignal) => Promise<ProfileRow>;
  /** The shared status clock. It moves on wake-up, so the expiry is judged again then. */
  now: number;
  clock: () => number;
}) {
  const [row, setRow] = useState<ProfileRow | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setRow("loading");
    const controller = new AbortController();
    load(userId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setRow(value);
      },
      () => {
        if (!controller.signal.aborted) setRow("failed");
      },
    );
    return () => controller.abort();
  }, [userId, load, attempt]);
  const loaded = typeof row === "object" ? row : null;
  const now = useExpiryClock(
    [member ? null : parseInstant(loaded?.status_expires_at)],
    shared,
    clock,
  );
  if (member) {
    // The roster's status shows at once; the time zone row says it is loading until read, and a
    // failure offers a retry instead of looking unset.
    const retry = () => setAttempt((value) => value + 1);
    return (
      <ProfileStatus
        member={{ ...member, timeZone: loaded?.time_zone ?? null }}
        clock={clock}
        zone={loaded ? undefined : { retry: row === "failed" ? retry : undefined }}
      />
    );
  }
  if (loaded) {
    return (
      <ProfileStatus
        member={{
          id: userId,
          name: "",
          handle: "",
          ...liveStatus(loaded, now),
          timeZone: loaded.time_zone ?? null,
        }}
        clock={clock}
      />
    );
  }
  return (
    <PendingProfileStatus
      retry={row === "failed" ? () => setAttempt((value) => value + 1) : undefined}
    />
  );
}

/** A profile status not known yet: loading, or (with `retry`) failed to load. Never "unset". */
function PendingProfileStatus({ retry }: { retry?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 rounded-lg bg-muted p-4 text-sm">
      <h3 className="text-xs font-medium text-muted-foreground">{t("userStatus.status")}</h3>
      {retry ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-destructive">
            {t("userStatus.loadFailed")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={retry}>
            {t("userStatus.retry")}
          </Button>
        </div>
      ) : (
        <p role="status" className="text-muted-foreground">
          {t("common.loading")}
        </p>
      )}
    </div>
  );
}

function readZone() {
  return readDeviceZone() ?? "";
}
function noWatch() {
  return () => {};
}

/** The device time zone (empty when unknown), re-read locally while `watch` is on. */
export function useDeviceZone(watch = true) {
  return useSyncExternalStore(watch ? watchDeviceZone : noWatch, readZone) || null;
}

let zoneNames: string[] | null = null;
function supportedZones() {
  zoneNames ??= (() => {
    try {
      return Intl.supportedValuesOf("timeZone");
    } catch {
      return [];
    }
  })();
  return zoneNames;
}

/** The own time zone setting, given to the settings screen. */
export type ZoneSetting = {
  /** The saved zone; null is unset. */
  value: string | null;
  manual: boolean;
  /** A change is being saved; the controls wait for its answer. */
  saving?: boolean;
  /** Null switches to automatic (with the device zone); a name chooses it by hand. */
  onChange: (zone: string | null) => void;
  /**
   * The settings were opened. Saving a zone keeps the profile revision, so a change made on
   * another device is read only then.
   */
  onOpen?: () => void;
  /**
   * The own profile has not been read yet (still loading, or `failed`): the setting is not
   * known, unlike an older server without time zones, which shows no row. `retry` reads again.
   */
  pending?: { failed: boolean; retry: () => void };
};

function ZoneSettings({ zone }: { zone: ZoneSetting }) {
  const { t } = useTranslation();
  const detected = useDeviceZone(!zone.manual && !zone.pending);
  // Once per opening: the handler may change with every render of the settings.
  const onOpen = useRef(zone.onOpen);
  useEffect(() => onOpen.current?.(), []);
  if (zone.pending) {
    return (
      <SettingRow
        icon={<Globe2 />}
        label={t("userStatus.zone")}
        description={t("userStatus.public")}
      >
        {zone.pending.failed ? (
          <div className="flex flex-col items-end gap-2 text-sm">
            <p role="alert" className="text-destructive">
              {t("userStatus.zoneLoadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={zone.pending.retry}>
              {t("userStatus.retry")}
            </Button>
          </div>
        ) : (
          <span role="status" className="text-sm text-muted-foreground">
            {t("common.loading")}
          </span>
        )}
      </SettingRow>
    );
  }
  // Automatic shows what this device detects; manual starts the list at the current value.
  const current = zone.value ?? detected ?? "UTC";
  // Turning automatic off keeps by hand the zone shown while automatic.
  const shown = detected ?? zone.value ?? "UTC";
  return (
    <SettingRow icon={<Globe2 />} label={t("userStatus.zone")} description={t("userStatus.public")}>
      <div className="flex flex-col items-end gap-2 text-sm">
        <label className="flex items-center gap-2">
          {t("userStatus.auto")}
          <Switch
            aria-label={t("userStatus.auto")}
            checked={!zone.manual}
            disabled={zone.saving}
            onCheckedChange={(checked) => zone.onChange(checked ? null : shown)}
          />
        </label>
        {zone.manual ? (
          <Select
            aria-label={t("userStatus.zone")}
            value={current}
            disabled={zone.saving}
            onChange={(e) => zone.onChange(e.target.value)}
          >
            {Array.from(new Set([current, "UTC", ...supportedZones()])).map((value) => (
              <option key={value}>{value}</option>
            ))}
          </Select>
        ) : (
          <span className="text-muted-foreground">
            {detected ?? zone.value ?? t("userStatus.unset")}
          </span>
        )}
      </div>
    </SettingRow>
  );
}

export function UserStatusProvider({
  members,
  selfId,
  now,
  clock = Date.now,
  children,
  onSave,
  onManualAway,
  manualAway,
  onPause,
  pausedUntil,
  pauseKnown,
  settingsRev,
  onMenuOpen,
  zone,
  renderBadge,
  selfLoad,
  profileUrl,
  loadProfile,
  rosterSynced = true,
}: {
  members: StatusMember[];
  selfId: string;
  /** The AuthZ page for the name and icon, linked from the own menu. */
  profileUrl?: string | null;
  /**
   * Reads the status of a user outside `members` when their profile is opened. Only once the
   * roster has synced (`rosterSynced`): before that, a co-member's row may simply not have arrived.
   */
  loadProfile?: (userId: string, signal: AbortSignal) => Promise<ProfileRow>;
  /** The roster (`members`) has finished its first network sync. Defaults to true. */
  rosterSynced?: boolean;
  /** The own status is not known yet; the editor opens once it is. */
  selfLoad?: { state: "loading" | "failed"; retry: () => void };
  now: number;
  children: ReactNode;
  /** Wall clock for new deadlines. Stories pass a fixed time. */
  clock?: () => number;
  /** Rejects when saving fails; the editor stays open with the input. */
  onSave: (member: StatusMember) => Promise<void>;
  onManualAway?: (away: boolean, baseRev?: number) => void;
  /** Whether away is set by hand; without it the own presence decides the toggle. */
  manualAway?: boolean;
  onPause?: (until: number | null, baseRev?: number) => void;
  pausedUntil?: number | null;
  /** Whether the pause is known; see `StatusMenu`. */
  pauseKnown?: boolean;
  /** The revision of the shown settings; see `StatusMenu`. */
  settingsRev?: number;
  /** The own menu opened. */
  onMenuOpen?: () => void;
  /** Time zone setting shown only in Settings. */
  zone?: ZoneSetting;
  /** Live lamps that read presence themselves instead of from `members`. */
  renderBadge?: (userId: string, channelId?: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  // Saving lives here so closing and reopening the editor cannot start a second save before
  // the first answer: a later PATCH must not land before an earlier one.
  const [session, setSession] = useState(0);
  const sessionRef = useRef(0);
  const [savingIn, setSavingIn] = useState<number | null>(null);
  const savingRef = useRef(false);
  // The dialog renders outside the shell, so it supplies the shared account list itself: the
  // emoji picker searches account emojis and saved `:@name:` statuses resolve to images.
  const accounts = useAuthZAccounts();
  const byId = new Map(
    members.map((member) => {
      return [
        member.id,
        member.expiresAt !== null && member.expiresAt <= now
          ? { ...member, emoji: "", text: "", expiresAt: null }
          : member,
      ] as const;
    }),
  );
  const me = byId.get(selfId);
  if (!me) return children;
  return (
    <StatusContext.Provider
      value={{
        account: (
          <StatusMenu
            member={me}
            now={now}
            clock={clock}
            onEdit={() => {
              sessionRef.current += 1;
              setSession(sessionRef.current);
              setEditing(true);
            }}
            onManualAway={onManualAway}
            manualAway={manualAway}
            pausedUntil={pausedUntil}
            pauseKnown={pauseKnown}
            settingsRev={settingsRev}
            onPause={onPause}
            onMenuOpen={onMenuOpen}
            profileUrl={profileUrl}
          />
        ),
        settings: zone && <ZoneSettings zone={zone} />,
        badge: (id, channelId) => {
          if (renderBadge && id !== selfId) return renderBadge(id, channelId);
          const member = byId.get(id);
          return member && <Lamp member={member} />;
        },
        emoji: (id, row) => {
          const member = byId.get(id);
          if (!member) return row ? <RowEmoji row={row} now={now} clock={clock} /> : null;
          return member.emoji ? <InlineGlyph emoji={member.emoji} /> : null;
        },
        profile: (id) => {
          const member = byId.get(id);
          // The own zone and fixed data come with the member; the roster has no time zones.
          // The own profile is never read here: its zone comes from the own profile only.
          if (member && (id === selfId || member.timeZone !== undefined || !loadProfile))
            return <ProfileStatus member={member} clock={clock} />;
          if (!loadProfile) return null;
          // Wait for the roster first, so a co-member's row arriving late is not fetched again.
          if (!member && !rosterSynced) return <PendingProfileStatus />;
          // Leaving the roster (the last shared channel left; a guest may no longer see them)
          // drops what was read and any read in flight, and reads again through the API that
          // checks who may see them.
          return (
            <LoadedProfileStatus
              key={`${id}:${member ? "roster" : "outside"}`}
              userId={id}
              member={member}
              load={loadProfile}
              now={now}
              clock={clock}
            />
          );
        },
      }}
    >
      {children}
      <MfmAccountsProvider accounts={accounts}>
        <Dialog open={editing} onOpenChange={setEditing}>
          <DialogContent>
            <DialogTitle>{t("userStatus.edit")}</DialogTitle>
            {savingIn !== null && savingIn !== session ? (
              // Reopened while saving: start from the answer, not from the value before it.
              <p role="status" className="text-sm text-muted-foreground">
                {t("userStatus.saving")}
              </p>
            ) : selfLoad?.state === "loading" ? (
              <p role="status" className="text-sm text-muted-foreground">
                {t("common.loading")}
              </p>
            ) : selfLoad ? (
              <div className="flex flex-col gap-4">
                <p role="alert" className="text-sm text-destructive">
                  {t("userStatus.loadFailed")}
                </p>
                <div className="flex justify-end">
                  <Button type="button" onClick={selfLoad.retry}>
                    {t("userStatus.retry")}
                  </Button>
                </div>
              </div>
            ) : (
              <StatusEditor
                member={me}
                shared={now}
                clock={clock}
                saving={savingIn !== null}
                onCancel={() => setEditing(false)}
                onSave={async (next) => {
                  if (savingRef.current) return;
                  const opened = sessionRef.current;
                  savingRef.current = true;
                  setSavingIn(opened);
                  try {
                    await onSave(next);
                    // Close only the editor that saved, not one reopened in the meantime.
                    if (sessionRef.current === opened) setEditing(false);
                  } finally {
                    savingRef.current = false;
                    setSavingIn(null);
                  }
                }}
              />
            )}
          </DialogContent>
        </Dialog>
      </MfmAccountsProvider>
    </StatusContext.Provider>
  );
}
