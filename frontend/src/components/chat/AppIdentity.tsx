import { useStatusView } from "../profile/status-context";
import { BotIcon, UserRoundIcon } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "../ui/avatar";
import { initials } from "./format";
import type { FeedMessage } from "./messages/messageFormat";
import { authorLabel } from "./messages/messageFormat";

export function openApp(id: string) {
  window.dispatchEvent(new CustomEvent("zoo:open-app", { detail: id }));
}
/**
 * 画像として読み込んでよい avatar_url。外部は https のみ。Zoo が同梱するアセット（zoobot のアイコンなど）は
 * 同じオリジンの /icons/ 配下のパスで持つので、それだけを許す（他のパスや `//host` は読み込まない）。
 */
export function isAvatarSource(src: string | null | undefined): src is string {
  return !!src && (src.startsWith("https://") || /^\/icons\/[\w.-]+$/.test(src));
}

export function AppAvatar({
  userId,
  channelId,
  label,
  isBot,
  src,
  size,
  className,
  title,
  "aria-hidden": ariaHidden,
}: {
  userId?: string;
  /** A channel shared with the user, for guests reading presence. */
  channelId?: string;
  label?: string;
  isBot?: boolean;
  src?: string | null;
  size?: "sm" | "default";
  className?: string;
  title?: string;
  "aria-hidden"?: boolean;
}) {
  const status = useStatusView();
  const FallbackIcon = isBot ? BotIcon : UserRoundIcon;
  const badge = !isBot && userId ? status?.badge(userId, channelId) : null;
  return (
    // A decorative avatar is hidden whole. With a presence lamp inside, hide only the
    // picture so the lamp still reads its state aloud.
    <Avatar
      size={size}
      className={className}
      title={title}
      aria-hidden={ariaHidden && !badge ? true : undefined}
    >
      {isAvatarSource(src) ? <AvatarImage src={src} alt="" referrerPolicy="no-referrer" /> : null}
      <AvatarFallback aria-hidden={ariaHidden}>
        {isBot || label === undefined ? (
          <FallbackIcon className="size-4" aria-hidden="true" />
        ) : (
          initials(label)
        )}
      </AvatarFallback>
      {badge}
    </Avatar>
  );
}
export function AuthorIdentity({ message }: { message: FeedMessage }) {
  const label = authorLabel(message);
  const status = useStatusView();
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {message.is_bot && message.app_id ? (
        <button
          type="button"
          className="truncate text-sm font-semibold hover:underline"
          onClick={() => openApp(message.app_id!)}
        >
          {label}
        </button>
      ) : (
        <span className="truncate text-sm font-semibold">{label}</span>
      )}
      {!message.is_bot && status?.emoji(message.user_id)}
      {message.is_bot ? (
        <span className="rounded bg-muted px-1 py-0.5 text-3xs font-semibold text-muted-foreground">
          APP
        </span>
      ) : null}
    </span>
  );
}
