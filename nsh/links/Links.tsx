import { effect, host, linkedSignal, signal, Text, View, Image, openUrl } from "nsh";
import { Avatar } from "nsh/base";
import { UiButton } from "../ui/controls";
import { isChannelNotesLink, type ChannelLinkInfo, type ChannelLinkTarget } from "../src/channelLinks";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { formatTimestamp, type LinkPreviewData } from "../src/types";
import { type PressEventLike, channelLinkCardKey, linkedChannelLabel, openExternalUrl, openInNewTabModified } from "../app/prelude";
import { parseMfm } from "../mfm/MfmContent";

export function previewUrls(
  content: string,
  me: string,
  version: number,
  accountsVersion: number,
  excludeUrl: string | null = null,
  limit = 3,
): string[] {
  const urls = new Set<string>();
  for (const line of parseMfm(content, me, version, accountsVersion)) {
    for (const span of line.spans) {
      if (!span.href || span.silent) continue;
      try {
        const parsed = new URL(span.href);
        if (
          !/^https?:$/.test(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.href.length > 4096
        ) {
          continue;
        }
        if (excludeUrl && parsed.href === excludeUrl) continue;
        urls.add(parsed.href);
      } catch {
        // Incomplete URLs remain plain text.
      }
    }
  }
  return [...urls].slice(0, limit);
}

export function LinkPreviewCard(props: { url: string; session: Session }) {
  const session = props.session;
  const data = signal<LinkPreviewData | null>(null);
  const imageFailed = signal(false);
  const iconFailed = signal(false);
  let requested = false;
  effect(() => {
    if (requested) return;
    requested = true;
    void Promise.resolve().then(async () => {
      const result = await session.loadLinkPreview(props.url);
      if (result) data.set(result);
    });
  });
  let host = "";
  try {
    host = new URL(props.url).hostname;
  } catch {
    host = "";
  }
  const displayUrl = () => props.url.replace(/^https?:\/\//i, "");
  const title = () => data()?.title || displayUrl();
  const description = () => data()?.description ?? "";
  const site = () => data()?.siteName || host;
  const image = () => (imageFailed() ? null : data()?.imageSrc ?? null);
  const icon = () => (iconFailed() ? null : data()?.iconSrc ?? null);
  return (
    <View
      testID="link-preview"
      onPress={() => {
        void openUrl(props.url).catch((error) => {
          session.notice.set(error instanceof Error ? error.message : String(error));
        });
      }}
      role="link"
      accessibilityLabel={props.url}
      class="flex-row overflow-hidden rounded-xl border border-border bg-card active:opacity-80"
      style={{ maxWidth: 420, minHeight: 96 }}
    >
      <If when={image() !== null}>
        <Image
          testID="link-preview-image"
          src={image()!}
          onError={() => imageFailed.set(true)}
          accessibilityLabel={title()}
          style={{ width: 96, height: 108 }}
        />
      </If>
      <View class="min-w-0 flex-1 gap-1 p-3">
        <Text class="text-sm font-semibold text-foreground line-clamp-2">{title()}</Text>
        <If when={description() !== ""}>
          <Text class="text-xs text-muted-foreground line-clamp-2">{description()}</Text>
        </If>
        <View class="flex-row items-center gap-1 pt-1">
          <If when={icon() !== null}>
            <Image
              src={icon()!}
              onError={() => iconFailed.set(true)}
              accessibilityLabel={site()}
              style={{ width: 16, height: 16 }}
            />
          </If>
          <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">
            {site()}
          </Text>
        </View>
      </View>
    </View>
  );
}

export type ChannelLinkChannelInfo = Extract<ChannelLinkInfo, { status: "channel" }>;
export type ChannelLinkMessageInfo = Extract<ChannelLinkInfo, { status: "message" }>;
export type ChannelLinkNoticeInfo = Exclude<
  ChannelLinkInfo,
  ChannelLinkChannelInfo | ChannelLinkMessageInfo
>;

export function ChannelLinkCard(props: {
  url: string;
  target: ChannelLinkTarget;
  session: Session;
}) {
  const info = () => props.session.channelLinkInfo(props.target);
  const channel = () => {
    const current = info();
    return current.status === "channel" ? current : null;
  };
  const message = () => {
    const current = info();
    return current.status === "message" ? current : null;
  };
  const notice = () => {
    const current = info();
    return current.status === "loading" ||
      current.status === "failed" ||
      current.status === "unavailable"
      ? current
      : null;
  };
  return (
    <If
      when={channel()}
      else={
        <If
          when={message()}
          else={
            <If when={notice()}>
              {(current) => (
                <ChannelLinkNotice
                  target={props.target}
                  info={current}
                />
              )}
            </If>
          }
        >
          {(current) => (
            <ChannelLinkMessageCard
              url={props.url}
              target={props.target}
              session={props.session}
              info={current}
            />
          )}
        </If>
      }
    >
      {(current) => (
        <ChannelLinkChannelCard
          url={props.url}
          target={props.target}
          session={props.session}
          info={current}
        />
      )}
    </If>
  );
}

export function ChannelLinkChannelCard(props: {
  url: string;
  target: ChannelLinkTarget;
  session: Session;
  info: () => ChannelLinkChannelInfo;
}) {
  const channel = () => props.info().channel;
  const label = () => linkedChannelLabel(channel());
  const description = () => channel().description?.trim() ?? "";
  const note = () =>
    props.info().encrypted
      ? t("channelLink.encryptedChannel")
      : channel().is_private && !channel().is_dm
        ? t("channelLink.privateChannel")
        : null;
  const accessibleLabel = () =>
    [label(), note(), description()].filter((part): part is string => Boolean(part)).join(" ");
  const open = (event?: PressEventLike) => {
    if (openInNewTabModified(event)) {
      openExternalUrl(props.url, props.session);
      return;
    }
    props.session.navigateToChannelLink(props.target);
  };
  return (
    <View
      testID={`channel-link-card-${channelLinkCardKey(props.target)}`}
      onPress={open}
      role="link"
      accessibilityLabel={accessibleLabel()}
      class="gap-0.5 rounded-xl border border-border bg-card p-3 active:opacity-80"
      style={{ maxWidth: 440 }}
    >
      <Text class="text-sm font-semibold text-foreground line-clamp-1">{label()}</Text>
      <If when={note() !== null}>
        <Text class="text-xs text-muted-foreground">{note() ?? ""}</Text>
      </If>
      <If when={description() !== ""}>
        <Text class="mt-1 text-xs text-muted-foreground line-clamp-2">
          {description()}
        </Text>
      </If>
    </View>
  );
}

export function ChannelLinkMessageCard(props: {
  url: string;
  target: ChannelLinkTarget;
  session: Session;
  info: () => ChannelLinkMessageInfo;
}) {
  const channelLabel = () => linkedChannelLabel(props.info().channel);
  const message = () => props.info().message;
  const place = () =>
    message().parentId
      ? t("channelLink.thread", { channel: channelLabel() })
      : channelLabel();
  const attachmentsLabel = () =>
    message().attachmentCount === 1
      ? t("channelLink.attachmentsOne", { count: 1 })
      : t("channelLink.attachmentsMany", { count: message().attachmentCount });
  const bodyLabel = () => {
    const current = message();
    if (current.kind === "encrypted") return t("channelLink.encrypted");
    if (current.kind === "app") return t("channelLink.appMessage");
    if (current.excerpt !== "") return current.excerpt;
    if (current.forwarded) return t("notifications.forwardedPreview");
    if (current.attachmentCount > 0) return attachmentsLabel();
    return "";
  };
  const accessibleLabel = () =>
    [
      t("channelLink.inlineMessage", {
        name: message().authorName,
        channel: place(),
      }),
      bodyLabel(),
    ]
      .filter((part) => part !== "")
      .join(" ");
  const open = (event?: PressEventLike) => {
    if (openInNewTabModified(event)) {
      openExternalUrl(props.url, props.session);
      return;
    }
    props.session.navigateToChannelLink(props.target);
  };
  return (
    <View
      testID={`channel-link-card-${channelLinkCardKey(props.target)}`}
      onPress={open}
      role="link"
      accessibilityLabel={accessibleLabel()}
      class="flex-row gap-3 rounded-xl border border-border bg-card p-3 active:opacity-80"
      style={{ maxWidth: 440 }}
    >
      <Avatar
        class="mt-0.5 size-8 rounded-full"
        name={message().authorName}
        src={message().avatarUrl}
        fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
      />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-2">
          <Text class="text-sm font-semibold text-foreground line-clamp-1">
            {message().authorName}
          </Text>
          <If when={message().isBot}>
            <Text class="rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-secondary-foreground">
              BOT
            </Text>
          </If>
          <Text
            class="text-xs text-muted-foreground"
            style={{ flexShrink: 0 }}
          >
            {formatTimestamp(message().createdAt)}
          </Text>
        </View>
        <Text class="text-xs text-muted-foreground line-clamp-1">{place()}</Text>
        <If when={message().kind === "encrypted"}>
          <Text class="mt-1 text-xs italic text-muted-foreground">
            {t("channelLink.encrypted")}
          </Text>
        </If>
        <If when={message().kind === "app"}>
          <Text class="mt-1 text-xs text-muted-foreground">
            {t("channelLink.appMessage")}
          </Text>
        </If>
        <If when={message().kind === "text" && message().excerpt !== ""}>
          <Text class="mt-1 text-sm text-foreground line-clamp-3">
            {message().excerpt}
          </Text>
        </If>
        <If
          when={
            message().kind === "text" &&
            message().excerpt === "" &&
            message().forwarded
          }
        >
          <Text class="mt-1 text-xs text-muted-foreground">
            {t("notifications.forwardedPreview")}
          </Text>
        </If>
        <If
          when={
            message().kind === "text" &&
            message().excerpt === "" &&
            !message().forwarded &&
            message().attachmentCount > 0
          }
        >
          <Text class="mt-1 text-xs text-muted-foreground">
            {attachmentsLabel()}
          </Text>
        </If>
      </View>
    </View>
  );
}

export function ChannelLinkNotice(props: {
  target: ChannelLinkTarget;
  info: () => ChannelLinkNoticeInfo;
}) {
  const loading = () => props.info().status === "loading";
  const text = () => {
    const current = props.info();
    if (current.status === "failed") return t("channelLink.loadFailed");
    if (current.status === "unavailable") {
      return current.subject === "channel"
        ? t("channelLink.channelUnavailable")
        : t("channelLink.messageUnavailable");
    }
    return t("channelLink.loading");
  };
  return (
    <View
      testID={`channel-link-card-${channelLinkCardKey(props.target)}`}
      role={loading() ? "status" : undefined}
      accessibilityState={{ busy: loading() }}
      accessibilityLabel={loading() ? t("channelLink.loading") : text()}
      class="gap-2 rounded-xl border border-border bg-card p-3"
      style={{ maxWidth: 440, minHeight: 72 }}
    >
      <If
        when={loading()}
        else={<Text class="text-sm text-muted-foreground">{text()}</Text>}
      >
        <View class="h-4 w-28 rounded bg-muted" />
        <View class="h-3 w-44 rounded bg-muted" />
      </If>
    </View>
  );
}

export type PreviewLinkEntry =
  | { kind: "internal"; url: string; target: ChannelLinkTarget }
  | { kind: "external"; url: string };

export function partitionPreviewLinks(urls: string[], session: Session): PreviewLinkEntry[] {
  let ownOrigin = "";
  try {
    ownOrigin = new URL(session.auth()?.apiBaseUrl ?? "").origin;
  } catch {
    // Keep no own origin.
  }
  const entries: PreviewLinkEntry[] = [];
  for (const url of urls) {
    if (isChannelNotesLink(url)) continue;
    const target = session.parseChannelLinkHref(url);
    if (target) {
      entries.push({ kind: "internal", url, target });
      continue;
    }
    try {
      if (ownOrigin && new URL(url).origin === ownOrigin) continue;
    } catch {
      continue;
    }
    entries.push({ kind: "external", url });
  }
  return entries;
}

export function LinkPreviews(props: {
  content: () => string;
  session: Session;
  excludeUrl?: () => string | null;
  limit?: number;
  manualExternal?: boolean;
}) {
  const session = props.session;
  const loadedContent = linkedSignal<string | null>(() => {
    props.content();
    return null;
  });
  const entries = () =>
    partitionPreviewLinks(
      previewUrls(
        props.content(),
        session.me()?.user_name ?? "",
        session.emojiCatalogVersion(),
        session.emojiAccountsVersion(),
        props.excludeUrl?.() ?? null,
        props.limit ?? 3,
      ),
      session,
    );
  const internal = () =>
    entries().filter(
      (entry): entry is Extract<PreviewLinkEntry, { kind: "internal" }> =>
        entry.kind === "internal",
    );
  const external = () =>
    entries().filter(
      (entry): entry is Extract<PreviewLinkEntry, { kind: "external" }> =>
        entry.kind === "external",
    );
  const externalVisible = () =>
    !props.manualExternal || loadedContent() === props.content();
  return (
    <If when={internal().length > 0 || external().length > 0}>
      <View class="gap-1 pt-1">
        <Each of={internal()} key={(entry) => `channel:${entry.url}`}>
          {(entry) => (
            <ChannelLinkCard
              url={entry().url}
              target={entry().target}
              session={session}
            />
          )}
        </Each>
        <If when={external().length > 0 && !externalVisible()}>
          <UiButton
            variant="ghost"
            size="sm"
            class="self-start"
            testID="load-link-previews"
            onPress={() => loadedContent.set(props.content())}
          >
            <Text class="text-xs font-medium text-primary">
              {t("e2ee.loadPreviews")}
            </Text>
          </UiButton>
        </If>
        <If when={externalVisible()}>
          <Each of={external()} key={(entry) => `external:${entry.url}`}>
            {(entry) => <LinkPreviewCard url={entry().url} session={session} />}
          </Each>
        </If>
      </View>
    </If>
  );
}
