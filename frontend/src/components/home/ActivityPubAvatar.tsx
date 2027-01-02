import { useStatusView } from "../profile/status-context";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import { joinUrl, resolvePublicConfig } from "../../lib/config";
import { Avatar, AvatarFallback, AvatarImage } from "../ui/avatar";
import { initials } from "../chat/format";

export interface RemoteAvatar {
  image_id: string;
}
export function ActivityPubAvatar({
  avatar,
  name,
  avatarUrl,
  localUserId,
}: {
  avatar?: RemoteAvatar | null;
  name: string;
  avatarUrl?: string | null;
  localUserId?: string;
}) {
  const status = useStatusView();
  const config = useOptionalCollections()?.config ?? resolvePublicConfig();
  const src = avatarUrl?.startsWith("https://")
    ? avatarUrl
    : avatar && /^[a-f0-9]{64}$/.test(avatar.image_id)
      ? joinUrl(config.apiBaseUrl, `/api/activitypub/emoji-images/${avatar.image_id}`)
      : undefined;
  return (
    <Avatar role="img" aria-label={name}>
      {src ? <AvatarImage src={src} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}
      <AvatarFallback aria-hidden="true">{initials(name)}</AvatarFallback>
      {localUserId && status?.badge(localUserId)}
    </Avatar>
  );
}
