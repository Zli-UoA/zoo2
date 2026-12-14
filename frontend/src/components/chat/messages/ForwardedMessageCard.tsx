import { useForwardedMessagesContext } from "../../../hooks/useForwardedMessages";
import { useEncryptedDisplay } from "../../../hooks/useEncryptedDisplay";
import type { ResolvedForwardMessage } from "../../../lib/api/types";
import { useOptionalCollections } from "../../../lib/electric/collections-context";
import { LinkNotice, MessageEmbed } from "./ChannelLinkEmbed";
import { toLinkedMessage } from "./channelLinkInfo";
import { useChannelDirectory } from "./MfmChannels";
import { messageLinkTarget } from "./messageLink";

/** 解決済みの転送元と送信前のプレビューには、メッセージを取り直さず同じカードを使う。 */
export function ForwardPreview({
  source,
  interactive = false,
}: {
  source: ResolvedForwardMessage & { app_blocks?: string | null };
  interactive?: boolean;
}) {
  const directory = useChannelDirectory();
  const listed = directory?.byId.get(source.channel_id);
  const collections = useOptionalCollections();
  const { treatAsEncrypted, checkingEncryption, encryptionCheckFailed, retryEncryptionCheck } =
    useEncryptedDisplay({
      channelId: source.channel_id,
      channelName: listed?.name ?? source.channel_name,
      encrypted: listed?.encrypted,
      hasCiphertext: collections?.hasLoadedCiphertext(source.channel_id) ?? false,
      holdWhileOpening: true,
    });
  if (interactive && directory?.ready && !listed) return <LinkNotice status="unavailable" />;
  if (encryptionCheckFailed) return <LinkNotice status="failed" onRetry={retryEncryptionCheck} />;
  if (checkingEncryption) return <LinkNotice status="loading" />;
  const message = toLinkedMessage(
    {
      ...source,
      display_name: source.author?.display_name,
      user_name: source.author?.user_name,
      avatar_url: source.author?.avatar_url,
      is_bot: source.author?.is_bot,
    },
    { encrypted: treatAsEncrypted },
    source.attachments.length,
    source.has_forwards,
  );
  return (
    <MessageEmbed
      target={
        interactive ? messageLinkTarget(source.channel_id, source.id, source.parent_id) : undefined
      }
      channel={listed ?? { name: source.channel_name, isDm: source.is_dm }}
      message={message}
    />
  );
}

/** Slack から取り込んだ転送と旧クライアントの転送。ID の一括解決は会話で共有する。 */
export function ForwardedMessageCard({ messageId }: { messageId: string }) {
  const { entries, retry } = useForwardedMessagesContext();
  const entry = entries.get(messageId);
  if (!entry || entry.status === "loading") return <LinkNotice status="loading" />;
  if (entry.status === "error")
    return <LinkNotice status="failed" onRetry={() => retry(messageId)} />;
  if (entry.status !== "ok") return <LinkNotice status="unavailable" />;
  return <ForwardPreview source={entry} interactive />;
}
