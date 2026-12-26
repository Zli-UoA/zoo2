import { Clock3, Globe2, Moon, Smile, Sun, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useKitchenCatalog } from "../../hooks/useKitchenCatalog";
import { kitchenParts } from "../../lib/emoji/kitchen";
import { ReactionEmoji } from "../chat/messages/ReactionEmoji";
import { ReactionPicker } from "../chat/messages/ReactionPicker";
import { Avatar, AvatarBadge, AvatarFallback } from "../ui/avatar";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

export type StatusMember = {
  id: string;
  name: string;
  handle: string;
  presence: "active" | "away";
  emoji: string;
  text: string;
  expiresAt: number | null;
  timeZone: string;
};

function Glyph({ emoji }: { emoji: string }) {
  const { catalog } = useKitchenCatalog(!!kitchenParts(emoji));
  return (
    <span className="inline-flex max-w-full items-center overflow-hidden">
      <ReactionEmoji emoji={emoji} catalog={catalog} />
    </span>
  );
}

function Identity({ member, large = false }: { member: StatusMember; large?: boolean }) {
  const { t } = useTranslation();
  const active = member.presence === "active";
  return (
    <>
      <Avatar size={large ? "lg" : "default"}>
        <AvatarFallback>{member.name.slice(0, 1)}</AvatarFallback>
        <AvatarBadge presence={member.presence} />
      </Avatar>
      <span className="flex min-w-0 flex-col items-start">
        <span className="max-w-full truncate font-semibold">{member.name}</span>
        <span className="max-w-full truncate text-xs text-muted-foreground">
          {active ? t("userStatus.active") : t("userStatus.away")} · @{member.handle}
        </span>
      </span>
    </>
  );
}

function localTime(timestamp: number, locale: string, timeZone: string) {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  }).format(timestamp);
}

function StatusEditor({
  member,
  now,
  onSave,
  onCancel,
}: {
  member: StatusMember;
  now: number;
  onSave: (next: StatusMember) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [picker, setPicker] = useState(false);
  const [emoji, setEmoji] = useState(member.emoji);
  const [text, setText] = useState(member.text);
  const [zone, setZone] = useState(member.timeZone);
  const [expiry, setExpiry] = useState(member.expiresAt ? "keep" : "never");
  const [custom, setCustom] = useState("");
  const tooLong = Array.from(text).length > 100;
  const end = new Date(now);
  end.setHours(24, 0, 0, 0);
  const expiresAt =
    expiry === "keep"
      ? member.expiresAt
      : expiry === "never"
        ? null
        : expiry === "today"
          ? end.getTime()
          : expiry === "custom"
            ? Date.parse(custom)
            : now + Number(expiry) * 60000;
  const hasStatus = !!(emoji || text.trim());
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          ...member,
          emoji,
          text: text.trim(),
          expiresAt: hasStatus ? expiresAt : null,
          timeZone: zone,
        });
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
            onClick={() => setPicker(true)}
          >
            {emoji ? <Glyph emoji={emoji} /> : <Smile />}
          </Button>
          <ReactionPicker open={picker} onOpenChange={setPicker} onSelect={setEmoji} />
          <Input
            className="min-w-0 flex-1"
            aria-label={t("userStatus.status")}
            aria-invalid={tooLong}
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
          disabled={!hasStatus}
          value={expiry}
          onChange={(e) => setExpiry(e.target.value)}
        >
          {member.expiresAt && <option value="keep">{t("userStatus.keep")}</option>}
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
          required
          onChange={(e) => setCustom(e.target.value)}
        />
      )}
      <label className="grid gap-2">
        {t("userStatus.zone")}
        <Select className="w-full" value={zone} onChange={(e) => setZone(e.target.value)}>
          <option value="">{t("userStatus.unset")}</option>
          {Array.from(new Set([member.timeZone, "UTC", ...Intl.supportedValuesOf("timeZone")]))
            .filter(Boolean)
            .map((value) => (
              <option key={value}>{value}</option>
            ))}
        </Select>
        <span className="text-xs text-muted-foreground">{t("userStatus.public")}</span>
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          disabled={tooLong || (hasStatus && expiresAt !== null && !(expiresAt > now))}
        >
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}

export function UserStatus({
  members,
  selfId,
  manualAway,
  now,
  onSave,
  onManualAway,
  initialId = selfId,
  initiallyEditing = false,
}: {
  members: StatusMember[];
  selfId: string;
  manualAway: boolean;
  now: number;
  onSave: (member: StatusMember) => void;
  onManualAway: (away: boolean) => void;
  initialId?: string;
  initiallyEditing?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [selected, setSelected] = useState(initialId);
  const [editing, setEditing] = useState(initiallyEditing);
  const visible = members.map((member) =>
    member.expiresAt !== null && member.expiresAt <= now
      ? { ...member, text: "", emoji: "", expiresAt: null }
      : member,
  );
  const member = visible.find((m) => m.id === selected);
  if (!member) return null;
  const self = member.id === selfId;
  const active = member.presence === "active";
  return (
    <div className="@container mx-auto w-full max-w-3xl text-sm">
      <div className="grid overflow-hidden rounded-xl border bg-background shadow-sm @2xl:grid-cols-[16rem_minmax(0,1fr)]">
        <section className="border-b p-3 @2xl:border-r @2xl:border-b-0">
          <h2 className="px-2 py-3 font-semibold">
            {t("members.title")}{" "}
            <span className="ml-1 text-muted-foreground">{members.length}</span>
          </h2>
          {visible.map((m) => (
            <Button
              key={m.id}
              variant={selected === m.id ? "secondary" : "ghost"}
              aria-pressed={selected === m.id}
              size="lg-touch"
              className="w-full justify-start"
              onClick={() => {
                setSelected(m.id);
                setEditing(false);
              }}
            >
              <Identity member={m} />
              {m.emoji && (
                <span className="ml-auto flex max-w-14">
                  <Glyph emoji={m.emoji} />
                </span>
              )}
            </Button>
          ))}
        </section>
        <section className="flex min-w-0 flex-col gap-5 p-5 @2xl:p-6">
          <div className="flex items-center gap-3">
            <Identity member={member} large />
            {self && (
              <Button
                variant="outline"
                size="sm-wrap"
                className="ml-auto max-w-1/2"
                onClick={() => onManualAway(active)}
              >
                {active ? <Moon /> : <Sun />}
                {active ? t("userStatus.setAway") : t("userStatus.setActive")}
              </Button>
            )}
          </div>
          {self && manualAway && (
            <p className="rounded-md bg-muted p-3 text-muted-foreground">
              {t("userStatus.manual")}
            </p>
          )}
          {self && editing ? (
            <StatusEditor
              member={member}
              now={now}
              onCancel={() => setEditing(false)}
              onSave={(next) => {
                onSave(next);
                setEditing(false);
              }}
            />
          ) : (
            <>
              <div className="space-y-2 rounded-lg bg-muted p-4">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t("userStatus.status")}
                </h3>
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
                      time: localTime(member.expiresAt, i18n.language, member.timeZone || "UTC"),
                    })}
                  </p>
                )}
              </div>
              {member.timeZone && (
                <div className="flex items-center gap-3">
                  <Globe2 className="size-5 text-muted-foreground" />
                  <div className="min-w-0 wrap-anywhere">
                    <h3 className="text-xs text-muted-foreground">
                      {t("userStatus.local")} · {member.timeZone}
                    </h3>
                    <p className="mt-1 font-medium tabular-nums">
                      {localTime(now, i18n.language, member.timeZone)}
                    </p>
                  </div>
                </div>
              )}
              {self && (
                <div className="mt-auto flex flex-wrap gap-2 border-t pt-4">
                  <Button size="sm-wrap" onClick={() => setEditing(true)}>
                    {t("userStatus.edit")}
                  </Button>
                  {(member.emoji || member.text) && (
                    <Button
                      variant="ghost"
                      onClick={() => onSave({ ...member, emoji: "", text: "", expiresAt: null })}
                    >
                      {t("userStatus.clear")}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
