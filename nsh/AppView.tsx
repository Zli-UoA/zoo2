import {
  Animated,
  AudioPlayer,
  computed,
  createAnimatedValue,
  createMotion,
  effect,
  host,
  lifecycle,
  linkedSignal,
  network,
  resource,
  signal,
  Text,
  untracked,
  View,
  Scroll,
  List,
  Image,
  Picker,
  Video,
  WebView,
  locale,
  openUrl,
  reduceMotion,
  Clipboard,
  Storage,
  wakeCount,
  windowSize,
  type InputRef,
  type ListRef,
  type WebViewRef,
  type MotionSpec,
  type NotificationPermission,
  type Signal,
} from "nsh";
import {
  Avatar,
  Button,
  Radio,
  RadioGroup,
  Sheet,
  Slider,
  TextView,
  Tooltip,
  type TextViewDocument,
} from "nsh/base";
import { Zoo } from "zoo-native";
import { BackHandler } from "nsh/mobile";
import {
  MFM_RAINBOW_COLORS,
  mfmEffectPresentation,
  mfmUnixTime,
  type MfmEffectData,
  type MfmEffectPresentation,
  type MfmUnixTimePresentation,
} from "./src/mfmEffects";
import type { E2eeKeySlot, RevocationScope } from "./src/e2ee";
import type { WebPushSubscription } from "./src/webPush";
import { CallBar } from "./calls/CallBar";
import { IncomingCallPrompt } from "./calls/IncomingCallPrompt";
import { ChannelSidebar } from "./chat/ChannelSidebar";
import {
  CheckboxField,
  paneHeaderClass,
  SegmentedTabs,
  SheetHeader,
  sheetPopupClass,
  sheetScrollMaxHeight,
  SwitchRow,
  TextField,
  UiButton,
  UiSwitch,
} from "./ui/controls";
import { ConfirmDialogHost, showConfirm } from "./ui/confirm";
import {
  canInsertTextAtCursor,
  hasBrowserRedirectAuth,
  hasNativeWebViewSurface,
  isTerminal,
  isWeb,
} from "./src/capabilities";
import {
  EmojiPickerSheet,
  ReactionPickerSheet,
} from "./emojis/EmojiPickerSheet";
import { SipPanel, SipSettingsScreen } from "./sip/SipPanel";
import { blurhashDataUrl } from "./src/blurhash";
import {
  channelLabelText,
  isChannelNotesLink,
  linkedMessageId,
  type ChannelLinkInfo,
  type ChannelLinkTarget,
} from "./src/channelLinks";
import { availableLocales, setLocale, t } from "nsh/i18n";
import {
  createSession,
  draftKey,
  type E2eeDevice,
  type EncryptedAttachmentLoadCode,
  type SasEntry,
  type Session,
} from "./src/session";
import { SAS_EMOJI } from "./src/sasEmoji";
import {
  filterKitchenEmojis,
  kitchenEmojis,
  kitchenFromShortcode,
  kitchenGlyph,
  kitchenImageUrl,
  kitchenLabel,
  kitchenParts,
  kitchenShortcode,
  kitchenValue,
  reactionKey,
  type KitchenEmoji,
} from "./src/kitchen";
import {
  kitchenCatalog,
  kitchenCatalogError,
  loadKitchenCatalog,
  retryKitchenCatalog,
} from "./src/kitchenCatalog";
import {
  countNewHomePosts,
  homeEntryId,
  mergeHomeTimelineWindow,
} from "./src/homeTimeline";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_PDF_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  bytesToBase64,
  isImagePreviewType,
  isTextPreviewType,
  mediaPreviewKind,
  receivedAttachmentView,
} from "./src/attachments";
import {
  APP_AUDIT_PAGE,
  APP_SCOPES,
  appAccess,
  appCredentialState,
  appDraftIsDirty,
  appSaveBody,
  approvalWarnings,
  canManageWebhookChannel,
  collaboratorCandidates,
  draftFromDetail,
  endpointCheck,
  eventsNeedingScope,
  groupApps,
  revisionChanges,
  settingScopes,
  toggleEvent as toggleAppEvent,
  updateDraftList,
  webhookApps,
  withSettingScopes,
  type AppAction,
  type AppAuditEntry,
  type AppCollaborator,
  type AppCredential,
  type AppDelivery,
  type AppDetail,
  type AppDraft,
  type AppGroupKey,
  type AppListFieldKey,
  type AppSummary,
  type AppVersion,
  type AppWebhook,
  type ApprovalWarning,
  type EventCatalog,
  type EventCatalogEntry,
} from "./src/apps";
import { RTC_PAGE_HTML } from "./src/rtcMedia";
import {
  QR_CAMERA_HTML,
  decodeQrCameraFrame,
  parseQrScannerEvent,
  type QrCameraErrorCode,
} from "./src/qrScanner";
import {
  DRAFT_TRANSLATION_OPTIONS,
  isTranslationTextTooLong,
  type DraftTranslationOption,
  type TranslationForm,
  type TranslationTarget,
} from "./src/translation";
import { MESH_CALL_PAGE_HTML } from "./src/meshMedia";
import {
  SLACK_IMPORT_RUNNING,
  applyBulkAction,
  applyBulkArchive,
  defaultMappings,
  isSlackExport,
  mappingFor,
  retryableFiles,
  slackImportsSnapshot,
  splitSlackImports,
  targetChoices,
  validateThemeTopics,
  type SlackChannelMapping,
  type SlackChannelSummary,
  type SlackImport,
  type ThemeTopic,
} from "./src/admin";
import {
  displayNameOf,
  formatBytes,
  formatTimestamp,
  isDmName,
  notificationTimestamp,
  parseTimestamp,
  type ApubAccount,
  type ApubFollow,
  type ApubNotification,
  type ApubProfile,
  type ApubSearchUser,
  type AttachmentDisplay,
  type Channel,
  type ChannelNote,
  type ChannelNoteSummary,
  type DecryptedMessage,
  type DisplayEmoji,
  type EncryptedAttachmentInfo,
  type HomeImageInput,
  type HomeMedia,
  type HomePost,
  type LinkPreviewData,
  type Message,
  type WorkspaceEmoji,
  type NotificationItem,
  type NotificationKeyword,
  type NotificationLevel,
  type Row,
  type SearchItem,
  type SearchKind,
  type User,
  type ZeeeCatalogue,
} from "./src/types";
import {
  MAX_ACTIVE_NOTES_PER_CHANNEL,
  NOTES_PAGE_LIMIT,
  noteAfterCursor,
  validateNoteInput,
  type NoteValidationError,
} from "./src/notes";

type Pane = "channels" | "notifications" | "search" | "home";

type PressEventLike = {
  modifiers: { control: boolean; platform: boolean; shift: boolean; alt: boolean };
};

function openInNewTabModified(event?: PressEventLike): boolean {
  const modifiers = event?.modifiers;
  return Boolean(
    modifiers && (modifiers.control || modifiers.platform || modifiers.shift || modifiers.alt),
  );
}

function openExternalUrl(href: string, session: Session) {
  void openUrl(href).catch((error) => {
    session.notice.set(error instanceof Error ? error.message : String(error));
  });
}

function linkedChannelLabel(channel: Pick<Channel, "channel_name" | "is_dm">): string {
  return channelLabelText(channel, t("chat.dm"));
}

function channelLinkCardKey(target: ChannelLinkTarget): string {
  return `${target.channelId}-${linkedMessageId(target) ?? "channel"}`;
}

type HomeTimeline = "home" | "local" | "social";
type HomeVisibility = "public" | "unlisted" | "followers";

const SEARCH_KINDS: SearchKind[] = ["all", "messages", "files", "notes"];
const HOME_TIMELINES: HomeTimeline[] = ["home", "local", "social"];
const HOME_VISIBILITIES: HomeVisibility[] = ["public", "unlisted", "followers"];

const QUICK_REACTIONS = ["👍", "❤️", "🎉", "😄", "👀", "✅"];
const NOTIFICATION_LEVELS: NotificationLevel[] = ["all", "mentions", "mute"];

function notificationLevelShort(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelShortAll");
  if (level === "mute") return t("notifications.levelShortMute");
  return t("notifications.levelShortMentions");
}

function notificationLevelLabel(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelAll");
  if (level === "mute") return t("notifications.levelMute");
  return t("notifications.levelMentions");
}

function notificationLevelHelp(level: NotificationLevel): string {
  if (level === "all") return t("notifications.levelAllHelp");
  if (level === "mute") return t("notifications.levelMuteHelp");
  return t("notifications.levelMentionsHelp");
}

const LOCALE_KEY = "zoo.nsh.locale";

function messageIsEncrypted(message: Message): boolean {
  return message.ciphertext !== null || message.epoch !== null;
}

type EncryptionMark = "divider" | "unencrypted";

/** 暗号化に切り替える前の平文のメッセージ（暗号文も epoch もなく、送信中の暗号化メッセージでもない）。 */
function isLegacyPlaintextMessage(message: Message): boolean {
  return (
    message.optimistic_text === undefined &&
    message.ciphertext === null &&
    message.epoch === null
  );
}

/**
 * 表示する一覧（古い順）で、暗号化の境目と、暗号化したメッセージより後ろにある平文の行を決める。
 * 最初の暗号化したメッセージの前に区切りを置き（上に平文があるときだけ）、それより後ろの平文の行だけに印を付ける。
 */
function encryptedBoundaryMarks(
  messages: Message[],
  encryptedChannel: boolean,
): Record<string, EncryptionMark> {
  if (!encryptedChannel || messages.length === 0) return {};
  const first = messages.findIndex((message) => !isLegacyPlaintextMessage(message));
  if (first < 0) return {};
  const marks: Record<string, EncryptionMark> = {};
  if (first > 0) marks[messages[first].id] = "divider";
  for (let index = first + 1; index < messages.length; index += 1) {
    if (isLegacyPlaintextMessage(messages[index])) {
      marks[messages[index].id] = "unencrypted";
    }
  }
  return marks;
}

function messageEditableText(session: Session, message: Message): string {
  if (message.optimistic_text !== undefined) return message.optimistic_text;
  if (messageIsEncrypted(message)) {
    const decrypted = session.decryptedMessage(message.id);
    if (decrypted?.status === "decrypted") return decrypted.body ?? "";
  }
  return message.content;
}

function undecryptableLabel(reason: DecryptedMessage["reason"]): string {
  switch (reason) {
    case "key_missing":
      return t("e2ee.undecryptable.keyMissing");
    case "locked":
      return t("e2ee.undecryptable.locked");
    case "stale_epoch":
      return t("e2ee.undecryptable.staleEpoch");
    case "invalid":
      return t("e2ee.undecryptable.invalid");
    case "unencrypted":
      return t("e2ee.undecryptable.unencrypted");
    case "failed":
    default:
      return t("e2ee.undecryptable.failed");
  }
}

function languageName(tag: string): string {
  if (tag === "ja" || tag.startsWith("ja-")) return "日本語";
  if (tag === "en" || tag.startsWith("en-")) return "English";
  return tag;
}

interface MfmSpanData {
  content: string;
  tone: string;
  bold: boolean;
  italic: boolean;
  underlined: boolean;
  crossedOut: boolean;
  dim: boolean;
  reversed: boolean;
  center: boolean;
  href: string | null;
  bare: boolean;
  silent: boolean;
  avatarUrl: string | null;
  avatarFallback: string | null;
  accountName: string | null;
  mathBlock: boolean;
  rubyReading: string | null;
  rubyStart: boolean;
  unixTime: number | null;
  effects: MfmEffectData[];
}

interface MfmLineData {
  spans: MfmSpanData[];
  headingLevel: number | null;
  codeBlockId: number | null;
  codeLanguage: string | null;
}

const EMPTY_MFM_SPAN: MfmSpanData = {
  content: "",
  tone: "default",
  bold: false,
  italic: false,
  underlined: false,
  crossedOut: false,
  dim: false,
  reversed: false,
  center: false,
  href: null,
  bare: false,
  silent: false,
  avatarUrl: null,
  avatarFallback: null,
  accountName: null,
  mathBlock: false,
  rubyReading: null,
  rubyStart: false,
  unixTime: null,
  effects: [],
};

const mfmCache = new Map<string, MfmLineData[]>();

function parseMfm(
  content: string,
  me: string,
  catalogVersion: number,
  accountsVersion: number,
): MfmLineData[] {
  const key = `${catalogVersion}\u0000${accountsVersion}\u0000${me}\u0000${content}`;
  const cached = mfmCache.get(key);
  if (cached) return cached;
  let parsed: MfmLineData[];
  try {
    const raw = Zoo.parseMfm(content, me);
    const value: unknown = JSON.parse(raw);
    parsed = Array.isArray(value) ? (value as MfmLineData[]) : [];
  } catch {
    parsed = [
      {
        spans: [{ ...EMPTY_MFM_SPAN, content }],
        headingLevel: null,
        codeBlockId: null,
        codeLanguage: null,
      },
    ];
  }
  if (mfmCache.size > 400) mfmCache.clear();
  mfmCache.set(key, parsed);
  return parsed;
}

interface EmojiSource {
  src: string;
  width: number;
  height: number;
}

function emojiSource(
  name: string,
  messageEmojis: Record<string, DisplayEmoji> | undefined,
  session: Session,
): EmojiSource | null {
  const embedded = messageEmojis?.[name] ?? messageEmojis?.[`:${name}:`];
  if (embedded?.url) {
    return {
      src: session.resolveUrl(embedded.url),
      width: embedded.width ?? 0,
      height: embedded.height ?? 0,
    };
  }
  const workspace = session.workspaceEmoji(name) ?? session.workspaceEmoji(`:${name}:`);
  if (workspace?.url) {
    return {
      src: session.resolveUrl(workspace.url),
      width: workspace.width ?? 0,
      height: workspace.height ?? 0,
    };
  }
  return null;
}

function emojiImageSize(source: EmojiSource, height: number): { width: number; height: number } {
  const ratio =
    source.width > 0 && source.height > 0
      ? Math.min(8, Math.max(0.25, source.width / source.height))
      : 1;
  return { width: Math.round(height * ratio), height };
}

interface EmojiTextSegment {
  kind: "text" | "emoji";
  name: string;
  text: string;
}

function splitEmojiText(content: string): EmojiTextSegment[] {
  const segments: EmojiTextSegment[] = [];
  const pattern = /(:[A-Za-z0-9_+-]+(?:@[A-Za-z0-9.-]+)?:)/g;
  let last = 0;
  for (const match of content.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) {
      segments.push({ kind: "text", name: "", text: content.slice(last, index) });
    }
    const token = match[0];
    segments.push({ kind: "emoji", name: token.slice(1, -1), text: token });
    last = index + token.length;
  }
  if (last < content.length) {
    segments.push({ kind: "text", name: "", text: content.slice(last) });
  }
  if (segments.length === 0) segments.push({ kind: "text", name: "", text: content });
  return segments;
}

function KitchenEmojiView(props: {
  value: () => string;
  size?: number;
  reaction?: boolean;
  testID?: string;
}) {
  effect(() => {
    const value = props.value();
    if (kitchenParts(value) && !kitchenCatalog()) {
      void Promise.resolve().then(() => loadKitchenCatalog());
    }
  });
  const failedUrl = linkedSignal<string | null>(() => {
    props.value();
    kitchenCatalog();
    return null;
  });
  const url = () => {
    const catalog = kitchenCatalog();
    const value = props.value();
    if (!catalog) return null;
    return kitchenImageUrl(catalog, value);
  };
  const failed = () => {
    const current = url();
    return current !== null && failedUrl() === current;
  };
  const image = () => (!isTerminal && url() !== null && !failed() ? url() : null);
  const size = () => props.size ?? 20;
  const fallback = () =>
    props.reaction ? kitchenGlyph(props.value()) : kitchenLabel(props.value());
  return (
    <Text testID={props.testID} class="align-middle">
      <If when={image() !== null}>
        <Image
          testID={props.testID ? `${props.testID}-image` : undefined}
          src={image()!}
          onError={() => failedUrl.set(url())}
          accessibilityLabel={kitchenLabel(props.value())}
          style={{ width: size(), height: size(), verticalAlign: "middle" }}
        />
      </If>
      <If when={image() === null}>
        <Text
          testID={props.testID ? `${props.testID}-fallback` : undefined}
          style={{ fontSize: size() }}
        >
          {fallback()}
        </Text>
      </If>
    </Text>
  );
}

function InlineEmoji(props: {
  name: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const kitchen = () => kitchenFromShortcode(props.name);
  const source = () => emojiSource(props.name, props.emojis?.(), props.session);
  const failed = signal(false);
  const image = () => (isTerminal || failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 20) : { width: 0, height: 0 });
  return (
    <Text>
      <If when={kitchen() !== null}>
        <KitchenEmojiView
          value={() => kitchen() ?? ""}
          size={20}
          testID={`kitchen-inline-${props.name}`}
        />
      </If>
      <If when={kitchen() === null}>
        <If when={image() !== null}>
          <Image
            testID={`emoji-image-${props.name}`}
            src={image()!.src}
            onError={() => failed.set(true)}
            accessibilityLabel={`:${props.name}:`}
            copyText={`:${props.name}:`}
            style={{ width: size().width, height: size().height, verticalAlign: "middle" }}
          />
        </If>
        <If when={image() === null}>
          <Text>{`:${props.name}:`}</Text>
        </If>
      </If>
    </Text>
  );
}

function MfmMathView(props: { formula: () => string; block?: boolean }) {
  const document = (): TextViewDocument =>
    props.block
      ? { blocks: [{ type: "math", tex: props.formula() }] }
      : {
          blocks: [
            {
              type: "paragraph",
              content: [{ type: "math", tex: props.formula() }],
            },
          ],
        };
  return (
    <TextView
      testID={props.block ? "mfm-math-block" : "mfm-math-inline"}
      document={document()}
    />
  );
}

function MfmCodeBlockView(props: { code: () => string; language: () => string }) {
  const document = (): TextViewDocument => {
    const language = props.language();
    return {
      blocks: [
        {
          type: "codeBlock",
          code: props.code(),
          ...(language ? { language } : {}),
        },
      ],
    };
  };
  return (
    <View testID="mfm-code-block" class="my-0.5">
      <TextView document={document()} />
    </View>
  );
}

function MfmAccountGlyph(props: { span: () => MfmSpanData; session: Session }) {
  const name = () => props.span().accountName ?? "";
  const mention = () => props.span().content === "◉";
  const rawAvatar = () => props.span().avatarUrl;
  const url = () => {
    const raw = rawAvatar();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw) && !/^\/(?!\/)/.test(raw)) return null;
    return props.session.resolveUrl(raw);
  };
  const fallback = () => props.span().avatarFallback ?? "?";
  const testID = mention() ? `account-mention-${name()}` : `account-emoji-${name()}`;
  if (isTerminal) {
    return (
      <View
        testID={testID}
        class="inline-flex size-5 items-center justify-center rounded-full bg-secondary align-middle"
        accessibilityLabel={mention() ? "" : `:@${name()}:`}
      >
        <Text class="text-[10px] font-semibold text-secondary-foreground">
          {fallback()}
        </Text>
      </View>
    );
  }
  return (
    <Avatar
      testID={testID}
      class="inline-flex size-5 rounded-full align-middle"
      src={url()}
      accessibilityLabel={mention() ? "" : `:@${name()}:`}
      fallbackClass="items-center justify-center rounded-full bg-secondary"
      fallback={
        <Text class="text-[10px] font-semibold text-secondary-foreground">
          {fallback()}
        </Text>
      }
    />
  );
}

interface MfmInlineNode {
  kind: "span" | "ruby" | "effect";
  span: MfmSpanData;
  reading: string;
  children: MfmInlineNode[];
  effect: MfmEffectData;
}

const EMPTY_MFM_EFFECT: MfmEffectData = { id: 0, name: "", args: {} };

function mfmSpanNode(span: MfmSpanData): MfmInlineNode {
  return {
    kind: "span",
    span,
    reading: "",
    children: [],
    effect: EMPTY_MFM_EFFECT,
  };
}

function mfmRubyNode(reading: string, children: MfmInlineNode[]): MfmInlineNode {
  return {
    kind: "ruby",
    span: EMPTY_MFM_SPAN,
    reading,
    children,
    effect: EMPTY_MFM_EFFECT,
  };
}

function mfmEffectNode(effect: MfmEffectData, children: MfmInlineNode[]): MfmInlineNode {
  return {
    kind: "effect",
    span: EMPTY_MFM_SPAN,
    reading: "",
    children,
    effect,
  };
}

interface MfmLeaf {
  effects: MfmEffectData[];
  node: MfmInlineNode;
}

function commonMfmEffects(spans: MfmSpanData[]): MfmEffectData[] {
  const first = spans[0]?.effects ?? [];
  let length = first.length;
  for (const span of spans.slice(1)) {
    let index = 0;
    while (
      index < length &&
      index < span.effects.length &&
      span.effects[index]!.id === first[index]!.id
    ) {
      index += 1;
    }
    length = index;
  }
  return first.slice(0, length);
}

function liftMfmEffectLeaves(leaves: MfmLeaf[], depth = 0): MfmInlineNode[] {
  const nodes: MfmInlineNode[] = [];
  let index = 0;
  while (index < leaves.length) {
    const effects = leaves[index]!.effects;
    if (depth < effects.length) {
      const effect = effects[depth]!;
      let end = index + 1;
      while (
        end < leaves.length &&
        leaves[end]!.effects.length > depth &&
        leaves[end]!.effects[depth]!.id === effect.id
      ) {
        end += 1;
      }
      nodes.push(
        mfmEffectNode(effect, liftMfmEffectLeaves(leaves.slice(index, end), depth + 1)),
      );
      index = end;
    } else {
      nodes.push(leaves[index]!.node);
      index += 1;
    }
  }
  return nodes;
}

function mfmSpanLeaves(spans: MfmSpanData[], allowRuby: boolean): MfmLeaf[] {
  const leaves: MfmLeaf[] = [];
  let index = 0;
  while (index < spans.length) {
    const span = spans[index]!;
    if (allowRuby && span.rubyReading) {
      const group = [span];
      let end = index + 1;
      while (
        end < spans.length &&
        spans[end]!.rubyReading === span.rubyReading &&
        !spans[end]!.rubyStart
      ) {
        group.push(spans[end]!);
        end += 1;
      }
      const effects = commonMfmEffects(group);
      const baseSpans = group.map((item) => ({
        ...item,
        rubyReading: null,
        rubyStart: false,
        effects: item.effects.slice(effects.length),
      }));
      const baseNodes = mfmSpanLeaves(baseSpans, false).flatMap((leaf) =>
        liftMfmEffectLeaves([leaf], leaf.effects.length),
      );
      leaves.push({ effects, node: mfmRubyNode(span.rubyReading, baseNodes) });
      index = end;
    } else {
      leaves.push({ effects: span.effects, node: mfmSpanNode(span) });
      index += 1;
    }
  }
  return leaves;
}

function buildMfmInlineNodes(spans: MfmSpanData[], allowRuby = true): MfmInlineNode[] {
  // Lift each leaf's effects at depth 0: the helper recurses from there.
  const leaves = mfmSpanLeaves(spans, allowRuby);
  return liftMfmEffectLeaves(leaves, 0);
}

function mfmSpanTextStyle(span: MfmSpanData) {
  const decoration =
    span.underlined && span.crossedOut
      ? ("underline line-through" as const)
      : span.crossedOut
        ? ("line-through" as const)
        : span.underlined
          ? ("underline" as const)
          : undefined;
  return {
    fontWeight: span.bold ? ("bold" as const) : undefined,
    fontStyle: span.italic ? ("italic" as const) : undefined,
    textDecorationLine: decoration,
    fontFamily: span.tone === "code" ? "monospace" : undefined,
  };
}

function MfmUnixTimeView(props: {
  span: () => MfmSpanData;
  value: () => MfmUnixTimePresentation;
}) {
  const label = () => props.value().label;
  const iso = () => props.value().iso;
  return (
    <View
      testID="mfm-unixtime"
      role="timer"
      accessibilityLabel={label()}
      accessibilityDescription={iso()}
      class="inline-flex items-center rounded-md border border-border px-2 py-0.5"
      style={{ verticalAlign: "middle" }}
      tooltip={
        <Tooltip placement="top">
          <Text class="text-xs text-foreground">{label()}</Text>
        </Tooltip>
      }
    >
      <Text
        testID="mfm-unixtime-label"
        class="text-foreground"
        style={mfmSpanTextStyle(props.span())}
      >
        {label()}
      </Text>
    </View>
  );
}

function MfmSpan(props: {
  span: () => MfmSpanData;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const math = () => props.span().tone === "math";
  const unixTime = () => {
    const seconds = props.span().unixTime;
    return seconds === null ? null : mfmUnixTime(seconds);
  };
  const accountGlyph = () =>
    props.span().accountName !== null && props.span().avatarFallback !== null;
  const appTarget = () => {
    const href = props.span().href;
    return href ? props.session.parseChannelLinkHref(href) : null;
  };
  const shortLabel = () => {
    const span = props.span();
    if (!span.bare || !span.href) return null;
    const target = appTarget();
    if (!target) return null;
    const info = props.session.channelLinkInfo(target);
    if (info.status === "channel") return linkedChannelLabel(info.channel);
    if (info.status === "message") {
      return t("channelLink.inlineMessage", {
        name: info.message.authorName,
        channel: linkedChannelLabel(info.channel),
      });
    }
    return null;
  };
  const toneClass = () => {
    const span = props.span();
    if (span.href || span.tone === "link") return "text-primary underline";
    if (span.tone === "mention" || span.tone === "hashtag") return "font-semibold text-primary";
    if (span.tone === "quote" || span.dim) return "text-muted-foreground";
    if (span.reversed) return "bg-primary/15 text-foreground";
    return undefined;
  };
  const decoration = () => {
    const span = props.span();
    if (span.underlined && span.crossedOut) return "underline line-through" as const;
    if (span.crossedOut) return "line-through" as const;
    if (span.underlined) return "underline" as const;
    return undefined;
  };
  const split = () =>
    !props.span().href &&
    props.span().tone !== "code" &&
    props.span().content.includes(":");
  const open = (event?: PressEventLike) => {
    const href = props.span().href;
    if (!href) return;
    const target = appTarget();
    if (target && !openInNewTabModified(event)) {
      props.session.navigateToChannelLink(target);
      return;
    }
    openExternalUrl(href, props.session);
  };
  return (
    <If
      when={math()}
      else={
        <If
          when={unixTime() !== null}
          else={
            <Text
              class={toneClass()}
              style={{
                fontWeight: props.span().bold ? "bold" : undefined,
                fontStyle: props.span().italic ? "italic" : undefined,
                textDecorationLine: decoration(),
                fontFamily: props.span().tone === "code" ? "monospace" : undefined,
              }}
              onPress={props.span().href ? open : undefined}
            >
              <If when={shortLabel() === null}>
                <If when={accountGlyph()}>
                  <MfmAccountGlyph span={props.span} session={props.session} />
                </If>
                <If when={!accountGlyph()}>
                  <If when={split()}>
                    <Each of={splitEmojiText(props.span().content)} key="index">
                      {(segment) => (
                        <Text>
                          <If when={segment().kind === "emoji"}>
                            <InlineEmoji
                              name={segment().name}
                              session={props.session}
                              emojis={props.emojis}
                            />
                          </If>
                          <If when={segment().kind === "text"}>
                            <Text>{segment().text}</Text>
                          </If>
                        </Text>
                      )}
                    </Each>
                  </If>
                  <If when={!split()}>
                    <Text>{props.span().content}</Text>
                  </If>
                </If>
              </If>
              <If when={shortLabel() !== null}>
                <Text>{shortLabel() ?? ""}</Text>
              </If>
            </Text>
          }
        >
          <MfmUnixTimeView span={props.span} value={() => unixTime()!} />
        </If>
      }
    >
      <MfmMathView formula={() => props.span().content} />
    </If>
  );
}

function MfmRuby(props: {
  nodes: () => MfmInlineNode[];
  reading: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  return (
    <View
      testID="mfm-ruby"
      style={{ flexDirection: "column-reverse", alignItems: "center", marginHorizontal: 1 }}
    >
      <Text testID="mfm-ruby-base" class="leading-none">
        <MfmInlineTree
          nodes={props.nodes}
          session={props.session}
          emojis={props.emojis}
          scale={props.scale}
          fontScale={props.fontScale}
          interactive={props.interactive}
        />
      </Text>
      <Text testID="mfm-ruby-reading" class="leading-none" style={{ fontSize: "0.65em" }}>
        {props.reading()}
      </Text>
    </View>
  );
}

function MfmInlineTree(props: {
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  return (
    <Each of={props.nodes()} key="index">
      {(node) => (
        <If
          when={node().kind === "effect"}
          else={
            <If
              when={node().kind === "ruby"}
              else={
                <MfmSpan
                  span={() => node().span}
                  session={props.session}
                  emojis={props.emojis}
                />
              }
            >
              <MfmRuby
                nodes={() => node().children}
                reading={() => node().reading}
                session={props.session}
                emojis={props.emojis}
                scale={props.scale}
                fontScale={props.fontScale}
                interactive={props.interactive}
              />
            </If>
          }
        >
          <MfmEffectView
            effect={() => node().effect}
            nodes={() => node().children}
            session={props.session}
            emojis={props.emojis}
            scale={props.scale}
            fontScale={props.fontScale}
            interactive={props.interactive}
          />
        </If>
      )}
    </Each>
  );
}

function MfmEffectChildren(props: {
  nodes: () => MfmInlineNode[];
  presentation: () => MfmEffectPresentation;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  return (
    <MfmInlineTree
      nodes={props.nodes}
      session={props.session}
      emojis={props.emojis}
      scale={() => props.presentation().nextScale}
      fontScale={() => props.presentation().nextFontScale}
      interactive={props.interactive}
    />
  );
}

function MfmStaticEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const viewStyle = () => props.presentation().viewStyle ?? undefined;
  const textStyle = () => props.presentation().textStyle ?? undefined;
  const blur = () => props.presentation().blur;
  const name = () => props.effect().name;
  return (
    <If
      when={viewStyle() !== undefined}
      else={
        <Text testID={`mfm-effect-${name()}`} style={textStyle()}>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      }
    >
      <View
        testID={`mfm-effect-${name()}`}
        style={viewStyle()}
        focusable={blur() ? true : undefined}
        hoverStyle={blur() ? { filter: "none" } : undefined}
        focusStyle={blur() ? { filter: "none" } : undefined}
      >
        <Text style={textStyle()}>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      </View>
    </If>
  );
}

function MfmMotionEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const motion = createMotion();
  effect(() => {
    const spec = props.presentation().motion;
    if (!spec) return;
    motion.reset();
    if (reduceMotion()) return;
    const animation = motion.animation({
      keyframes: spec.keyframes as MotionSpec["keyframes"],
      duration: spec.durationMs,
      delay: Math.max(0, spec.delayMs),
      easing: spec.easing,
      direction: spec.direction,
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID={`mfm-effect-${props.effect().name}`} style={{ transform: motion.transform }}>
      <Text style={props.presentation().textStyle ?? undefined}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
    </View>
  );
}

function MfmRainbowEffect(props: {
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const value = createAnimatedValue(0);
  const color = value.interpolate({
    inputRange: [0, MFM_RAINBOW_COLORS.length - 1],
    outputRange: [...MFM_RAINBOW_COLORS],
  });
  effect(() => {
    const rainbow = props.presentation().rainbow;
    if (!rainbow) return;
    value.set(0);
    if (reduceMotion()) return;
    const animation = Animated.keyframes(value, {
      keyframes: [0, rainbow.colors.length - 1],
      duration: rainbow.durationMs,
      delay: Math.max(0, rainbow.delayMs),
      easing: "linear",
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID="mfm-effect-rainbow">
      <Text style={{ ...(props.presentation().textStyle ?? {}), color }}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
    </View>
  );
}

function MfmSparkleEffect(props: {
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const motion = createMotion();
  effect(() => {
    const sparkle = props.presentation().sparkle;
    if (!sparkle) return;
    motion.reset();
    if (reduceMotion()) return;
    const animation = motion.animation({
      keyframes: {
        opacity: [0.35, 1, 0.35],
        scale: [0.8, 1.15, 0.8],
        rotate: [-10, 10, -10],
      },
      duration: sparkle.durationMs,
      delay: Math.max(0, sparkle.delayMs),
      easing: "easeInOut",
      iterations: "infinite",
    });
    animation.start();
    return () => animation.stop();
  });
  return (
    <View testID="mfm-effect-sparkle" style={{ position: "relative" }}>
      <Text style={props.presentation().textStyle ?? undefined}>
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      </Text>
      <View
        accessibilityElementsHidden={true}
        style={{
          position: "absolute",
          top: -5,
          left: -5,
          right: -5,
          bottom: -5,
          pointerEvents: "none",
          opacity: motion.opacity,
          transform: motion.transform,
        }}
      >
        <View class="flex-row gap-0.5">
          <View class="size-1 rounded-full bg-[#db9e00]" />
          <View class="size-1 rounded-full bg-[#db9e00]" />
        </View>
      </View>
    </View>
  );
}

function dispatchMfmClickEvent(id: string): void {
  if (!host.available()) return;
  try {
    host.post("mfm.click", { event: id });
  } catch {
    // ホストが機能を持たない・権限がない場合も、メッセージの表示を止めない。
  }
}

function MfmClickableEffect(props: {
  effect: () => MfmEffectData;
  presentation: () => MfmEffectPresentation;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const id = () => props.effect().args.ev ?? "";
  return (
    <If
      when={props.interactive}
      else={
        <MfmEffectChildren
          nodes={props.nodes}
          presentation={props.presentation}
          session={props.session}
          emojis={props.emojis}
          interactive={props.interactive}
        />
      }
    >
      <View
        testID={`mfm-clickable-${id()}`}
        role="button"
        onPress={() => dispatchMfmClickEvent(id())}
        class="inline-flex items-center rounded-sm align-middle active:opacity-70"
      >
        <Text>
          <MfmEffectChildren
            nodes={props.nodes}
            presentation={props.presentation}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </Text>
      </View>
    </If>
  );
}

function MfmEffectView(props: {
  effect: () => MfmEffectData;
  nodes: () => MfmInlineNode[];
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  scale: () => number;
  fontScale: () => number;
  interactive: boolean;
}) {
  const presentation = () =>
    mfmEffectPresentation(props.effect(), props.scale(), props.fontScale());
  const clickable = () => presentation().clickable;
  const motion = () => presentation().motion !== null;
  const rainbow = () => presentation().rainbow !== null;
  const sparkle = () => presentation().sparkle !== null;
  return (
    <If
      when={clickable()}
      else={
        <If
          when={motion()}
          else={
            <If
              when={rainbow()}
              else={
                <If
                  when={sparkle()}
                  else={
                    <MfmStaticEffect
                      effect={props.effect}
                      presentation={presentation}
                      nodes={props.nodes}
                      session={props.session}
                      emojis={props.emojis}
                      interactive={props.interactive}
                    />
                  }
                >
                  <MfmSparkleEffect
                    presentation={presentation}
                    nodes={props.nodes}
                    session={props.session}
                    emojis={props.emojis}
                    interactive={props.interactive}
                  />
                </If>
              }
            >
              <MfmRainbowEffect
                presentation={presentation}
                nodes={props.nodes}
                session={props.session}
                emojis={props.emojis}
                interactive={props.interactive}
              />
            </If>
          }
        >
          <MfmMotionEffect
            effect={props.effect}
            presentation={presentation}
            nodes={props.nodes}
            session={props.session}
            emojis={props.emojis}
            interactive={props.interactive}
          />
        </If>
      }
    >
      <MfmClickableEffect
        effect={props.effect}
        presentation={presentation}
        nodes={props.nodes}
        session={props.session}
        emojis={props.emojis}
        interactive={props.interactive}
      />
    </If>
  );
}

const HEADING_SCALES = [1.75, 1.5, 1.25, 1.125, 1, 0.9];

interface MfmRenderBlock {
  kind: "text" | "heading" | "mathBlock" | "codeBlock";
  spans: MfmSpanData[];
  nodes: MfmInlineNode[];
  formula: string;
  headingLevel: number;
  code: string;
  language: string;
  centered: boolean;
}

function splitMfmBlocks(lines: MfmLineData[]): MfmRenderBlock[] {
  const blocks: MfmRenderBlock[] = [];
  let index = 0;
  const textBlock = (spans: MfmSpanData[], centered = false): MfmRenderBlock => ({
    kind: "text",
    spans,
    nodes: buildMfmInlineNodes(spans),
    formula: "",
    headingLevel: 0,
    code: "",
    language: "",
    centered,
  });
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.codeBlockId !== null) {
      const id = line.codeBlockId;
      const language = line.codeLanguage ?? "";
      const codeLines: string[] = [];
      while (index < lines.length && lines[index]!.codeBlockId === id) {
        codeLines.push(lines[index]!.spans.map((span) => span.content).join(""));
        index += 1;
      }
      blocks.push({
        kind: "codeBlock",
        spans: [],
        nodes: [],
        formula: "",
        headingLevel: 0,
        code: codeLines.join("\n"),
        language,
        centered: false,
      });
      continue;
    }
    index += 1;
    if (line.headingLevel !== null) {
      blocks.push({
        kind: "heading",
        spans: line.spans,
        nodes: buildMfmInlineNodes(line.spans),
        formula: "",
        headingLevel: line.headingLevel,
        code: "",
        language: "",
        centered: line.spans.length > 0 && line.spans.every((span) => span.center),
      });
      continue;
    }
    if (line.spans.length === 0) {
      blocks.push(textBlock([]));
      continue;
    }
    let pending: MfmSpanData[] = [];
    const flush = () => {
      if (pending.length === 0) return;
      let run: MfmSpanData[] = [];
      let centered = pending[0]!.center;
      const flushRun = () => {
        if (run.length > 0) {
          blocks.push(textBlock(run, centered));
          run = [];
        }
      };
      for (const span of pending) {
        if (span.center !== centered) {
          flushRun();
          centered = span.center;
        }
        run.push(span);
      }
      flushRun();
      pending = [];
    };
    for (const span of line.spans) {
      if (span.tone === "math" && span.mathBlock) {
        flush();
        blocks.push({
          kind: "mathBlock",
          spans: [],
          nodes: [],
          formula: span.content,
          headingLevel: 0,
          code: "",
          language: "",
          centered: false,
        });
      } else {
        pending.push(span);
      }
    }
    flush();
  }
  return blocks;
}

function MfmHeading(props: {
  block: () => MfmRenderBlock;
  first: boolean;
  last: boolean;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive: boolean;
}) {
  const level = () => Math.max(1, Math.min(6, props.block().headingLevel));
  const scale = () => HEADING_SCALES[level() - 1] ?? 1;
  const fontSize = () => 16 * scale();
  return (
    <Text
      testID={`mfm-heading-${level()}`}
      role="header"
      accessibilityLevel={level()}
      class="text-foreground"
      style={{
        fontWeight: "bold",
        fontSize: fontSize(),
        lineHeight: Math.round(fontSize() * 1.35 * 100) / 100,
        marginTop: props.first ? 0 : Math.round(16 * scale() * 0.6),
        marginBottom: props.last ? 0 : Math.round(16 * scale() * 0.25),
        textAlign: props.block().centered ? "center" : undefined,
      }}
    >
      <MfmInlineTree
        nodes={() => props.block().nodes}
        session={props.session}
        emojis={props.emojis}
        scale={() => 1}
        fontScale={scale}
        interactive={props.interactive}
      />
    </Text>
  );
}

function MfmContent(props: {
  content: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  interactive?: boolean;
}) {
  const interactive = () => props.interactive !== false;
  const me = () => props.session.me()?.user_name ?? "";
  const blocks = () =>
    splitMfmBlocks(
      parseMfm(
        props.content(),
        me(),
        props.session.emojiCatalogVersion(),
        props.session.emojiAccountsVersion(),
      ),
    );
  effect(() => {
    const plan = props.session.analyzeChannelLinks(props.content());
    if (plan.fetch.length > 0) props.session.ensureChannelLinkTargets(plan.fetch);
  });
  return (
    <View class="gap-0.5">
      <Each of={blocks()} key="index">
        {(block, index) => (
          <If
            when={block().kind === "mathBlock"}
            else={
              <If
                when={block().kind === "codeBlock"}
                else={
                  <If
                    when={block().kind === "heading"}
                    else={
                      <If
                        when={block().centered}
                        else={
                          <Text class="text-base leading-relaxed text-foreground">
                            <MfmInlineTree
                              nodes={() => block().nodes}
                              session={props.session}
                              emojis={props.emojis}
                              scale={() => 1}
                              fontScale={() => 1}
                              interactive={interactive()}
                            />
                          </Text>
                        }
                      >
                        <View testID="mfm-center" class="items-center">
                          <Text
                            testID="mfm-center-text"
                            class="text-center text-base leading-relaxed text-foreground"
                            style={{ textAlign: "center" }}
                          >
                            <MfmInlineTree
                              nodes={() => block().nodes}
                              session={props.session}
                              emojis={props.emojis}
                              scale={() => 1}
                              fontScale={() => 1}
                              interactive={interactive()}
                            />
                          </Text>
                        </View>
                      </If>
                    }
                  >
                    <MfmHeading
                      block={block}
                      first={index() === 0}
                      last={index() === blocks().length - 1}
                      session={props.session}
                      emojis={props.emojis}
                      interactive={interactive()}
                    />
                  </If>
                }
              >
                <MfmCodeBlockView
                  code={() => block().code}
                  language={() => block().language}
                />
              </If>
            }
          >
            <MfmMathView formula={() => block().formula} block />
          </If>
        )}
      </Each>
    </View>
  );
}

function previewUrls(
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

function LinkPreviewCard(props: { url: string; session: Session }) {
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

type ChannelLinkChannelInfo = Extract<ChannelLinkInfo, { status: "channel" }>;
type ChannelLinkMessageInfo = Extract<ChannelLinkInfo, { status: "message" }>;
type ChannelLinkNoticeInfo = Exclude<
  ChannelLinkInfo,
  ChannelLinkChannelInfo | ChannelLinkMessageInfo
>;

function ChannelLinkCard(props: {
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

function ChannelLinkChannelCard(props: {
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

function ChannelLinkMessageCard(props: {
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

function ChannelLinkNotice(props: {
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

type PreviewLinkEntry =
  | { kind: "internal"; url: string; target: ChannelLinkTarget }
  | { kind: "external"; url: string };

function partitionPreviewLinks(urls: string[], session: Session): PreviewLinkEntry[] {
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

function LinkPreviews(props: {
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

interface ReactionGroup {
  emoji: string;
  count: number;
  mine: boolean;
  names: string[];
}

function ReactionEmojiView(props: {
  emoji: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const failed = signal(false);
  const kitchen = () => {
    if (kitchenParts(props.emoji)) return reactionKey(props.emoji);
    const match = /^:([A-Za-z0-9_+-]{1,64}):$/.exec(props.emoji);
    if (!match) return null;
    return kitchenFromShortcode(match[1]);
  };
  const customName = () => {
    const match = /^:([A-Za-z0-9_+-]{1,64}):$/.exec(props.emoji);
    return match ? match[1] : null;
  };
  const source = () => {
    const name = customName();
    if (!name) return null;
    return emojiSource(name, props.emojis?.(), props.session);
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <View class="flex-row items-center">
      <If when={kitchen() !== null}>
        <KitchenEmojiView
          value={() => kitchen() ?? ""}
          size={18}
          reaction
          testID="kitchen-reaction"
        />
      </If>
      <If when={kitchen() === null}>
        <If when={image() !== null}>
          <Image
            src={image()!.src}
            onError={() => failed.set(true)}
            accessibilityLabel={props.emoji}
            style={{ width: size().width, height: size().height }}
          />
        </If>
        <If when={image() === null}>
          <Text class="text-sm">{props.emoji}</Text>
        </If>
      </If>
    </View>
  );
}

function reactionGroups(message: Message, session: Session): ReactionGroup[] {
  const reactions = message.display_data.reactions ?? [];
  if (reactions.length === 0) return [];
  const meId = session.me()?.id;
  const groups = new Map<string, ReactionGroup>();
  for (const reaction of reactions) {
    const group = groups.get(reaction.emoji) ?? {
      emoji: reaction.emoji,
      count: 0,
      mine: false,
      names: [],
    };
    group.count += 1;
    if (meId && reaction.user_id === meId) group.mine = true;
    const name =
      reaction.display_name?.trim() ||
      reaction.user_name?.trim() ||
      (reaction.user_id ? session.users()[reaction.user_id]?.display_name?.trim() : "") ||
      reaction.user_id ||
      "";
    if (name) group.names.push(name);
    groups.set(reaction.emoji, group);
  }
  return [...groups.values()];
}

function notificationActorName(item: NotificationItem, session: Session): string {
  const embedded = item.display_data.actor;
  if (embedded) {
    const name = embedded.display_name?.trim() || embedded.user_name?.trim();
    if (name) return name;
  }
  const user = session.users()[item.actor_id];
  if (user) return displayNameOf(user);
  return item.actor_id.slice(0, 8) || "?";
}

function notificationChannelName(item: NotificationItem, session: Session): string {
  const channel = session.channels().find((entry) => entry.id === item.channel_id);
  if (channel) return session.channelTitle(channel);
  const embedded = item.display_data.channel;
  if (embedded) {
    const name = embedded.channel_name;
    if (name && !isDmName(name)) return name;
  }
  return t("notifications.channel");
}

function notificationText(item: NotificationItem, session: Session): string {
  const actor = notificationActorName(item, session);
  const channel = notificationChannelName(item, session);
  const type = item.notification_type;
  if (type === "mention") return t("notifications.type.mention", { actor, channel });
  if (type === "reply") return t("notifications.type.reply", { actor, channel });
  if (type === "dm") return t("notifications.type.dm", { actor });
  if (type === "reaction") return t("notifications.type.reaction", { actor, channel });
  if (type === "keyword") return t("notifications.type.keyword", { actor, channel });
  if (type === "channel_message" || type === "channel_message_notify") {
    return t("notifications.type.channelMessage", { actor, channel });
  }
  if (type === "missed_call") return t("notifications.type.missedCall", { actor, channel });
  if (type.startsWith("follow_")) return t("notifications.type.follow", { actor });
  return t("notifications.type.other", { actor, channel });
}

function notificationExcerpt(item: NotificationItem): string {
  const preview = item.display_data.message?.content?.trim() ?? "";
  const reaction = item.display_data.reactions?.[0]?.emoji;
  if (reaction && !preview) return reaction;
  return preview;
}

interface NotificationFeedEntry {
  key: string;
  source: "channel" | "activitypub";
  created_at: string;
  channel: NotificationItem | null;
  mirrors: ApubNotification[];
  apub: ApubNotification | null;
}

interface NotificationFeed {
  entries: NotificationFeedEntry[];
  duplicateUnread: number;
}

function buildNotificationFeed(
  channelItems: NotificationItem[],
  apubItems: ApubNotification[],
  hasOlderApub: boolean,
): NotificationFeed {
  const channels: NotificationFeedEntry[] = channelItems.map((item) => ({
    key: `channel:${item.id}`,
    source: "channel",
    created_at: item.created_at,
    channel: item,
    mirrors: [],
    apub: null,
  }));
  const matches = new Map<string, NotificationFeedEntry[]>();
  for (const entry of channels) {
    const item = entry.channel;
    if (!item) continue;
    const kind =
      item.notification_type === "reaction"
        ? "like"
        : item.notification_type === "mention" ||
            item.notification_type === "reply"
          ? "reply"
          : null;
    if (!kind) continue;
    const key = `${kind}:${item.actor_id}:${item.message_id ?? ""}`;
    const list = matches.get(key) ?? [];
    list.push(entry);
    matches.set(key, list);
  }
  let duplicateUnread = 0;
  const entries = [...channels];
  for (const item of apubItems) {
    if (item.actor_id.startsWith("local:") && item.post_id) {
      const kind =
        item.kind === "like" ? "like" : item.kind === "reply" ? "reply" : null;
      if (kind) {
        const list = matches.get(
          `${kind}:${item.actor_id.slice(6)}:${item.post_id}`,
        );
        if (list && list.length > 0) {
          const unreadMatches = list.filter(
            (entry) => entry.channel !== null && !entry.channel.is_read,
          );
          const target = unreadMatches[0] ?? list[0];
          if (!target.mirrors.some((mirror) => mirror.id === item.id)) {
            target.mirrors.push(item);
          }
          if (!item.is_read && unreadMatches.length > 0) duplicateUnread++;
          continue;
        }
      }
    }
    entries.push({
      key: `activitypub:${item.id}`,
      source: "activitypub",
      created_at: item.created_at,
      channel: null,
      mirrors: [],
      apub: item,
    });
  }
  const cutoff =
    hasOlderApub && apubItems.length > 0
      ? apubItems.reduce(
          (oldest, item) =>
            Math.min(oldest, notificationTimestamp(item.created_at)),
          Infinity,
        )
      : -Infinity;
  return {
    entries: entries
      .filter((entry) => notificationTimestamp(entry.created_at) >= cutoff)
      .sort(
        (a, b) =>
          notificationTimestamp(b.created_at) -
            notificationTimestamp(a.created_at) ||
          b.key.localeCompare(a.key),
      ),
    duplicateUnread,
  };
}

function notificationFeed(session: Session): NotificationFeed {
  return buildNotificationFeed(
    session.notifications(),
    session.apubNotifications(),
    session.apubNotificationsNextCursor() !== null,
  );
}

function unreadNotificationsTotal(session: Session): number {
  const feed = notificationFeed(session);
  const channelUnread = session
    .notifications()
    .filter((item) => !item.is_read).length;
  return Math.max(
    0,
    channelUnread + session.apubNotificationUnread() - feed.duplicateUnread,
  );
}

function apubNotificationActorName(item: ApubNotification): string {
  const name = item.display_name.trim();
  if (name) return name;
  const id = item.actor_id.replace(/^local:/, "");
  return id.slice(0, 8) || "?";
}

function apubNotificationActorTarget(actorId: string): string {
  return actorId.replace(/^local:/, "");
}

function apubNotificationAvatar(
  item: ApubNotification,
  session: Session,
): string | null {
  if (item.actor_id.startsWith("local:")) {
    const user = session.users()[item.actor_id.slice(6)];
    if (user?.avatar_url) return session.resolveUrl(user.avatar_url);
  }
  return apubAvatarUrl(item.avatar, null, true, item.actor_id, session);
}

function apubNotificationKindText(item: ApubNotification): string {
  if (item.kind === "follow_request") return t("notifications.apub.followRequest");
  if (item.kind === "follow_accepted") return t("notifications.apub.followAccepted");
  if (item.kind === "like") return t("notifications.apub.like");
  if (item.kind === "reply") return t("notifications.apub.reply");
  if (item.kind === "repost") return t("notifications.apub.repost");
  return "";
}

function noticeText(session: Session): string {
  const value = session.notice();
  if (!value) return "";
  if (value === "DENIED") return t("login.rejected");
  if (value === "EXPIRED") return t("login.expired");
  return value;
}

function NoticeBanner(props: { session: Session }) {
  return (
    <If when={props.session.notice()}>
      {() => (
        <View class="mx-4 mt-3 flex-row items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5">
          <Text class="flex-1 text-sm text-destructive">{noticeText(props.session)}</Text>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => props.session.clearNotice()}
            accessibilityLabel={t("common.dismissed")}
          >
            <Text class="text-sm font-medium text-destructive">{t("common.dismissed")}</Text>
          </UiButton>
        </View>
      )}
    </If>
  );
}

function AuthzSteps(props: {
  urls: () => { security: string; services: string } | null;
  after: boolean;
}) {
  const first = () =>
    props.after ? t("e2ee.authz.disconnectAgain") : t("e2ee.authz.revokeSessions");
  const second = () => (props.after ? t("e2ee.authz.signOut") : t("e2ee.authz.disconnect"));
  const open = (url: string | undefined) => {
    if (url) void openUrl(url).catch(() => undefined);
  };
  return (
    <View
      testID={props.after ? "e2ee-authz-after" : "e2ee-authz-before"}
      class="gap-1.5 rounded-xl border border-border bg-background p-3"
    >
      <Text class="text-xs font-medium text-foreground">
        {t(props.after ? "e2ee.authz.afterTitle" : "e2ee.authz.beforeTitle")}
      </Text>
      <Text class="text-xs text-muted-foreground">1. {first()}</Text>
      <Text class="text-xs text-muted-foreground">2. {second()}</Text>
      <Text class="text-xs text-muted-foreground">{t("e2ee.authz.note")}</Text>
      <If when={props.urls() !== null}>
        <View class="flex-row flex-wrap gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            testID={props.after ? "e2ee-authz-open-security-after" : "e2ee-authz-open-security"}
            onPress={() => open(props.urls()?.security)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("e2ee.authz.open.security")}
            </Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            testID={props.after ? "e2ee-authz-open-services-after" : "e2ee-authz-open-services"}
            onPress={() => open(props.urls()?.services)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("e2ee.authz.open.services")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}

function SasEmojiList(props: { emoji: () => number[] }) {
  return (
    <View testID="sas-emoji" class="gap-2">
      <Text class="text-xs font-medium text-muted-foreground">
        {t("e2ee.sas.emojiList")}
      </Text>
      <View class="flex-row flex-wrap justify-center gap-2">
        <Each of={props.emoji()} key="index">
          {(index) => (
            <View class="w-16 items-center gap-1 rounded-lg border border-border bg-background px-1 py-2">
              <Text
                class="text-3xl text-foreground"
                accessibilityLabel={t(
                  ("e2ee.sas.emoji." + String(index())) as "e2ee.sas.emoji.0",
                )}
              >
                {SAS_EMOJI[index()] ?? "?"}
              </Text>
              <Text class="text-center text-[10px] text-muted-foreground">
                {t(("e2ee.sas.emoji." + String(index())) as "e2ee.sas.emoji.0")}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function SasQrGrid(props: { qr: () => { size: number; rows: string[] } | null }) {
  const rows = () => props.qr()?.rows ?? [];
  return (
    <If when={props.qr() !== null}>
      <View
        testID="sas-qr"
        accessibilityLabel={t("e2ee.qr.codeLabel")}
        class="items-center self-center rounded-lg bg-white p-2"
      >
        <Each of={rows()} key="index">
          {(row) => (
            <View class="flex-row">
              <Each of={row().split("")} key="index">
                {(cell) => (
                  <View
                    class={
                      cell() === "1"
                        ? "size-[4px] bg-black"
                        : "size-[4px] bg-white"
                    }
                  />
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

function sasCancelMessage(entry: SasEntry): string {
  const cancel = entry.view.cancel;
  switch (cancel?.code) {
    case "m.user":
      return t(cancel.by_us ? "e2ee.sas.cancelled.user" : "e2ee.sas.cancelled.userByThem");
    case "m.timeout":
      return t("e2ee.sas.cancelled.timeout");
    case "m.mismatched_sas":
      return t("e2ee.sas.cancelled.mismatchedSas");
    case "m.key_mismatch":
      return t(
        entry.view.method === "qr"
          ? "e2ee.qr.keyMismatch"
          : "e2ee.sas.cancelled.keyMismatch",
      );
    case "m.mismatched_commitment":
      return t("e2ee.sas.cancelled.keyMismatch");
    case "m.accepted":
      return t("e2ee.sas.cancelled.accepted");
    case "m.unknown_method":
      return t("e2ee.sas.cancelled.unknownMethod");
    default:
      return t("e2ee.sas.cancelled.other");
  }
}

function SasVerificationSheet(props: { session: Session }) {
  const session = props.session;
  const entry = () => session.sasEntries()[0] ?? null;
  const view = () => entry()?.view ?? null;
  const busy = () => entry()?.busy ?? false;
  const name = () => {
    const userId = view()?.their_user_id ?? "";
    const user = session.users()[userId];
    return user ? displayNameOf(user) : userId.slice(0, 8);
  };
  const qrError = linkedSignal<string | null>(() => {
    view()?.transaction_id;
    return null;
  });
  const cameraSupported = signal(isWeb && host.available());
  const scanning = signal(false);
  const cameraReady = signal(false);
  const cameraError = linkedSignal<QrCameraErrorCode | null>(() => {
    view()?.transaction_id;
    return null;
  });
  let qrFrameBusy = false;
  effect(() => {
    if (!hasNativeWebViewSurface) return;
    let active = true;
    void WebView.available()
      .then((available) => {
        if (active) cameraSupported.set(available);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  });
  effect(() => {
    const current = view();
    const canScan =
      current !== null &&
      (current.phase === "requested" || current.phase === "choose_method") &&
      (current.can_scan_qr_code ?? false);
    if (!canScan) {
      untracked(() => {
        scanning.set(false);
        cameraReady.set(false);
      });
    }
  });
  const cameraErrorText = () => {
    switch (cameraError()) {
      case "unsupported":
        return t("e2ee.qr.camera.unsupported");
      case "denied":
        return t("e2ee.qr.camera.denied");
      case "noCamera":
        return t("e2ee.qr.camera.noCamera");
      case "failed":
        return t("e2ee.qr.camera.failed");
      default:
        return "";
    }
  };
  const stopCameraScan = () => {
    scanning.set(false);
    cameraReady.set(false);
  };
  const startCameraScan = () => {
    const current = entry();
    if (!current || current.busy) return;
    qrError.set(null);
    cameraError.set(null);
    cameraReady.set(false);
    scanning.set(true);
  };
  const onCameraError = (code: QrCameraErrorCode) => {
    if (!scanning()) return;
    cameraError.set(code);
    stopCameraScan();
  };
  const scanQrFrame = (image: Uint8Array) => {
    if (!scanning()) return;
    if (!cameraReady()) cameraReady.set(true);
    if (qrFrameBusy) return;
    const current = entry();
    if (!current || current.busy) return;
    const transactionId = current.view.transaction_id;
    qrFrameBusy = true;
    void session
      .scanEncryptionVerificationQr(transactionId, image)
      .then((result) => {
        if (!scanning() || entry()?.view.transaction_id !== transactionId) return;
        if (result.ok) {
          stopCameraScan();
          return;
        }
        if (result.status === "noQr") return;
        if (result.status === "retry") {
          qrError.set(result.error ?? t("e2ee.qr.otherCode"));
          return;
        }
        if (result.error) qrError.set(result.error);
        stopCameraScan();
      })
      .catch((error) => {
        if (!scanning()) return;
        qrError.set(error instanceof Error ? error.message : String(error));
        stopCameraScan();
      })
      .finally(() => {
        qrFrameBusy = false;
      });
  };
  const onCameraMessage = (data: string) => {
    const event = parseQrScannerEvent(data);
    if (!event) return;
    if (event.type === "ready") {
      if (scanning()) cameraReady.set(true);
      return;
    }
    if (event.type === "error") {
      onCameraError(event.code);
      return;
    }
    scanQrFrame(event.image);
  };
  effect(() => {
    if (!isWeb || !scanning() || !host.available()) return;
    const offFrame = host.on("camera.qrFrame", (payload) => {
      if (!scanning()) return;
      const data =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { data?: unknown }).data
          : null;
      if (typeof data !== "string") return;
      const image = decodeQrCameraFrame(data);
      if (image) scanQrFrame(image);
    });
    const offError = host.on("camera.qrError", (payload) => {
      if (!scanning()) return;
      const code =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { code?: unknown }).code
          : null;
      onCameraError(
        code === "unsupported" ||
          code === "denied" ||
          code === "noCamera" ||
          code === "failed"
          ? code
          : "failed",
      );
    });
    try {
      host.post("camera.startQr");
    } catch {
      onCameraError("failed");
    }
    return () => {
      offFrame();
      offError();
      try {
        host.post("camera.stopQr");
      } catch {
        // The embedding page may be gone while the app tears down.
      }
    };
  });
  const close = () => {
    stopCameraScan();
    const current = entry();
    if (current) void session.dismissEncryptionVerification(current.view.transaction_id);
  };
  const act = (
    action: (transactionId: string) => Promise<{ ok: boolean; error?: string }>,
  ) => {
    stopCameraScan();
    const current = entry();
    if (!current) return;
    qrError.set(null);
    void action(current.view.transaction_id);
  };
  const pickQr = async () => {
    stopCameraScan();
    const current = entry();
    if (!current || current.busy) return;
    qrError.set(null);
    let images;
    try {
      images = await Picker.pickImages({ limit: 1 });
    } catch (error) {
      qrError.set(error instanceof Error ? error.message : String(error));
      return;
    }
    if (images.length === 0) return;
    try {
      const bytes = new Uint8Array(await images[0].file.arrayBuffer());
      const result = await session.scanEncryptionVerificationQr(
        current.view.transaction_id,
        bytes,
      );
      if (!result.ok && result.error) qrError.set(result.error);
    } catch (error) {
      qrError.set(error instanceof Error ? error.message : String(error));
    }
  };
  const errorText = () => {
    const current = entry();
    if (!current?.error) return null;
    if (current.error === "needsUnlock") {
      return t("e2ee.sas.needsUnlock", { section: t("settings.security") });
    }
    if (current.error === "sendFailed") return t("e2ee.sas.sendFailed");
    if (current.error === "receiveFailed") return t("e2ee.sas.receiveFailed");
    return t("e2ee.sas.failed");
  };
  const title = () => {
    const v = view();
    if (!v) return "";
    switch (v.phase) {
      case "incoming":
        return t("e2ee.sas.incomingTitle", { name: name() });
      case "requested":
        return v.qr_code || v.can_start_sas
          ? t("e2ee.qr.title", { name: name() })
          : t("e2ee.sas.requestedTitle", { name: name() });
      case "choose_method":
        return t("e2ee.qr.title", { name: name() });
      case "qr_scanned":
        return t("e2ee.qr.scannedTitle", { name: name() });
      case "qr_confirm":
        return t("e2ee.qr.confirmTitle", { name: name() });
      case "exchanging":
      case "compare":
      case "confirmed":
        return t("e2ee.sas.compareTitle", { name: name() });
      case "done":
        if (entry()?.save === "saved") {
          return t("e2ee.sas.savedTitle", { name: name() });
        }
        return v.method === "qr"
          ? t("e2ee.qr.verifiedTitle", { name: name() })
          : t("e2ee.sas.compareTitle", { name: name() });
      case "cancelled":
        return t("e2ee.sas.cancelledTitle");
    }
  };
  const description = () => {
    const v = view();
    if (!v) return null;
    if (v.phase === "incoming") return t("e2ee.sas.incomingDescription");
    if (v.phase === "requested" && !v.qr_code && !v.can_start_sas) {
      return t("e2ee.sas.requestedDescription");
    }
    if (v.phase === "qr_confirm") {
      return t("e2ee.qr.confirmDescription", { name: name() });
    }
    if (v.phase === "compare") return t("e2ee.sas.compareDescription");
    if (v.phase === "done" && entry()?.save === "saved") {
      return t("e2ee.sas.savedDescription", { name: name() });
    }
    return null;
  };
  const isWaitMethod = () =>
    view() !== null && (view()!.phase === "requested" || view()!.phase === "choose_method");
  return (
    <Sheet
      open={session.sasEntries().length > 0}
      onOpenChange={({ open }) => {
        if (!open) close();
      }}
      accessibilityLabel={title()}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-lg font-bold text-card-foreground">{title()}</Text>
          <If when={description() !== null}>
            <Text class="text-sm text-muted-foreground">{description() ?? ""}</Text>
          </If>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="sas-close"
          onPress={close}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(500) }} contentClass="gap-3">
        <If when={view() !== null}>
          <If when={isWaitMethod()}>
            <View class="items-center gap-3">
              <If when={(view()?.qr_code ?? false) && view()?.qr !== null}>
                <SasQrGrid qr={() => view()?.qr ?? null} />
              </If>
              <If when={(view()?.qr_code ?? false) && view()?.qr !== null}>
                <Text class="text-center text-sm text-muted-foreground">
                  {view()?.phase === "requested"
                    ? t("e2ee.qr.waitingForAccept", { name: name() })
                    : t("e2ee.qr.showHint", { name: name() })}
                </Text>
              </If>
              <If when={view()?.phase === "requested" && !(view()?.qr_code ?? false) && !(view()?.can_start_sas ?? false)}>
                <Text class="text-sm text-muted-foreground">
                  {t("e2ee.sas.requestedTitle", { name: name() })}
                </Text>
              </If>
              <If when={view()?.can_scan_qr_code ?? false}>
                <If when={!scanning()}>
                  <If when={cameraSupported()}>
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="sas-scan-qr"
                      disabled={busy()}
                      onPress={startCameraScan}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {t("e2ee.qr.scan")}
                      </Text>
                    </UiButton>
                    <Text class="text-center text-xs text-muted-foreground">
                      {t("e2ee.qr.scanHint")}
                    </Text>
                  </If>
                  <If when={cameraError() !== null}>
                    <View role="alert">
                      <Text
                        testID="sas-qr-camera-error"
                        class="text-center text-xs text-destructive"
                      >
                        {cameraErrorText()}
                      </Text>
                    </View>
                  </If>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="sas-pick-qr"
                    disabled={busy()}
                    onPress={() => void pickQr()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.qr.pickImage")}
                    </Text>
                  </UiButton>
                  <Text class="text-center text-xs text-muted-foreground">
                    {t("e2ee.qr.pickHint")}
                  </Text>
                </If>
                <If when={scanning()}>
                  <View class="items-center gap-2">
                    <If when={hasNativeWebViewSurface}>
                      <View
                        class="overflow-hidden rounded-xl bg-black"
                        style={{ width: 240, height: 240 }}
                      >
                        <WebView
                          testID="sas-qr-camera"
                          html={QR_CAMERA_HTML}
                          baseUrl="https://localhost/"
                          scrollable={false}
                          javaScriptEnabled
                          accessibilityLabel={t("e2ee.qr.camera.label")}
                          style={{ width: 240, height: 240 }}
                          onMessage={(event) => onCameraMessage(event.data)}
                          onError={() => onCameraError("failed")}
                        />
                      </View>
                    </If>
                    <Text
                      testID="sas-qr-camera-hint"
                      class="text-center text-xs text-muted-foreground"
                    >
                      {cameraReady()
                        ? t("e2ee.qr.scanHint")
                        : t("e2ee.qr.camera.starting")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="sas-scan-qr-stop"
                      onPress={stopCameraScan}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("common.cancel")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
              </If>
              <If when={view()?.can_start_sas ?? false}>
                <UiButton
                  variant="secondary"
                  size="md"
                  testID="sas-use-emoji"
                  disabled={busy()}
                  onPress={() => act(session.startEncryptionVerificationSas)}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("e2ee.qr.useEmoji")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={view()?.phase === "qr_scanned"}>
            <Text class="text-sm text-muted-foreground">
              {t("e2ee.qr.waitingForConfirm")}
            </Text>
          </If>
          <If when={view()?.phase === "exchanging"}>
            <Text class="text-sm text-muted-foreground">
              {t("e2ee.sas.exchanging")}
            </Text>
          </If>
          <If when={view()?.phase === "compare" || view()?.phase === "confirmed"}>
            <SasEmojiList emoji={() => view()?.emoji ?? []} />
          </If>
          <If when={view()?.phase === "confirmed"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.sas.confirmed")}</Text>
          </If>
          <If when={view()?.phase === "done"}>
            <If when={entry()?.save === "saved"}>
              <Text class="text-sm font-medium text-primary">
                {t("e2ee.verification.trusted.user_signing_signature")}
              </Text>
            </If>
            <If when={entry()?.save === "login"}>
              <Text class="text-sm text-muted-foreground">{t("e2ee.qr.needsLogin")}</Text>
            </If>
            <If when={entry()?.save === "reauth" || entry()?.save === "failed"}>
              <Text testID="sas-save-error" class="text-sm text-destructive">
                {entry()?.save === "reauth" ? t("e2ee.sas.reauth") : t("e2ee.sas.saveFailed")}
              </Text>
            </If>
            <If when={entry()?.save === "idle" || entry()?.save === "saving"}>
              <Text class="text-sm text-muted-foreground">{t("e2ee.sas.saving")}</Text>
            </If>
          </If>
          <If when={view()?.phase === "cancelled"}>
            <Text class="text-sm text-muted-foreground">
              {entry() ? sasCancelMessage(entry()!) : ""}
            </Text>
          </If>
        </If>
      </Scroll>
      <If when={errorText() !== null}>
        <Text testID="sas-error" class="text-xs text-destructive">
          {errorText() ?? ""}
        </Text>
      </If>
      <If when={qrError() !== null}>
        <Text testID="sas-qr-error" class="text-xs text-destructive">
          {qrError() ?? ""}
        </Text>
      </If>
      <View class="flex-row flex-wrap justify-end gap-2">
        <If when={view()?.phase === "incoming"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-decline"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.sas.decline")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-accept"
            disabled={busy()}
            onPress={() => act(session.acceptEncryptionVerification)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.sas.accept")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "compare"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-mismatch"
            disabled={busy()}
            onPress={() => act(session.mismatchEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-destructive">
              {t("e2ee.sas.mismatch")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-match"
            disabled={busy()}
            onPress={() => act(session.confirmEncryptionVerification)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.sas.match")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "qr_confirm"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-qr-confirm-no"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.qr.confirmNo")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-qr-confirm-yes"
            disabled={busy()}
            onPress={() => act(session.confirmEncryptionVerificationQr)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.qr.confirmYes")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            view() !== null &&
            view()!.phase !== "incoming" &&
            view()!.phase !== "compare" &&
            view()!.phase !== "qr_confirm" &&
            view()!.phase !== "done" &&
            view()!.phase !== "cancelled"
          }
        >
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-cancel"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.sas.cancel")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            view()?.phase === "done" &&
            entry()?.save !== "saved" &&
            entry()?.save !== "idle" &&
            entry()?.save !== "saving"
          }
        >
          <UiButton
            variant="primary"
            size="md"
            testID="sas-retry-save"
            disabled={busy()}
            onPress={() =>
              entry() && void session.retrySaveEncryptionVerification(entry()!.view.transaction_id)
            }
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {entry()?.save === "login" ? t("e2ee.qr.login") : t("e2ee.sas.retrySave")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "done" || view()?.phase === "cancelled"}>
          <UiButton
            variant="secondary"
            size="md"
            testID="sas-done-close"
            onPress={close}
          >
            <Text class="text-sm font-semibold text-secondary-foreground">
              {t("e2ee.sas.close")}
            </Text>
          </UiButton>
        </If>
      </View>
    </Sheet>
  );
}

function BootingScreen() {
  return (
    <View class="flex-1 items-center justify-center gap-4 p-6 bg-background">
      <View class="size-14 items-center justify-center rounded-2xl bg-primary">
        <Text class="text-2xl font-bold text-primary-foreground">Z</Text>
      </View>
      <Text class="text-lg font-semibold text-foreground">{t("app.name")}</Text>
      <Text class="text-sm text-muted-foreground">{t("login.beforeStarting")}</Text>
    </View>
  );
}

function FailedScreen(props: { session: Session }) {
  return (
    <View class="flex-1 items-center justify-center p-6 bg-background">
      <View class="w-full max-w-sm gap-4 rounded-2xl border border-border bg-card p-5">
        <Text class="text-xl font-semibold text-card-foreground">{t("login.title")}</Text>
        <Text class="text-sm text-destructive">{noticeText(props.session)}</Text>
        <View class="flex-row gap-2">
          <UiButton
            variant="primary"
            size="lg"
            class="flex-1"
            onPress={() => props.session.retryStored()}
          >
            <Text class="font-semibold text-primary-foreground">{t("login.reconnect")}</Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="lg"
            class="flex-1"
            onPress={() => void props.session.logout()}
          >
            <Text class="font-semibold text-secondary-foreground">{t("common.logout")}</Text>
          </UiButton>
        </View>
      </View>
    </View>
  );
}

function Field(props: {
  label: string;
  value: string;
  placeholder?: string;
  testID?: string;
  onChange: (value: string) => void;
}) {
  return (
    <View class="gap-1.5">
      <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {props.label}
      </Text>
      <TextField
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(event) => props.onChange(event.value)}
      />
    </View>
  );
}

function LoginScreen(props: { session: Session }) {
  const session = props.session;
  const showAdvanced = signal(false);

  const oidc = () => session.loginPrefs().oidc;
  const dev = () => session.loginPrefs().dev;
  const mode = () => session.loginPrefs().mode;
  const busy = () => session.loginBusy();

  return (
    <Scroll class="flex-1" contentClass="grow justify-center p-5">
      <View class="mx-auto w-full max-w-md gap-5">
        <View class="items-center gap-2">
          <View class="size-14 items-center justify-center rounded-2xl bg-primary">
            <Text class="text-2xl font-bold text-primary-foreground">Z</Text>
          </View>
          <Text class="text-2xl font-bold text-foreground">{t("login.title")}</Text>
          <Text class="text-center text-sm text-muted-foreground">{t("login.subtitle")}</Text>
        </View>

        <NoticeBanner session={session} />

        <SegmentedTabs
          value={mode()}
          disabled={busy()}
          onChange={(value) =>
            session.updatePrefs((prefs) => ({ ...prefs, mode: value }))
          }
          accessibilityLabel={t("login.title")}
          options={[
            { value: "oidc", label: t("login.oidcTab"), testID: "login-tab-oidc" },
            { value: "dev", label: t("login.devTab"), testID: "login-tab-dev" },
          ]}
        />

        <If when={mode() === "oidc"}>
          <View class="gap-3 rounded-2xl border border-border bg-card p-4">
            <Field
              label={t("login.serverUrl")}
              testID="oidc-server-url"
              value={oidc().apiBaseUrl}
              placeholder="https://zli.chat"
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  oidc: { ...prefs.oidc, apiBaseUrl: value },
                }))
              }
            />
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              onPress={() => showAdvanced.update((open) => !open)}
            >
              <Text class="text-sm font-medium text-primary">
                {showAdvanced() ? t("login.hideAdvanced") : t("login.advanced")}
              </Text>
            </UiButton>
            <If when={showAdvanced()}>
              <View class="gap-3">
                <Field
                  label={t("login.issuer")}
                  testID="oidc-issuer"
                  value={oidc().issuer}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, issuer: value },
                    }))
                  }
                />
                <Field
                  label={t("login.clientId")}
                  testID="oidc-client-id"
                  value={oidc().clientId}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, clientId: value },
                    }))
                  }
                />
                <Field
                  label={t("login.resource")}
                  testID="oidc-resource"
                  value={oidc().resource}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, resource: value },
                    }))
                  }
                />
                <Field
                  label={t("login.scope")}
                  testID="oidc-scope"
                  value={oidc().scope}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, scope: value },
                    }))
                  }
                />
                <Field
                  label={t("login.reauthRedirectUri")}
                  testID="oidc-reauth-redirect"
                  value={oidc().reauthRedirectUri ?? ""}
                  placeholder="works.zli.zoo.nsh://oauth/reauth"
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, reauthRedirectUri: value },
                    }))
                  }
                />
              </View>
            </If>

            <If when={hasBrowserRedirectAuth && session.browserLoginUrl() !== null}>
              <View testID="oidc-browser-login" class="gap-3 rounded-xl bg-secondary p-3">
                <Text class="text-sm text-secondary-foreground">
                  {t("login.browserHint")}
                </Text>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="oidc-open-browser"
                  onPress={() => void session.openOidcLoginPage()}
                >
                  <Text class="font-semibold text-primary-foreground">
                    {t("login.openBrowser")}
                  </Text>
                </UiButton>
                <Text class="text-sm text-muted-foreground">
                  {t("login.waitingForBrowser")}
                </Text>
                <UiButton
                  variant="ghost"
                  size="md"
                  testID="oidc-cancel-login"
                  onPress={() => session.cancelLogin()}
                >
                  <Text class="text-sm text-muted-foreground">{t("common.cancel")}</Text>
                </UiButton>
              </View>
            </If>

            <If when={session.deviceFlow() !== null}>
              {() => (
                <View testID="oidc-device-login" class="gap-3 rounded-xl bg-secondary p-3">
                  <Text class="text-sm text-secondary-foreground">
                    {t("login.deviceCodeHint")}
                  </Text>
                  <View class="items-center rounded-xl bg-card px-4 py-3">
                    <Text class="text-xs text-muted-foreground">{t("login.code")}</Text>
                    <Text class="text-2xl font-bold tracking-widest text-card-foreground">
                      {session.deviceFlow()!.userCode}
                    </Text>
                  </View>
                  <Text class="text-xs text-muted-foreground">
                    {session.deviceFlow()!.verificationUriComplete ??
                      session.deviceFlow()!.verificationUri}
                  </Text>
                  <UiButton
                    variant="primary"
                    size="md"
                    onPress={() => void session.openDeviceVerification()}
                  >
                    <Text class="font-semibold text-primary-foreground">
                      {t("login.openVerification")}
                    </Text>
                  </UiButton>
                  <Text class="text-sm text-muted-foreground">
                    {t("login.waitingForApproval")}
                  </Text>
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="oidc-cancel-device"
                    onPress={() => session.cancelLogin()}
                  >
                    <Text class="text-sm text-muted-foreground">{t("common.cancel")}</Text>
                  </UiButton>
                </View>
              )}
            </If>

            <If when={hasBrowserRedirectAuth}>
              <UiButton
                variant="primary"
                size="lg"
                testID="oidc-browser-sign-in"
                onPress={() => void session.beginOidcLogin(oidc())}
                disabled={busy()}
              >
                <Text class="font-semibold text-primary-foreground">
                  {busy() ? t("login.signingIn") : t("login.signInBrowser")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant={hasBrowserRedirectAuth ? "secondary" : "primary"}
              size={hasBrowserRedirectAuth ? "md" : "lg"}
              testID="oidc-device-sign-in"
              onPress={() => void session.beginOidcDeviceLogin(oidc())}
              disabled={busy()}
            >
              <Text
                class={
                  hasBrowserRedirectAuth
                    ? "text-sm font-medium text-secondary-foreground"
                    : "font-semibold text-primary-foreground"
                }
              >
                {t("login.signInDevice")}
              </Text>
            </UiButton>
          </View>
        </If>

        <If when={mode() === "dev"}>
          <View class="gap-3 rounded-2xl border border-border bg-card p-4">
            <Field
              label={t("login.devServerUrl")}
              testID="dev-server-url"
              value={dev().apiBaseUrl}
              placeholder="http://localhost:8000"
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  dev: { ...prefs.dev, apiBaseUrl: value },
                }))
              }
            />
            <Field
              label={t("login.devUserId")}
              testID="dev-user-id"
              value={dev().devUserId}
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  dev: { ...prefs.dev, devUserId: value },
                }))
              }
            />
            <UiButton
              variant="primary"
              size="lg"
              onPress={() => void session.beginDevLogin(dev())}
            >
              <Text class="font-semibold text-primary-foreground">{t("login.signIn")}</Text>
            </UiButton>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

function TopBar(props: {
  session: Session;
  settingsOpen: Signal<boolean>;
  pane: Signal<Pane>;
  backVisible: () => boolean;
}) {
  const session = props.session;
  const unreadNotifications = () => unreadNotificationsTotal(session);
  const togglePane = (target: Pane) => {
    props.pane.update((pane) => (pane === target ? "channels" : target));
  };
  const goBack = () => {
    if (props.pane() !== "channels") {
      props.pane.set("channels");
    } else if (session.threadRootId()) {
      session.closeThread();
    } else {
      session.selectChannel(null);
    }
  };
  const navTextClass = (active: boolean) =>
    active
      ? "text-xs font-semibold text-primary-foreground"
      : "text-xs font-medium text-secondary-foreground";
  return (
    <View testID="topbar" class={`${paneHeaderClass} justify-between`}>
      <View class="min-w-0 flex-1 flex-row items-center gap-2">
        <If when={props.backVisible()}>
          <UiButton
            variant="ghost"
            size="icon"
            onPress={goBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl leading-none text-foreground">‹</Text>
          </UiButton>
        </If>
        <Text class="text-base font-semibold text-foreground line-clamp-1">
          {t("app.name")}
        </Text>
      </View>
      <View class="flex-row items-center gap-1.5">
        <UiButton
          variant={props.pane() === "home" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("home")}
          accessibilityLabel={t("home.title")}
        >
          <Text class={navTextClass(props.pane() === "home")}>
            {t("home.short")}
          </Text>
        </UiButton>
        <UiButton
          variant={props.pane() === "search" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("search")}
          accessibilityLabel={t("search.title")}
        >
          <Text class={navTextClass(props.pane() === "search")}>
            {t("search.short")}
          </Text>
        </UiButton>
        <UiButton
          variant={props.pane() === "notifications" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("notifications")}
          accessibilityLabel={t("notifications.title")}
        >
          <View class="flex-row items-center gap-1">
            <Text class={navTextClass(props.pane() === "notifications")}>
              {t("notifications.short")}
            </Text>
            <If when={props.pane() !== "notifications" && unreadNotifications() > 0}>
              <View class="min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 py-0.5">
                <Text class="text-[10px] font-semibold text-primary-foreground">
                  {unreadNotifications() > 99 ? "99+" : String(unreadNotifications())}
                </Text>
              </View>
            </If>
          </View>
        </UiButton>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.settingsOpen.set(true)}
          accessibilityLabel={t("settings.title")}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("settings.title")}
          </Text>
        </UiButton>
      </View>
    </View>
  );
}

function EmptyMessages(props: { session: Session }) {
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">
        {props.session.messagesUpToDate() ? t("chat.emptyMessages") : t("chat.loadingMessages")}
      </Text>
    </View>
  );
}

function attachmentPreviewHeight(
  attachment: { width?: number | null; height?: number | null },
  width: number,
  min: number,
  max: number,
): number {
  const sourceWidth = attachment.width && attachment.width > 0 ? attachment.width : 4;
  const sourceHeight = attachment.height && attachment.height > 0 ? attachment.height : 3;
  return Math.round(Math.max(min, Math.min(max, (width * sourceHeight) / sourceWidth)));
}

function attachmentImageHeight(attachment: { width?: number | null; height?: number | null }): number {
  return attachmentPreviewHeight(attachment, 260, 80, 360);
}

function attachmentFailureLabel(code: EncryptedAttachmentLoadCode | null): string {
  switch (code) {
    case "blocked":
      return t("chat.attachmentBlocked");
    case "too_large":
      return t("chat.attachmentTooLargeOpen");
    case "download":
      return t("chat.attachmentDownloadFailed");
    case "locked":
      return t("e2ee.errors.locked");
    case "decrypt":
    default:
      return t("chat.attachmentDecryptFailed");
  }
}

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  }
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function pdfPreviewHtml(bytes: Uint8Array): string {
  const encoded = bytesToBase64(bytes);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;background:#525659}embed,iframe{display:block;width:100%;height:100%;border:0}</style></head><body><embed type="application/pdf" src="data:application/pdf;base64,${encoded}"></body></html>`;
}

function plainAttachmentFailureLabel(
  code: "download" | "too_large" | "render" | null,
): string {
  switch (code) {
    case "too_large":
      return t("chat.attachmentTooLargeOpen");
    case "render":
      return t("chat.attachmentPreviewUnavailable");
    case "download":
    default:
      return t("chat.attachmentDownloadFailed");
  }
}

function AttachmentVideoPlayer(props: {
  testID: string;
  src: () => string;
  name: () => string;
  width?: number;
  height?: number;
}) {
  const started = signal(false);
  const failed = signal(false);
  const width = () => props.width ?? 260;
  const height = () => props.height ?? 160;
  return (
    <View testID={props.testID} class="gap-2">
      <If when={!started()}>
        <Button
          testID={`${props.testID}-play`}
          onPress={() => started.set(true)}
          accessibilityLabel={`${t("chat.playVideo")}: ${props.name()}`}
          class="items-center justify-center overflow-hidden rounded-xl border border-border bg-black active:opacity-80"
          style={{ width: width(), height: height() }}
        >
          <View class="items-center gap-1 px-2">
            <Text class="text-sm font-medium text-white">{t("chat.playVideo")}</Text>
            <Text class="text-xs text-white line-clamp-1">{props.name()}</Text>
          </View>
        </Button>
      </If>
      <If when={started() && !failed()}>
        <View
          class="overflow-hidden rounded-xl border border-border bg-black"
          style={{ width: width(), height: height() }}
        >
          <Video
            testID={`${props.testID}-video`}
            src={props.src()}
            controls
            onError={() => failed.set(true)}
            style={{ width: width(), height: height() }}
          />
        </View>
      </If>
      <If when={failed()}>
        <Text testID={`${props.testID}-error`} class="text-xs text-destructive">
          {t("chat.videoFailed")}
        </Text>
      </If>
    </View>
  );
}

let activeAudioPause: (() => void) | null = null;

function AttachmentAudioPlayer(props: {
  testID: string;
  src: () => string;
  name: () => string;
}) {
  const source = () => props.src();
  const playing = linkedSignal(() => {
    source();
    return false;
  });
  const loading = linkedSignal(() => {
    source();
    return false;
  });
  const buffering = linkedSignal(() => {
    source();
    return false;
  });
  const failed = linkedSignal(() => {
    source();
    return false;
  });
  const currentTime = linkedSignal(() => {
    source();
    return 0;
  });
  const duration = linkedSignal(() => {
    source();
    return 0;
  });
  const scrubbing = linkedSignal<number | null>(() => {
    source();
    return null;
  });
  let player: AudioPlayer | null = null;

  const pause = () => {
    const current = player;
    if (!current) return;
    if (activeAudioPause === pause) activeAudioPause = null;
    current.pause();
    playing.set(false);
  };

  effect(() => {
    const src = source();
    if (!src) return;
    let created: AudioPlayer;
    try {
      created = new AudioPlayer(src);
    } catch {
      untracked(() => failed.set(true));
      return;
    }
    player = created;
    const offs: (() => void)[] = [];
    offs.push(
      created.on("load", (info) => {
        if (player !== created) return;
        duration.set(Number.isFinite(info.duration) ? info.duration : 0);
      }),
    );
    offs.push(
      created.on("progress", (progress) => {
        if (player !== created) return;
        currentTime.set(progress.currentTime);
        if (Number.isFinite(progress.duration)) duration.set(progress.duration);
      }),
    );
    offs.push(
      created.on("buffer", (info) => {
        if (player === created) buffering.set(info.buffering);
      }),
    );
    offs.push(
      created.on("end", () => {
        if (player !== created) return;
        if (activeAudioPause === pause) activeAudioPause = null;
        playing.set(false);
        loading.set(false);
        currentTime.set(created.duration);
      }),
    );
    offs.push(
      created.on("error", () => {
        if (player !== created) return;
        if (activeAudioPause === pause) activeAudioPause = null;
        playing.set(false);
        loading.set(false);
        buffering.set(false);
        failed.set(true);
      }),
    );
    return () => {
      if (activeAudioPause === pause) activeAudioPause = null;
      for (const off of offs) off();
      if (player === created) player = null;
      created.dispose();
    };
  });

  effect(() => {
    if (lifecycle() !== "background") return;
    untracked(() => {
      if (playing()) pause();
    });
  });

  const seek = (value: number) => {
    const current = player;
    if (!current) return;
    const maximum = duration() > 0 ? duration() : value;
    const target = Math.max(0, Math.min(value, maximum));
    current.seek(target);
    currentTime.set(target);
  };

  const toggle = async () => {
    const current = player;
    if (!current || loading() || failed()) return;
    if (playing()) {
      pause();
      return;
    }
    loading.set(true);
    try {
      if (
        current.state === "ended" ||
        (duration() > 0 && current.currentTime >= duration())
      ) {
        current.seek(0);
        currentTime.set(0);
      }
      if (activeAudioPause && activeAudioPause !== pause) activeAudioPause();
      activeAudioPause = pause;
      await current.play();
      if (player === current) {
        loading.set(false);
        playing.set(true);
      }
    } catch {
      if (player === current) {
        if (activeAudioPause === pause) activeAudioPause = null;
        loading.set(false);
        playing.set(false);
        failed.set(true);
      }
    }
  };

  const shownTime = () => scrubbing() ?? currentTime();
  const maximum = () => (duration() > 0 ? duration() : 1);

  return (
    <View
      testID={props.testID}
      class="w-full max-w-[300px] gap-2 rounded-xl border border-border bg-card p-3"
    >
      <Text class="text-sm font-medium text-foreground line-clamp-1">
        {props.name()}
      </Text>
      <View class="flex-row items-center gap-2">
        <UiButton
          variant="primary"
          size="sm"
          testID={`${props.testID}-toggle`}
          onPress={() => void toggle()}
          disabled={failed()}
          accessibilityLabel={
            playing() ? t("chat.pauseAudio") : t("chat.playAudio")
          }
        >
          <Text class="text-xs font-semibold text-primary-foreground">
            {loading()
              ? "…"
              : playing()
                ? t("chat.pauseAudio")
                : t("chat.playAudio")}
          </Text>
        </UiButton>
        <View class="min-w-0 flex-1 gap-1">
          <Slider
            testID={`${props.testID}-seek`}
            value={Math.min(shownTime(), maximum())}
            min={0}
            max={maximum()}
            step={0.1}
            disabled={duration() <= 0 || failed()}
            accessibilityLabel={t("chat.seekAudio")}
            trackClass="h-5 justify-center"
            indicatorClass="h-1 rounded-full bg-secondary"
            rangeClass="rounded-full bg-primary"
            thumbClass="size-3 rounded-full bg-primary"
            onChange={(event) => {
              if (typeof event.value === "number") scrubbing.set(event.value);
            }}
            onChangeEnd={(event) => {
              if (typeof event.value !== "number") return;
              seek(event.value);
              scrubbing.set(null);
            }}
          />
          <View class="flex-row justify-between gap-2">
            <Text class="text-[10px] text-muted-foreground">
              {formatMediaTime(shownTime())}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {formatMediaTime(duration())}
            </Text>
          </View>
        </View>
      </View>
      <If when={buffering()}>
        <Text class="text-[10px] text-muted-foreground">
          {t("chat.audioBuffering")}
        </Text>
      </If>
      <If when={failed()}>
        <Text testID={`${props.testID}-error`} class="text-xs text-destructive">
          {t("chat.audioFailed")}
        </Text>
      </If>
    </View>
  );
}

function PdfDocumentView(props: {
  testID: string;
  bytes: () => Uint8Array;
  name: () => string;
  height?: number;
  onError?: () => void;
}) {
  const html = computed(() => pdfPreviewHtml(props.bytes()));
  return (
    <WebView
      testID={props.testID}
      html={html()}
      incognito
      style={{ width: "100%", height: props.height ?? 420 }}
      onError={() => props.onError?.()}
    />
  );
}

function PlainAttachmentViewer(props: { session: Session }) {
  const session = props.session;
  const attachment = () => session.plainAttachmentViewer();
  const name = () => attachment()?.file_name ?? t("chat.attachment");
  const kind = () => {
    const current = attachment();
    if (!current) return null;
    return mediaPreviewKind(current.content_type ?? "", current.file_name ?? "");
  };
  const bytes = linkedSignal<Uint8Array | null>(() => {
    attachment()?.id;
    return null;
  });
  const loading = linkedSignal(() => {
    attachment()?.id;
    return false;
  });
  const failure = linkedSignal<"download" | "too_large" | "render" | null>(() => {
    attachment()?.id;
    return null;
  });
  let generation = 0;
  let alive = true;
  let inFlight: AbortController | null = null;
  const cancelLoad = () => {
    inFlight?.abort();
    inFlight = null;
  };
  effect(() => () => {
    alive = false;
    cancelLoad();
  });
  const load = async (current: AttachmentDisplay) => {
    const token = ++generation;
    const attachmentId = current.id;
    if (!attachmentId) {
      failure.set("download");
      return;
    }
    if (Number(current.file_size ?? 0) > MAX_PDF_PREVIEW_BYTES) {
      failure.set("too_large");
      return;
    }
    cancelLoad();
    const controller = new AbortController();
    inFlight = controller;
    loading.set(true);
    failure.set(null);
    const result = await session.loadAttachmentBytes(
      attachmentId,
      MAX_PDF_PREVIEW_BYTES,
      controller.signal,
    );
    if (inFlight === controller) inFlight = null;
    if (
      !alive ||
      token !== generation ||
      attachment()?.id !== attachmentId
    ) {
      return;
    }
    loading.set(false);
    if (result.ok && result.bytes) {
      bytes.set(result.bytes);
      failure.set(null);
    } else {
      failure.set(result.code === "too_large" ? "too_large" : "download");
    }
  };
  effect(() => {
    const current = attachment();
    if (!current) {
      generation++;
      cancelLoad();
      return;
    }
    if (kind() !== "pdf") return;
    void Promise.resolve().then(() => {
      const latest = attachment();
      if (!alive || !latest || latest.id !== current.id) return;
      if (bytes() || loading() || failure()) return;
      void load(latest);
    });
  });
  return (
    <Sheet
      open={attachment() !== null}
      onOpenChange={({ open }) => {
        if (!open) {
          generation++;
          cancelLoad();
          session.closePlainAttachment();
        }
      }}
      accessibilityLabel={t("chat.attachment")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <If when={attachment() !== null}>
        <View class="gap-4">
          <View class="flex-row items-center justify-between gap-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-lg font-bold text-card-foreground line-clamp-1">
                {name()}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatBytes(attachment()?.file_size ?? 0)}
              </Text>
            </View>
            <UiButton
              variant="ghost"
              size="sm"
              testID="plain-attachment-close"
              onPress={() => {
                generation++;
                cancelLoad();
                session.closePlainAttachment();
              }}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={loading()}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentLoading")}
            </Text>
          </If>
          <If when={failure() !== null && !loading()}>
            <View class="gap-2">
              <Text testID="plain-attachment-error" class="text-sm text-destructive">
                {plainAttachmentFailureLabel(failure())}
              </Text>
              <If when={failure() !== "too_large"}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  testID="plain-attachment-retry"
                  onPress={() => {
                    const current = attachment();
                    if (current) void load(current);
                  }}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={bytes() !== null && kind() === "pdf" && failure() !== "render"}>
            <PdfDocumentView
              testID="plain-pdf-webview"
              bytes={() => bytes() ?? new Uint8Array()}
              name={name}
              height={440}
              onError={() => failure.set("render")}
            />
          </If>
          <If when={attachment()?.id !== undefined}>
            <UiButton
              variant="secondary"
              size="md"
              testID="plain-attachment-open"
              onPress={() => {
                const id = attachment()?.id;
                if (id) void session.openAttachment(id);
              }}
            >
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("chat.openAttachment")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
    </Sheet>
  );
}

function EncryptedFileCard(props: {
  info: () => EncryptedAttachmentInfo;
  view: () => ReturnType<typeof receivedAttachmentView>;
  onOpen?: () => void;
  failedMessage?: () => string | null;
  onRetry?: () => void;
}) {
  const interactive = () => !props.view().blocked && props.onOpen !== undefined;
  const failed = () => props.failedMessage ? props.failedMessage() : null;
  return (
    <View class="gap-1.5">
      <View
        testID={`encrypted-attachment-file-${props.info().attachment_id}`}
        onPress={interactive() ? props.onOpen : undefined}
        role={interactive() ? "button" : undefined}
        accessibilityLabel={
          interactive()
            ? `${t("chat.openAttachment")}: ${props.view().name}`
            : undefined
        }
        class="flex-row items-center gap-2 self-start rounded-xl border border-border bg-card px-3 py-2 active:opacity-80"
      >
        <View class="min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{props.view().name}</Text>
          <Text class="text-xs text-muted-foreground">
            {formatBytes(props.info().size)}
          </Text>
        </View>
      </View>
      <If when={props.view().blocked}>
        <Text class="text-xs text-muted-foreground">{t("chat.attachmentBlocked")}</Text>
      </If>
      <If when={failed() !== null}>
        <View class="gap-1.5">
          <Text class="text-xs text-destructive">{failed() ?? ""}</Text>
          <If when={props.onRetry !== undefined}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID={`encrypted-attachment-retry-${props.info().attachment_id}`}
              onPress={() => props.onRetry?.()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
    </View>
  );
}

function EncryptedAttachmentItem(props: {
  session: Session;
  info: () => EncryptedAttachmentInfo;
  serverSensitive: () => boolean;
}) {
  const session = props.session;
  const view = () => receivedAttachmentView(props.info());
  const sensitive = () => props.info().sensitive === true || props.serverSensitive();
  const revealed = linkedSignal(() => {
    props.info().attachment_id;
    return false;
  });
  const image = () => !view().blocked && isImagePreviewType(view().mimetype);
  const covered = () => sensitive() && !revealed();
  const initialBytes = session.encryptedAttachmentBytes(props.info());
  const bytes = signal<Uint8Array | null>(initialBytes);
  const imageFailed = signal(false);
  const failure = signal<EncryptedAttachmentLoadCode | null>(
    initialBytes ? null : session.encryptedAttachmentFailure(props.info()),
  );
  const state = signal<"idle" | "loading" | "ready" | "error">(
    initialBytes ? "ready" : failure() !== null ? "error" : "idle",
  );
  const url = linkedSignal<string | null>(() => {
    const data = bytes();
    if (!data) return null;
    return URL.createObjectURL(new Blob([data], { type: view().mimetype }));
  });
  effect(() => {
    const current = url();
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  });
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const runLoad = async (retry: boolean) => {
    if (!alive || state() === "loading") return;
    const info = props.info();
    state.set("loading");
    const result = await session.loadEncryptedAttachment(info, { retry });
    if (!alive) return;
    if (result.ok && result.bytes) {
      bytes.set(result.bytes);
      failure.set(null);
      imageFailed.set(false);
      state.set("ready");
    } else {
      failure.set(result.code ?? "decrypt");
      state.set("error");
    }
  };
  effect(() => {
    const current = props.info();
    const currentView = receivedAttachmentView(current);
    if (currentView.blocked || !isImagePreviewType(currentView.mimetype)) return;
    if ((current.sensitive === true || props.serverSensitive()) && !revealed()) return;
    if (state() !== "idle") return;
    void Promise.resolve().then(() => {
      if (!alive || state() !== "idle") return;
      void runLoad(false);
    });
  });
  const openViewer = () => session.openEncryptedAttachment(props.info());
  return (
    <View>
      <If when={covered()}>
        <View
          testID={`encrypted-sensitive-cover-${props.info().attachment_id}`}
          onPress={() => revealed.set(true)}
          role="button"
          accessibilityLabel={
            image() ? t("chat.sensitiveImage") : t("chat.sensitiveAttachment")
          }
          class="items-center justify-center gap-1 overflow-hidden rounded-xl border border-border bg-secondary active:opacity-80"
          style={{ width: 260, height: image() ? attachmentImageHeight(props.info()) : 96 }}
        >
          <Text class="text-sm font-medium text-secondary-foreground">
            {image() ? t("chat.sensitiveImage") : t("chat.sensitiveAttachment")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("chat.showSensitive")}</Text>
        </View>
      </If>
      <If when={!covered() && image()}>
        <View class="gap-1">
          <If when={state() === "ready" && url() !== null && !imageFailed()}>
            <View
              testID={`encrypted-attachment-image-${props.info().attachment_id}`}
              onPress={openViewer}
              role="imagebutton"
              accessibilityLabel={`${t("chat.openAttachment")}: ${view().name}`}
              class="overflow-hidden rounded-xl border border-border"
            >
              <Image
                src={url() ?? ""}
                onError={() => imageFailed.set(true)}
                style={{ width: 260, height: attachmentImageHeight(props.info()) }}
                accessibilityLabel={view().name}
              />
            </View>
          </If>
          <If when={state() === "ready" && imageFailed()}>
            <EncryptedFileCard
              info={props.info}
              view={view}
              failedMessage={() => t("chat.attachmentImageFailed")}
            />
          </If>
          <If when={state() === "loading" || state() === "idle"}>
            <View
              testID={`encrypted-attachment-loading-${props.info().attachment_id}`}
              class="items-center justify-center rounded-xl border border-border bg-secondary"
              style={{ width: 260, height: attachmentImageHeight(props.info()) }}
            >
              <Text class="text-xs text-muted-foreground">
                {t("chat.attachmentDecrypting")}
              </Text>
            </View>
          </If>
          <If when={state() === "error"}>
            <EncryptedFileCard
              info={props.info}
              view={view}
              failedMessage={() => attachmentFailureLabel(failure())}
              onRetry={() => void runLoad(true)}
            />
          </If>
          <If when={state() === "ready" && sensitive()}>
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              onPress={() => revealed.set(false)}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("chat.hideSensitive")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={!covered() && !image()}>
        <EncryptedFileCard
          info={props.info}
          view={view}
          onOpen={view().blocked ? undefined : openViewer}
        />
      </If>
    </View>
  );
}

function EncryptedMessageAttachments(props: {
  session: Session;
  item: () => Message;
  attachments: () => EncryptedAttachmentInfo[];
}) {
  const serverSensitive = () => {
    const ids = new Set<string>();
    for (const row of props.item().display_data.attachments ?? []) {
      if (row.id && row.is_sensitive) ids.add(row.id);
    }
    return ids;
  };
  return (
    <View class="flex-row flex-wrap gap-2 pt-1">
      <Each
        of={props.attachments()}
        key={(info) =>
          `${info.attachment_id}:${info.file.key.k}:${info.file.iv}`
        }
      >
        {(info) => (
          <EncryptedAttachmentItem
            session={props.session}
            info={info}
            serverSensitive={() => serverSensitive().has(info().attachment_id)}
          />
        )}
      </Each>
    </View>
  );
}

function EncryptedAttachmentViewer(props: { session: Session }) {
  const session = props.session;
  const info = () => session.encryptedAttachmentViewer();
  const bytes = linkedSignal<Uint8Array | null>(() => {
    const current = info();
    return current ? session.encryptedAttachmentBytes(current) : null;
  });
  const failure = linkedSignal<EncryptedAttachmentLoadCode | null>(() => {
    const current = info();
    if (!current) return null;
    const view = receivedAttachmentView(current);
    if (view.blocked) return "blocked";
    if (
      view.mimetype === "application/pdf" &&
      current.size > MAX_PDF_PREVIEW_BYTES
    ) {
      return "too_large";
    }
    if (session.encryptedAttachmentBytes(current)) return null;
    return session.encryptedAttachmentFailure(current);
  });
  const loading = linkedSignal(() => {
    info();
    return false;
  });
  const imageFailed = linkedSignal(() => {
    info();
    bytes();
    return false;
  });
  const pdfFailed = linkedSignal(() => {
    info();
    bytes();
    return false;
  });
  const url = linkedSignal<string | null>(() => {
    const data = bytes();
    const current = info();
    if (!data || !current) return null;
    const view = receivedAttachmentView(current);
    const media = mediaPreviewKind(view.mimetype, view.name);
    if (view.blocked || (media !== "image" && media !== "video" && media !== "audio")) {
      return null;
    }
    return URL.createObjectURL(new Blob([data], { type: view.mimetype }));
  });
  effect(() => {
    const current = url();
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  });
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async (current: EncryptedAttachmentInfo, retry: boolean) => {
    loading.set(true);
    failure.set(null);
    const result = await session.loadEncryptedAttachment(current, { retry });
    if (!alive || info() !== current) return;
    loading.set(false);
    if (result.ok && result.bytes) {
      bytes.set(result.bytes);
      failure.set(null);
      imageFailed.set(false);
      pdfFailed.set(false);
    } else {
      failure.set(result.code ?? "decrypt");
    }
  };
  effect(() => {
    const current = info();
    if (!current) return;
    if (bytes() || failure() || loading()) return;
    if (receivedAttachmentView(current).blocked) return;
    void Promise.resolve().then(() => {
      if (!alive || info() !== current) return;
      if (bytes() || failure() || loading()) return;
      void load(current, false);
    });
  });
  const previewText = linkedSignal<{ text: string; truncated: boolean } | null>(() => {
    const data = bytes();
    const current = info();
    if (!data || !current) return null;
    const view = receivedAttachmentView(current);
    if (!isTextPreviewType(view.mimetype, view.name)) return null;
    const truncated = data.byteLength > MAX_TEXT_PREVIEW_BYTES;
    const slice = truncated ? data.slice(0, MAX_TEXT_PREVIEW_BYTES) : data;
    try {
      return {
        text: new TextDecoder("utf-8", { fatal: false }).decode(slice),
        truncated,
      };
    } catch {
      return { text: "", truncated };
    }
  });
  const currentView = () => {
    const current = info();
    return current ? receivedAttachmentView(current) : null;
  };
  const kind = () => {
    const current = info();
    const view = currentView();
    if (!current || !view) return "none";
    if (view.blocked) return "blocked";
    const media = mediaPreviewKind(view.mimetype, view.name);
    if (media) return media;
    if (isTextPreviewType(view.mimetype, view.name)) return "text";
    return "other";
  };
  return (
    <Sheet
      open={info() !== null}
      onOpenChange={({ open }) => {
        if (!open) session.closeEncryptedAttachment();
      }}
      accessibilityLabel={t("chat.attachment")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <If when={info() !== null}>
        <View class="gap-4">
          <View class="flex-row items-center justify-between gap-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-lg font-bold text-card-foreground line-clamp-1">
                {currentView()?.name ?? t("chat.attachment")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatBytes(info()?.size ?? 0)}
              </Text>
            </View>
            <UiButton
              variant="ghost"
              size="sm"
              onPress={() => session.closeEncryptedAttachment()}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={failure() !== null && !loading()}>
            <View class="gap-2">
              <Text class="text-sm text-destructive">
                {attachmentFailureLabel(failure())}
              </Text>
              <If when={failure() !== "blocked" && failure() !== "too_large"}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  testID="encrypted-attachment-viewer-retry"
                  onPress={() => {
                    const current = info();
                    if (current) void load(current, true);
                  }}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={bytes() === null && failure() === null}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentDecrypting")}
            </Text>
          </If>
          <If
            when={
              bytes() !== null &&
              kind() === "image" &&
              url() !== null &&
              !imageFailed()
            }
          >
            <View class="items-center overflow-hidden rounded-xl border border-border">
              <Image
                src={url() ?? ""}
                onError={() => imageFailed.set(true)}
                style={{
                  width: 300,
                  height: info()
                    ? attachmentPreviewHeight(info()!, 300, 160, 420)
                    : 240,
                }}
                accessibilityLabel={currentView()?.name ?? t("chat.attachment")}
              />
            </View>
          </If>
          <If when={bytes() !== null && kind() === "image" && imageFailed()}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentImageFailed")}
            </Text>
          </If>
          <If when={bytes() !== null && kind() === "video" && url() !== null}>
            <AttachmentVideoPlayer
              testID="encrypted-attachment-video"
              src={() => url() ?? ""}
              name={() => currentView()?.name ?? t("chat.attachment")}
              width={300}
              height={190}
            />
          </If>
          <If when={bytes() !== null && kind() === "audio" && url() !== null}>
            <AttachmentAudioPlayer
              testID="encrypted-attachment-audio"
              src={() => url() ?? ""}
              name={() => currentView()?.name ?? t("chat.attachment")}
            />
          </If>
          <If when={bytes() !== null && kind() === "pdf" && !pdfFailed()}>
            <PdfDocumentView
              testID="encrypted-pdf-webview"
              bytes={() => bytes() ?? new Uint8Array()}
              name={() => currentView()?.name ?? t("chat.attachment")}
              height={440}
              onError={() => pdfFailed.set(true)}
            />
          </If>
          <If when={bytes() !== null && kind() === "pdf" && pdfFailed()}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentPreviewUnavailable")}
            </Text>
          </If>
          <If when={bytes() !== null && kind() === "text" && previewText() !== null}>
            <Scroll style={{ maxHeight: sheetScrollMaxHeight(420) }} contentClass="gap-2">
              <Text class="text-sm text-card-foreground">
                {previewText()?.text ?? ""}
              </Text>
              <If when={previewText()?.truncated === true}>
                <Text class="text-xs text-muted-foreground">
                  {t("chat.attachmentPreviewTruncated")}
                </Text>
              </If>
            </Scroll>
          </If>
          <If when={bytes() !== null && kind() === "other"}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentPreviewUnavailable")}
            </Text>
          </If>
          <If when={kind() === "blocked"}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.attachmentBlocked")}
            </Text>
          </If>
        </View>
      </If>
    </Sheet>
  );
}

function AttachmentView(props: {
  attachment: () => AttachmentDisplay;
  session: Session;
}) {
  const session = props.session;
  const revealed = signal(false);
  const kind = () =>
    mediaPreviewKind(
      props.attachment().content_type ?? "",
      props.attachment().file_name ?? "",
    );
  const id = () => props.attachment().id;
  const url = () => {
    const currentId = id();
    return currentId ? session.attachmentUrl(currentId) : null;
  };
  const previewable = () =>
    !isTerminal &&
    kind() !== null &&
    id() !== undefined &&
    (kind() === "pdf" || url() !== null);
  const image = () => kind() === "image" && previewable();
  const video = () => kind() === "video" && previewable();
  const audio = () => kind() === "audio" && previewable();
  const pdf = () => kind() === "pdf" && previewable();
  const sensitive = () => props.attachment().is_sensitive === true;
  const covered = () => previewable() && sensitive() && !revealed();
  const blurhash = () => blurhashDataUrl(props.attachment().blurhash);
  const coverIsVisual = () => image() || video();
  const coverLabel = () =>
    coverIsVisual() ? t("chat.sensitiveImage") : t("chat.sensitiveAttachment");
  const open = () => {
    const currentId = id();
    if (currentId) void session.openAttachment(currentId);
  };
  const openPreview = () => {
    if (pdf()) session.openPlainAttachment(props.attachment());
  };
  return (
    <View>
      <If when={covered()}>
        <View
          testID="sensitive-cover"
          onPress={() => revealed.set(true)}
          role="button"
          accessibilityLabel={coverLabel()}
          class={
            blurhash() !== null
              ? "relative items-center justify-center overflow-hidden rounded-xl border border-border active:opacity-80"
              : "items-center justify-center gap-1 overflow-hidden rounded-xl border border-border bg-secondary active:opacity-80"
          }
          style={{
            width: 260,
            height: image() ? attachmentImageHeight(props.attachment()) : 96,
            position: "relative",
          }}
        >
          <If when={blurhash() !== null}>
            <Image
              testID={`attachment-blurhash-${id() ?? ""}`}
              src={blurhash() ?? undefined}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100%",
                height: "100%",
                objectFit: "fill",
                pointerEvents: "none",
              }}
            />
            <View class="items-center justify-center gap-0.5 rounded-lg bg-background/85 px-3 py-1.5">
              <Text class="text-sm font-medium text-foreground">
                {coverLabel()}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("chat.showSensitive")}
              </Text>
            </View>
          </If>
          <If when={blurhash() === null}>
            <Text class="text-sm font-medium text-secondary-foreground">
              {coverLabel()}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("chat.showSensitive")}
            </Text>
          </If>
        </View>
      </If>
      <If when={image() && !covered()}>
        <View class="gap-1">
          <View
            testID={`attachment-image-${id() ?? ""}`}
            onPress={open}
            role="imagebutton"
            accessibilityLabel={
              props.attachment().file_name
                ? `${t("chat.openAttachment")}: ${props.attachment().file_name}`
                : t("chat.openAttachment")
            }
            class="overflow-hidden rounded-xl border border-border"
          >
            <Image
              src={url() ?? ""}
              placeholder={blurhash() ?? undefined}
              style={{ width: 260, height: attachmentImageHeight(props.attachment()) }}
              accessibilityLabel={props.attachment().file_name ?? t("chat.attachment")}
            />
          </View>
          <If when={sensitive()}>
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              testID="sensitive-hide"
              onPress={() => revealed.set(false)}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("chat.hideSensitive")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={video() && !covered()}>
        <View class="gap-1">
          <AttachmentVideoPlayer
            testID={`attachment-video-${id() ?? ""}`}
            src={() => url() ?? ""}
            name={() => props.attachment().file_name ?? t("chat.attachment")}
          />
          <If when={sensitive()}>
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              testID="sensitive-hide"
              onPress={() => revealed.set(false)}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("chat.hideSensitive")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={audio() && !covered()}>
        <View class="gap-1">
          <AttachmentAudioPlayer
            testID={`attachment-audio-${id() ?? ""}`}
            src={() => url() ?? ""}
            name={() => props.attachment().file_name ?? t("chat.attachment")}
          />
          <If when={sensitive()}>
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              testID="sensitive-hide"
              onPress={() => revealed.set(false)}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("chat.hideSensitive")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={pdf() && !covered()}>
        <View class="gap-1">
          <View
            testID={`attachment-pdf-${id() ?? ""}`}
            class="flex-row items-center gap-2 self-start rounded-xl border border-border bg-card px-3 py-2"
          >
            <View class="min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-foreground">
                {props.attachment().file_name ?? t("chat.attachment")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatBytes(props.attachment().file_size ?? 0)}
              </Text>
            </View>
            <UiButton
              variant="secondary"
              size="sm"
              testID={`attachment-pdf-preview-${id() ?? ""}`}
              onPress={openPreview}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("chat.previewAttachment")}
              </Text>
            </UiButton>
          </View>
          <If when={sensitive()}>
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              testID="sensitive-hide"
              onPress={() => revealed.set(false)}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("chat.hideSensitive")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={!covered() && !image() && !video() && !audio() && !pdf()}>
        <View
          onPress={open}
          role="button"
          class="flex-row items-center gap-2 self-start rounded-xl border border-border bg-card px-3 py-2 active:opacity-80"
        >
          <Text class="text-sm font-medium text-foreground">
            {props.attachment().file_name ?? t("chat.attachment")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {formatBytes(props.attachment().file_size ?? 0)}
          </Text>
        </View>
      </If>
    </View>
  );
}

function EditedIndicator(props: {
  messageId: string;
  at: () => string;
  inThread?: boolean;
}) {
  return (
    <Text
      testID={`edited-${props.messageId}${props.inThread ? "-thread" : ""}`}
      accessibilityLabel={t("chat.edited")}
      class="text-xs text-muted-foreground"
    >
      {t("chat.edited")} · {formatTimestamp(props.at())}
    </Text>
  );
}

function MessageRow(props: {
  item: () => Message;
  session: Session;
  inThread?: boolean;
  onEdit?: (message: Message) => void;
  mark?: () => EncryptionMark | null;
  highlightNonce?: () => number | null;
}) {
  const session = props.session;
  const highlightValue = createAnimatedValue(0);
  effect(() => {
    const nonce = props.highlightNonce?.() ?? null;
    if (nonce === null) {
      highlightValue.set(0);
      return;
    }
    highlightValue.set(0);
    const keyframes = reduceMotion()
      ? [
          { offset: 0, value: 1 },
          { offset: 0.8, value: 1 },
          { offset: 1, value: 0 },
        ]
      : [
          { offset: 0, value: 1 },
          { offset: 0.033, value: 0.15 },
          { offset: 0.067, value: 1 },
          { offset: 0.1, value: 0.15 },
          { offset: 0.133, value: 1 },
          { offset: 0.167, value: 0.15 },
          { offset: 0.2, value: 1 },
          { offset: 0.8, value: 1 },
          { offset: 1, value: 0 },
        ];
    const animation = Animated.keyframes(highlightValue, {
      keyframes,
      duration: 2500,
      easing: "linear",
    });
    void animation.start();
    return () => animation.stop();
  });
  const showReactions = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionOpen = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionTab = linkedSignal<"emoji" | "kitchen">(() => {
    props.item().id;
    return "emoji";
  });
  const translation = linkedSignal<{
    status: "idle" | "loading" | "done" | "error";
    text: string;
    error: string;
  }>(() => {
    props.item().id;
    props.item().updated_at;
    return { status: "idle", text: "", error: "" };
  });
  const translationVisible = signal(false);
  const decrypted = () => session.decryptedMessage(props.item().id);
  const encryptedAttachments = (): EncryptedAttachmentInfo[] => {
    const message = props.item();
    if (message.optimistic_text !== undefined) {
      return message.optimistic_attachments ?? [];
    }
    if (!messageIsEncrypted(message)) return [];
    const result = session.decryptedMessage(message.id);
    return result?.status === "decrypted" ? result.attachments ?? [] : [];
  };
  const activeEncrypted = () => {
    const id = session.activeChannelId();
    const channel = id ? session.channels().find((item) => item.id === id) : undefined;
    return session.isChannelEncrypted(channel);
  };
  const canTranslate = () => {
    const currentMe = session.me();
    const message = props.item();
    return (
      session.translationEnabled() &&
      currentMe !== null &&
      message.user_id !== currentMe.id &&
      message.content.trim() !== "" &&
      !message.ciphertext &&
      message.epoch === null &&
      message.pending === undefined &&
      !activeEncrypted()
    );
  };
  const translationTarget = (): "ja" | "en" => {
    const current = locale().toLowerCase();
    return current.startsWith("ja") ? "ja" : "en";
  };
  const translate = async () => {
    const state = translation();
    if (state.status === "loading") return;
    if (state.status === "done") {
      translationVisible.update((value) => !value);
      return;
    }
    const message = props.item();
    translation.set({ status: "loading", text: "", error: "" });
    translationVisible.set(true);
    const result = await session.translateMessage(
      message.id,
      message.updated_at ?? message.created_at,
      translationTarget(),
    );
    if (!result.ok || !result.text) {
      let text = t("translation.errors.failed");
      if (result.code === "E2EE_TRANSLATION_UNAVAILABLE") {
        text = t("translation.errors.encrypted");
      } else if (result.code === "TRANSLATION_TEXT_TOO_LONG") {
        text = t("translation.errors.tooLong");
      } else if (result.status === 429) {
        text = t("translation.errors.busy");
      } else if (result.status === 503) {
        text = t("translation.errors.unavailable");
      }
      translation.set({ status: "error", text: "", error: text });
      return;
    }
    translation.set({ status: "done", text: result.text, error: "" });
    translationVisible.set(true);
  };
  const translationLabel = () => {
    const state = translation();
    if (state.status === "loading") return t("translation.translating");
    if (state.status === "done") {
      return translationVisible()
        ? t("translation.showOriginal")
        : t("translation.showTranslation");
    }
    return t("translation.translateMessage");
  };
  const bodyText = (message: Message) => {
    if (message.optimistic_text !== undefined) {
      return message.optimistic_text;
    }
    if (messageIsEncrypted(message)) {
      const result = session.decryptedMessage(message.id);
      return result?.status === "decrypted" ? result.body ?? "" : "";
    }
    if (message.content.trim() !== "") return message.content;
    if ((message.display_data.attachments ?? []).length > 0) return "";
    return t("chat.unavailable");
  };
  const replyLabel = (message: Message) => {
    const count = message.display_data.reply_count ?? 0;
    return count > 0 ? t("chat.replies", { count }) : t("chat.reply");
  };
  const canManage = (message: Message) => {
    const currentMe = session.me();
    return (
      currentMe !== null &&
      message.user_id === currentMe.id &&
      message.pending === undefined
    );
  };
  const canEdit = (message: Message) => {
    if (!canManage(message)) return false;
    const channel = session.channels().find((item) => item.id === message.channel_id);
    if (!session.isChannelEncrypted(channel)) return true;
    if (message.optimistic_text !== undefined) return true;
    if (!messageIsEncrypted(message)) return false;
    const result = session.decryptedMessage(message.id);
    return result?.status === "decrypted";
  };
  const isEdited = () => {
    const message = props.item();
    return (
      message.pending === undefined &&
      !message.deleted_at &&
      message.updated_at !== null &&
      message.updated_at !== ""
    );
  };
  const confirmDelete = async () => {
    const messageId = props.item().id;
    const result = await showConfirm({
      title: t("chat.deleteConfirmTitle"),
      description: t("chat.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("chat.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (result.action === "delete") {
      void session.deleteMessage(messageId);
    }
  };
  return (
    <View>
      <If when={props.mark?.() === "divider"}>
        <View
          testID={`encryption-divider-${props.item().id}${props.inThread ? "-thread" : ""}`}
          class="flex-row items-center gap-2 px-4 py-2"
        >
          <View class="h-[1px] flex-1 bg-border" />
          <Text class="text-xs font-medium text-muted-foreground">
            {t("e2ee.legacy.divider")}
          </Text>
          <View class="h-[1px] flex-1 bg-border" />
        </View>
      </If>
      <View
        testID={`message-${props.item().id}${props.inThread ? "-thread" : ""}`}
        class="flex-row gap-3 px-3 py-2"
        style={{ position: "relative" }}
      >
      <View
        testID={`message-highlight-${props.item().id}${props.inThread ? "-thread" : ""}`}
        class="absolute bg-primary/20"
        style={{
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          opacity: highlightValue,
          pointerEvents: "none",
        }}
      />
      <View
        class="absolute bg-primary"
        style={{
          top: 0,
          left: 0,
          bottom: 0,
          width: 4,
          opacity: highlightValue,
          pointerEvents: "none",
        }}
      />
      <Avatar
        class="size-9 rounded-full"
        name={session.authorName(props.item())}
        src={session.authorAvatar(props.item())}
        fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
      />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-baseline gap-2">
          <Text class="text-sm font-semibold text-foreground">
            {session.authorName(props.item())}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {formatTimestamp(props.item().created_at)}
          </Text>
          <If when={props.item().pending === "sending"}>
            <Text class="text-xs text-muted-foreground">{t("chat.sending")}</Text>
          </If>
        </View>
        <If when={props.mark?.() === "unencrypted"}>
          <View
            testID={`unencrypted-badge-${props.item().id}${props.inThread ? "-thread" : ""}`}
            accessibilityLabel={t("e2ee.legacy.unencryptedBadgeHelp")}
            class="flex-row items-center self-start rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5"
          >
            <Text class="text-xs font-medium text-destructive">
              {t("e2ee.legacy.unencryptedBadge")}
            </Text>
          </View>
        </If>
        <If when={messageIsEncrypted(props.item())}>
          <View class="gap-1">
            <If
              when={
                decrypted()?.status === "decrypted" ||
                props.item().optimistic_text !== undefined
              }
            >
              <MfmContent
                content={() => bodyText(props.item())}
                session={session}
                emojis={() => props.item().display_data.emojis}
              />
              <If when={props.item().optimistic_text === undefined}>
                <LinkPreviews
                  content={() => bodyText(props.item())}
                  session={session}
                  manualExternal
                />
              </If>
              <If
                when={
                  props.item().optimistic_text === undefined &&
                  (decrypted()?.sender === "unverified" ||
                    decrypted()?.sender === "unauthenticated")
                }
              >
                <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
                  <Text class="rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                    {decrypted()?.sender === "unauthenticated"
                      ? t("e2ee.sender.unauthenticated")
                      : t("e2ee.sender.unverified")}
                  </Text>
                </View>
              </If>
              <If
                when={
                  props.item().optimistic_text === undefined &&
                  (decrypted()?.revision?.status === "stale" ||
                    decrypted()?.revision?.status === "conflict")
                }
              >
                <Text class="text-xs font-medium text-destructive">
                  {decrypted()?.revision?.status === "stale"
                    ? t("e2ee.revision.stale")
                    : t("e2ee.revision.conflict")}
                </Text>
              </If>
            </If>
            <If
              when={
                decrypted()?.status !== "decrypted" &&
                props.item().optimistic_text === undefined
              }
            >
              <Text class="text-sm italic text-muted-foreground">
                {decrypted()
                  ? undecryptableLabel(decrypted()?.reason)
                  : t("e2ee.undecryptable.loading")}
              </Text>
            </If>
          </View>
        </If>
        <If when={!messageIsEncrypted(props.item())}>
          <If when={props.item().content.trim() !== ""}>
            <MfmContent
              content={() => props.item().content}
              session={session}
              emojis={() => props.item().display_data.emojis}
            />
            <LinkPreviews content={() => props.item().content} session={session} />
          </If>
          <If when={props.item().content.trim() === "" && bodyText(props.item()) !== ""}>
            <Text class="text-base leading-relaxed text-foreground">
              {bodyText(props.item())}
            </Text>
          </If>
        </If>
        <If when={isEdited()}>
          <EditedIndicator
            messageId={props.item().id}
            at={() => props.item().updated_at ?? ""}
            inThread={props.inThread}
          />
        </If>
        <If when={translation().status === "error"}>
          <Text class="text-xs text-destructive">{translation().error}</Text>
        </If>
        <If
          when={
            translation().status === "done" &&
            translationVisible() &&
            translation().text !== ""
          }
        >
          <View
            testID={`translation-${props.item().id}${props.inThread ? "-thread" : ""}`}
            class="gap-1 rounded-xl border border-border bg-secondary/40 p-2.5"
          >
            <Text class="text-base leading-relaxed text-foreground">
              {translation().text}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("translation.attribution")}
            </Text>
          </View>
        </If>
        <If
          when={
            !messageIsEncrypted(props.item()) &&
            (props.item().display_data.attachments ?? []).length > 0
          }
        >
          <View class="flex-row flex-wrap gap-2 pt-1">
            <Each
              of={props.item().display_data.attachments ?? []}
              key={(attachment, index) => attachment.id ?? `${attachment.file_name ?? "file"}:${index}`}
            >
              {(attachment) => (
                <AttachmentView attachment={attachment} session={session} />
              )}
            </Each>
          </View>
        </If>
        <If when={encryptedAttachments().length > 0}>
          <EncryptedMessageAttachments
            session={session}
            item={props.item}
            attachments={encryptedAttachments}
          />
        </If>
        <If when={reactionGroups(props.item(), session).length > 0}>
          <View class="flex-row flex-wrap gap-1.5 pt-1">
            <Each of={reactionGroups(props.item(), session)} key={(group) => group.emoji}>
              {(group) => (
                <View
                  onPress={() => void session.toggleReaction(props.item().id, group().emoji)}
                  role="button"
                  accessibilityLabel={`${group().emoji} ${group().count}`}
                  class={
                    group().mine
                      ? "flex-row items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 active:opacity-70"
                      : "flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 active:opacity-70"
                  }
                >
                  <ReactionEmojiView
                    emoji={group().emoji}
                    session={session}
                    emojis={() => props.item().display_data.emojis}
                  />
                  <Text class="text-xs font-medium text-foreground">{group().count}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
        <If
          when={
            props.item().pending === "unconfirmed" ||
            props.item().pending === "failed"
          }
        >
          <View class="gap-1 pt-0.5">
            <Text
              testID={`pending-unconfirmed-${props.item().id}${props.inThread ? "-thread" : ""}`}
              class="text-xs text-muted-foreground"
            >
              {t("chat.sendUnconfirmed")}
            </Text>
            <View class="flex-row flex-wrap items-center gap-1">
              <If when={props.item().pending === "failed"}>
                <UiButton
                  variant="ghost"
                  size="sm"
                  testID={`pending-restore-${props.item().id}${props.inThread ? "-thread" : ""}`}
                  onPress={() => void session.recoverPendingSend(props.item().id)}
                >
                  <Text class="text-xs font-medium text-primary">
                    {t("chat.restoreDraft")}
                  </Text>
                </UiButton>
              </If>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`pending-recheck-${props.item().id}${props.inThread ? "-thread" : ""}`}
                onPress={() => session.recheckPendingSends()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("chat.recheckDelivery")}
                </Text>
              </UiButton>
            </View>
          </View>
        </If>
        <If when={props.item().pending === undefined}>
        <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
          <If when={!props.inThread}>
            <UiButton
              variant="ghost"
              size="sm"
              onPress={() => session.openThread(props.item().id)}
              accessibilityLabel={replyLabel(props.item())}
            >
              <Text class="text-xs font-medium text-primary">{replyLabel(props.item())}</Text>
            </UiButton>
          </If>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => showReactions.update((open) => !open)}
            accessibilityLabel={t("chat.react")}
          >
            <Text class="text-xs font-medium text-muted-foreground">{t("chat.react")}</Text>
          </UiButton>
          <If when={canTranslate()}>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`translate-${props.item().id}${props.inThread ? "-thread" : ""}`}
              onPress={() => void translate()}
              disabled={translation().status === "loading"}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {translationLabel()}
              </Text>
            </UiButton>
          </If>
          <If when={canManage(props.item())}>
            <If when={canEdit(props.item())}>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => props.onEdit?.(props.item())}
              >
                <Text class="text-xs font-medium text-muted-foreground">{t("chat.edit")}</Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              onPress={() => void confirmDelete()}
            >
              <Text class="text-xs font-medium text-destructive">{t("chat.delete")}</Text>
            </UiButton>
          </If>
        </View>
        <If when={showReactions()}>
          <View class="flex-row flex-wrap items-center gap-1 rounded-xl bg-secondary/60 p-1">
            <Each of={QUICK_REACTIONS} key={(emoji) => emoji}>
              {(emoji) => (
                <UiButton
                  variant="ghost"
                  size="icon"
                  onPress={() => {
                    void session.toggleReaction(props.item().id, emoji());
                    showReactions.set(false);
                  }}
                  accessibilityLabel={emoji()}
                >
                  <Text class="text-lg">{emoji()}</Text>
                </UiButton>
              )}
            </Each>
            <UiButton
              variant="secondary"
              size="sm"
              testID={`message-reaction-more-${props.item().id}`}
              onPress={() => {
                showReactions.set(false);
                reactionTab.set("emoji");
                reactionOpen.set(true);
              }}
              accessibilityLabel={t("chat.moreReactions")}
            >
              <Text class="text-xs font-medium text-foreground">
                {t("chat.moreReactions")}
              </Text>
            </UiButton>
          </View>
        </If>
        </If>
      </View>
      </View>
      <ReactionPickerSheet
        session={session}
        open={reactionOpen}
        tab={reactionTab}
        title={t("chat.react")}
        testIDPrefix={`message-react-${props.item().id}`}
        onPick={(value) => {
          void session.toggleReaction(props.item().id, value);
        }}
      />
    </View>
  );
}

function noteValidationErrorText(error: NoteValidationError): string {
  switch (error) {
    case "titleRequired":
      return t("notes.errorTitleRequired");
    case "titleTooLong":
      return t("notes.errorTitleTooLong");
    case "contentTooLong":
      return t("notes.errorContentTooLong");
    case "nulNotAllowed":
      return t("notes.errorNulNotAllowed");
  }
}

function noteFailureText(
  result: {
    error?: string;
    status?: number;
    code?: string;
  },
  kind: "load" | "save" | "delete" | "create",
): string {
  if (result.status === 403) return t("notes.errorForbidden");
  if (result.status === 404) return t("notes.errorNotFound");
  if (result.status === 409) {
    return kind === "create" ? t("notes.errorCapacityExceeded") : t("notes.errorConflict");
  }
  if (result.status === undefined || result.status === 408 || result.status >= 500) {
    return t("notes.errorNetwork");
  }
  if (kind === "load") return t("notes.loadError");
  if (kind === "delete") return t("notes.deleteError");
  if (kind === "save") return t("notes.saveError");
  return result.error ?? t("notes.errorUnknown");
}

function ZeeeNotesPicker(props: {
  session: Session;
  channelId: () => string | null;
  onImported: (note: ChannelNote) => void;
}) {
  const session = props.session;
  const query = signal("");
  const catalogue = signal<ZeeeCatalogue | null>(null);
  const selectedId = signal("");
  const loading = signal(true);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const account = signal<"connect" | "reconnect" | "unknown" | null>(null);
  const revocationWarning = signal(false);
  let alive = true;
  let loadSeq = 0;
  let loadAbort: AbortController | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const pages = () => catalogue()?.pages ?? [];
  const canImport = () => {
    const selected = selectedId();
    return selected !== "" && pages().some((page) => page.id === selected && !page.linked);
  };

  const cancelLoad = () => {
    loadSeq += 1;
    loadAbort?.abort();
    loadAbort = null;
  };

  const load = async (cursor?: string) => {
    const channelId = props.channelId();
    if (!alive || !channelId || busy()) return;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    const seq = ++loadSeq;
    if (!cursor) selectedId.set("");
    loading.set(true);
    error.set(null);
    const result = await session.listZeeeNotes(
      channelId,
      query().trim(),
      cursor ?? null,
      controller.signal,
    );
    if (!alive || seq !== loadSeq || controller.signal.aborted) return;
    loading.set(false);
    if (result.ok && result.catalogue) {
      account.set(null);
      revocationWarning.set(false);
      if (cursor) {
        const previous = catalogue();
        const existing = previous?.pages ?? [];
        const seen = new Set(existing.map((page) => page.id));
        catalogue.set({
          pages: [
            ...existing,
            ...result.catalogue.pages.filter((page) => !seen.has(page.id)),
          ],
          cursor: result.catalogue.cursor,
        });
      } else {
        catalogue.set(result.catalogue);
      }
      return;
    }
    const transient =
      result.status === undefined || result.status >= 500 || result.status === 429;
    if (cursor && transient) {
      error.set(t("notes.zeeeUnavailable"));
      return;
    }
    catalogue.set(null);
    selectedId.set("");
    if (result.code === "ZEEE_ACCOUNT_REQUIRED") {
      account.set(result.connected === true ? "reconnect" : "connect");
    } else {
      account.set(null);
      error.set(t("notes.zeeeUnavailable"));
    }
  };

  const markLinked = (pageId: string, linked: boolean) => {
    const current = catalogue();
    if (!current) return;
    catalogue.set({
      ...current,
      pages: current.pages.map((page) =>
        page.id === pageId ? { ...page, linked } : page,
      ),
    });
  };

  const removePage = (pageId: string) => {
    const current = catalogue();
    if (!current) return;
    catalogue.set({
      ...current,
      pages: current.pages.filter((page) => page.id !== pageId),
    });
  };

  const sayDisconnect = async () => {
    if (busy()) return;
    const dialog = await showConfirm({
      title: t("notes.zeeeDisconnect"),
      description: t("notes.zeeeDisconnectHelp"),
      actions: [
        { id: "disconnect", label: t("notes.zeeeDisconnect"), role: "destructive" },
        { id: "cancel", label: t("notes.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "disconnect") return;
    await changeConnection(false);
  };

  const changeConnection = async (connect: boolean) => {
    const channelId = props.channelId();
    if (busy() || (connect && !channelId)) return;
    busy.set(true);
    error.set(null);
    if (connect) {
      const result = await session.startZeeeOAuth(channelId!);
      if (!alive) return;
      busy.set(false);
      if (result.ok && result.authorizeUrl) {
        void openUrl(result.authorizeUrl).catch(() => {
          error.set(t("notes.zeeeUnavailable"));
        });
      } else {
        error.set(t("notes.zeeeUnavailable"));
      }
      return;
    }
    const outcome = await session.disconnectZeee();
    if (!alive) return;
    busy.set(false);
    if (!outcome.ok) {
      error.set(t("notes.zeeeUnavailable"));
      return;
    }
    catalogue.set(null);
    selectedId.set("");
    revocationWarning.set(outcome.revocationConfirmed !== true);
    if (outcome.statusUnknown) {
      account.set("unknown");
    } else if (outcome.reconnected) {
      account.set(null);
      void load();
    } else {
      account.set("connect");
    }
  };

  const importSelected = async () => {
    const channelId = props.channelId();
    const pageId = selectedId();
    if (!alive || !channelId || !canImport() || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.importZeeeNote(channelId, pageId);
    if (!alive) return;
    busy.set(false);
    if (result.ok && result.note) {
      catalogue.set(null);
      selectedId.set("");
      props.onImported(result.note);
      return;
    }
    if (result.code === "ZEEE_ACCOUNT_REQUIRED") {
      account.set(result.connected === true ? "reconnect" : "connect");
      catalogue.set(null);
      selectedId.set("");
      return;
    }
    if (result.code === "ZEEE_ALREADY_LINKED") {
      markLinked(pageId, true);
      selectedId.set("");
      error.set(t("notes.zeeeDuplicate"));
      return;
    }
    if (result.status === 404) {
      removePage(pageId);
      selectedId.set("");
      error.set(t("notes.zeeeMissing"));
      return;
    }
    if (result.status === 409) error.set(t("notes.errorCapacityExceeded"));
    else if (result.status === 403) error.set(t("notes.errorForbidden"));
    else if (result.status === 400) error.set(t("notes.zeeeLimit"));
    else error.set(t("notes.zeeeUnavailable"));
  };

  effect(() => {
    alive = true;
    return () => {
      alive = false;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelLoad();
    };
  });

  let refreshedMe = false;
  effect(() => {
    if (refreshedMe) return;
    refreshedMe = true;
    void session.refreshMe();
  });

  effect(() => {
    const text = query();
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(
      () => {
        debounceTimer = null;
        if (alive) void load();
      },
      text ? 300 : 0,
    );
    return () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelLoad();
    };
  });

  let previousLifecycle = lifecycle();
  effect(() => {
    const state = lifecycle();
    if (state === "active" && previousLifecycle !== "active" && !busy()) {
      previousLifecycle = state;
      void session.refreshMe().then(() => {
        if (!alive) return;
        selectedId.set("");
        catalogue.set(null);
        revocationWarning.set(false);
        error.set(null);
        void load();
      });
      return;
    }
    previousLifecycle = state;
  });

  return (
    <View class="gap-3">
      <Text class="text-xs text-muted-foreground">{t("notes.zeeeHelp")}</Text>
      <If when={account() === "unknown"}>
        <Text class="text-sm text-muted-foreground">
          {t("notes.zeeeStatusUnknown")}
        </Text>
      </If>
      <If when={account() !== null && account() !== "unknown"}>
        <Text class="text-sm text-muted-foreground">{t("notes.zeeeAccount")}</Text>
      </If>
      <If when={account() !== null}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID="zeee-open"
          onPress={() =>
            openExternalUrl("https://zeee.zli.works", session)
          }
        >
          <Text class="text-xs font-medium text-primary">{t("notes.zeeeOpen")}</Text>
        </UiButton>
      </If>
      <If when={account() === null}>
        <TextField
          testID="zeee-query"
          value={query()}
          placeholder={t("notes.zeeeSearch")}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={120}
          disabled={busy()}
          onChange={(event) => {
            loadAbort?.abort();
            query.set(event.value);
            catalogue.set(null);
            selectedId.set("");
            error.set(null);
            loading.set(true);
          }}
        />
        <If when={loading()}>
          <Text class="text-sm text-muted-foreground">{t("notes.zeeeLoading")}</Text>
        </If>
        <If when={!loading() && catalogue() !== null && pages().length === 0}>
          <Text class="text-sm text-muted-foreground">{t("notes.zeeeEmpty")}</Text>
        </If>
        <Each of={pages()} key={(page) => page.id}>
          {(page) => (
            <Button
              testID={`zeee-page-${page().id}`}
              disabled={busy() || page().linked}
              onPress={() => {
                selectedId.set(page().id);
                error.set(null);
              }}
              accessibilityState={{ selected: selectedId() === page().id }}
              class={
                selectedId() === page().id
                  ? "flex-row items-center gap-3 rounded-xl border border-primary bg-primary/10 px-3 py-2 active:opacity-80 disabled:opacity-50"
                  : "flex-row items-center gap-3 rounded-xl border border-border bg-background px-3 py-2 active:bg-accent disabled:opacity-50"
              }
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground line-clamp-2">
                  {page().title}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("notes.zeeeAuthor", { author: page().author })}
                </Text>
              </View>
              <If when={page().linked}>
                <Text class="text-xs text-muted-foreground">
                  {t("notes.zeeeAlready")}
                </Text>
              </If>
              <If when={!page().linked && selectedId() === page().id}>
                <Text class="text-base text-primary">✓</Text>
              </If>
            </Button>
          )}
        </Each>
        <If when={(catalogue()?.cursor ?? null) !== null}>
          <UiButton
            variant="ghost"
            size="sm"
            class="self-start"
            testID="zeee-load-more"
            disabled={busy() || loading()}
            onPress={() => {
              const cursor = catalogue()?.cursor;
              if (cursor) void load(cursor);
            }}
          >
            <Text class="text-xs font-medium text-primary">{t("notes.loadMore")}</Text>
          </UiButton>
        </If>
        <If when={!loading() && pages().length > 0}>
          <Text class="text-xs text-muted-foreground">
            {t("notes.zeeeShown", { count: pages().length })}
          </Text>
        </If>
      </If>
      <If when={loading() || (account() !== null && busy() && account() !== "unknown")}>
        <Text class="text-sm text-muted-foreground">{t("notes.zeeeLoading")}</Text>
      </If>
      <If when={revocationWarning()}>
        <View role="alert">
          <Text class="text-xs text-destructive">{t("notes.zeeeRevocationUnknown")}</Text>
        </View>
      </If>
      <If when={error() !== null}>
        <View role="alert">
          <Text class="text-sm text-destructive">{error() ?? ""}</Text>
        </View>
      </If>
      <View class="flex-row flex-wrap gap-2">
        <If when={account() !== null && account() !== "unknown"}>
          <UiButton
            variant="primary"
            size="md"
            testID="zeee-connect"
            disabled={busy() || loading()}
            onPress={() => void changeConnection(true)}
          >
            <Text class="text-xs font-semibold text-primary-foreground">
              {t("notes.zeeeManage")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            account() === "reconnect" ||
            (account() === null && (catalogue() !== null || error() !== null))
          }
        >
          <UiButton
            variant="secondary"
            size="md"
            testID="zeee-disconnect"
            disabled={busy()}
            onPress={() => void sayDisconnect()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notes.zeeeDisconnect")}
            </Text>
          </UiButton>
        </If>
        <If when={account() !== null || (catalogue() === null && error() !== null)}>
          <UiButton
            variant="secondary"
            size="md"
            testID="zeee-retry"
            disabled={loading() || busy()}
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notes.retry")}
            </Text>
          </UiButton>
        </If>
        <If when={account() === null && (catalogue() !== null || loading())}>
          <UiButton
            variant="primary"
            size="md"
            testID="zeee-start"
            disabled={!canImport() || busy() || loading()}
            onPress={() => void importSelected()}
          >
            <Text class="text-xs font-semibold text-primary-foreground">
              {busy() ? t("notes.saving") : t("notes.zeeeStart")}
            </Text>
          </UiButton>
        </If>
      </View>
    </View>
  );
}

function ChannelNotesSheet(props: {
  session: Session;
  channelId: () => string | null;
  open: Signal<boolean>;
}) {
  const session = props.session;
  const mode = signal<"list" | "detail" | "create" | "edit" | "zeee" | "reorder">("list");
  const notes = signal<ChannelNoteSummary[]>([]);
  const notesHasMore = signal(false);
  const notesLoadingMore = signal(false);
  const selected = signal<ChannelNote | null>(null);
  const loading = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const title = signal("");
  const content = signal("");
  const reorderOriginal = signal<string[]>([]);
  const reorderDraft = signal<string[]>([]);
  const reorderTitles = signal<Record<string, string>>({});
  const reorderLoading = signal(false);
  const reorderError = signal<"conflict" | "forbidden" | "failed" | null>(null);
  let reorderSeq = 0;
  let detailRefreshBusy = false;

  const channel = () => {
    const id = props.channelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const isPublicChannel = () => {
    const current = channel();
    return current !== undefined && !current.is_private && !current.is_dm;
  };
  const canEdit = () => {
    const id = props.channelId();
    const current = channel();
    return (
      id !== null &&
      current !== undefined &&
      session.isMember(id) &&
      current.archive_at === null &&
      !session.isChannelEncrypted(current)
    );
  };
  const readOnlyHint = () => {
    const current = channel();
    if (!current) return null;
    if (current.archive_at !== null) return t("notes.readOnlyArchived");
    const id = props.channelId();
    if (id !== null && !session.isMember(id)) return t("notes.readOnlyMembersOnly");
    return null;
  };
  const headerTitle = () => {
    if (mode() === "create") return t("notes.new");
    if (mode() === "zeee") return t("notes.zeeeImport");
    if (mode() === "reorder") return t("notes.reorder");
    if (mode() === "detail" || mode() === "edit") {
      return selected()?.title || t("notes.title");
    }
    return t("notes.title");
  };

  const loadList = async () => {
    const id = props.channelId();
    if (!id) return;
    loading.set(true);
    error.set(null);
    const result = await session.listChannelNotes(id);
    if (!props.open()) return;
    loading.set(false);
    if (result.ok && result.notes) {
      notes.set(result.notes);
      notesHasMore.set(result.notes.length >= 50);
    } else {
      error.set(noteFailureText(result, "load"));
    }
  };

  const loadMoreNotes = async () => {
    const id = props.channelId();
    const current = notes();
    const last = current[current.length - 1];
    if (!id || !last || notesLoadingMore() || loading()) return;
    notesLoadingMore.set(true);
    error.set(null);
    const result = await session.listChannelNotes(id, { after: noteAfterCursor(last) });
    if (!props.open()) return;
    notesLoadingMore.set(false);
    if (result.ok && result.notes) {
      const seen = new Set(notes().map((note) => note.id));
      notes.set([...notes(), ...result.notes.filter((note) => !seen.has(note.id))]);
      notesHasMore.set(result.notes.length >= 50);
      return;
    }
    if (result.status === 409) {
      error.set(t("notes.errorConflict"));
      notesHasMore.set(false);
      void loadList();
    } else {
      error.set(noteFailureText(result, "load"));
    }
  };

  let lastOpen = false;
  effect(() => {
    const open = props.open();
    if (open && !lastOpen) {
      lastOpen = true;
      reorderSeq += 1;
      void Promise.resolve().then(() => {
        mode.set("list");
        selected.set(null);
        notes.set([]);
        notesHasMore.set(false);
        notesLoadingMore.set(false);
        error.set(null);
        title.set("");
        content.set("");
        reorderOriginal.set([]);
        reorderDraft.set([]);
        reorderTitles.set({});
        reorderLoading.set(false);
        reorderError.set(null);
        void session.refreshMe();
        void loadList();
      });
    } else if (!open) {
      lastOpen = false;
      reorderSeq += 1;
    }
  });

  const openNote = async (summary: ChannelNoteSummary) => {
    const id = props.channelId();
    if (!id || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.getChannelNote(id, summary.id);
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok || !result.note) {
      error.set(noteFailureText(result, "load"));
      return;
    }
    selected.set(result.note);
    mode.set("detail");
  };

  const startCreate = () => {
    if (!canEdit()) return;
    selected.set(null);
    title.set("");
    content.set("");
    error.set(null);
    mode.set("create");
  };

  const startEdit = (note: ChannelNote) => {
    if (note.zeee) return;
    title.set(note.title);
    content.set(note.content);
    error.set(null);
    mode.set("edit");
  };

  const cancelReorder = () => {
    reorderSeq += 1;
    reorderLoading.set(false);
    reorderError.set(null);
    reorderOriginal.set([]);
    reorderDraft.set([]);
    reorderTitles.set({});
    mode.set("list");
  };

  const goBack = () => {
    error.set(null);
    if (mode() === "edit") {
      mode.set("detail");
      return;
    }
    if (mode() === "reorder") {
      cancelReorder();
      return;
    }
    if (mode() === "detail") {
      error.set(null);
      mode.set("list");
      void loadList();
      return;
    }
    mode.set("list");
  };

  const save = async () => {
    const id = props.channelId();
    if (!id || busy() || !canEdit()) return;
    const validation = validateNoteInput({ title: title(), content: content() });
    if (!validation.ok) {
      error.set(noteValidationErrorText(validation.error));
      return;
    }
    busy.set(true);
    error.set(null);
    const result =
      mode() === "create"
        ? await session.createChannelNote(id, validation.trimmedTitle, content())
        : await session.updateChannelNote(
            id,
            selected()!.id,
            validation.trimmedTitle,
            content(),
            selected()!.version,
          );
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok || !result.note) {
      error.set(noteFailureText(result, mode() === "create" ? "create" : "save"));
      return;
    }
    selected.set(result.note);
    mode.set("detail");
    void loadList();
  };

  const remove = async () => {
    const id = props.channelId();
    const note = selected();
    if (!id || !note || busy() || !canEdit()) return;
    const dialog = await showConfirm({
      title: t("notes.deleteConfirmTitle"),
      description: t("notes.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("notes.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "delete") return;
    busy.set(true);
    error.set(null);
    const result = await session.deleteChannelNote(id, note.id, note.version);
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok) {
      error.set(noteFailureText(result, "delete"));
      return;
    }
    selected.set(null);
    mode.set("list");
    void loadList();
  };

  const refreshSelectedNote = async () => {
    const id = props.channelId();
    const note = selected();
    if (
      detailRefreshBusy ||
      !id ||
      !note ||
      !note.zeee ||
      busy() ||
      mode() !== "detail" ||
      !props.open()
    ) {
      return;
    }
    detailRefreshBusy = true;
    try {
      const result = await session.getChannelNote(id, note.id);
      if (
        result.ok &&
        result.note &&
        props.open() &&
        mode() === "detail" &&
        selected()?.id === note.id &&
        !busy()
      ) {
        selected.set(result.note);
      }
    } finally {
      detailRefreshBusy = false;
    }
  };

  const unlinkSelected = async () => {
    const id = props.channelId();
    const note = selected();
    if (!id || !note || !note.zeee || busy() || !canEdit()) return;
    const dialog = await showConfirm({
      title: t("notes.zeeeUnlink"),
      description: t("notes.zeeeUnlinkHelp"),
      actions: [
        { id: "unlink", label: t("notes.zeeeUnlink"), role: "destructive" },
        { id: "cancel", label: t("notes.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "unlink") return;
    busy.set(true);
    error.set(null);
    const result = await session.unlinkZeeeNote(id, note.id, note.version);
    if (!props.open()) return;
    if (result.ok && result.note) {
      busy.set(false);
      selected.set(result.note);
      void loadList();
      return;
    }
    if (result.status === 409) error.set(t("notes.errorConflict"));
    else error.set(t("notes.zeeeUnavailable"));
    const latest = await session.getChannelNote(id, note.id);
    busy.set(false);
    if (
      latest.ok &&
      latest.note &&
      props.open() &&
      mode() === "detail" &&
      selected()?.id === note.id
    ) {
      selected.set(latest.note);
    }
  };

  const prepareReorder = async () => {
    const id = props.channelId();
    if (!id || !canEdit()) return;
    const seq = ++reorderSeq;
    reorderLoading.set(true);
    reorderError.set(null);
    const collected: ChannelNoteSummary[] = [];
    let after: string | undefined;
    let finished = false;
    for (let page = 0; page < 50 && !finished; page += 1) {
      const result = await session.listChannelNotes(id, {
        limit: NOTES_PAGE_LIMIT,
        after,
      });
      if (seq !== reorderSeq || !props.open()) return;
      if (!result.ok || !result.notes) {
        reorderLoading.set(false);
        reorderError.set(
          result.status === 409
            ? "conflict"
            : result.status === 403
              ? "forbidden"
              : "failed",
        );
        return;
      }
      collected.push(...result.notes);
      if (
        result.notes.length < NOTES_PAGE_LIMIT ||
        collected.length >= MAX_ACTIVE_NOTES_PER_CHANNEL
      ) {
        finished = true;
        break;
      }
      const last = result.notes[result.notes.length - 1];
      if (!last) {
        finished = true;
        break;
      }
      after = noteAfterCursor(last);
    }
    if (seq !== reorderSeq || !props.open()) return;
    if (!finished) {
      reorderLoading.set(false);
      reorderError.set("failed");
      return;
    }
    const titles: Record<string, string> = {};
    const ids: string[] = [];
    for (const note of collected) {
      if (ids.includes(note.id) || ids.length >= MAX_ACTIVE_NOTES_PER_CHANNEL) continue;
      titles[note.id] = note.title;
      ids.push(note.id);
    }
    reorderTitles.set(titles);
    reorderOriginal.set(ids);
    reorderDraft.set([...ids]);
    reorderLoading.set(false);
  };

  const openReorder = () => {
    if (!canEdit()) return;
    reorderOriginal.set([]);
    reorderDraft.set([]);
    reorderTitles.set({});
    reorderError.set(null);
    mode.set("reorder");
    void prepareReorder();
  };

  const moveReorder = (index: number, delta: number) => {
    if (!canEdit() || busy() || reorderLoading()) return;
    const draft = reorderDraft();
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    const next = [...draft];
    const value = next[index];
    next[index] = next[target];
    next[target] = value;
    reorderDraft.set(next);
  };

  const isReorderDirty = () => {
    const draft = reorderDraft();
    const original = reorderOriginal();
    return (
      draft.length !== original.length ||
      draft.some((id, index) => id !== original[index])
    );
  };

  const resetReorder = () => {
    if (!canEdit() || busy() || reorderLoading()) return;
    reorderDraft.set([...reorderOriginal()]);
    reorderError.set(null);
  };

  const saveReorder = async () => {
    const id = props.channelId();
    if (
      !id ||
      !canEdit() ||
      busy() ||
      reorderLoading() ||
      !isReorderDirty()
    ) {
      return;
    }
    busy.set(true);
    reorderError.set(null);
    const result = await session.reorderChannelNotes(
      id,
      [...reorderOriginal()],
      [...reorderDraft()],
    );
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok) {
      reorderError.set(
        result.status === 409
          ? "conflict"
          : result.status === 403
            ? "forbidden"
            : "failed",
      );
      return;
    }
    reorderOriginal.set([...reorderDraft()]);
    reorderError.set(null);
    mode.set("list");
    void loadList();
  };

  effect(() => {
    const linkedId =
      props.open() && mode() === "detail" && selected()?.zeee
        ? selected()?.id ?? null
        : null;
    const current = channel();
    if (linkedId === null || !current || current.is_private || current.is_dm) {
      return;
    }
    const timer = setInterval(() => {
      if (lifecycle() !== "background") void refreshSelectedNote();
    }, 60_000);
    return () => clearInterval(timer);
  });

  let previousLifecycle = lifecycle();
  effect(() => {
    const state = lifecycle();
    if (
      state === "active" &&
      previousLifecycle !== "active" &&
      props.open() &&
      mode() === "detail" &&
      selected()?.zeee
    ) {
      previousLifecycle = state;
      void refreshSelectedNote();
      return;
    }
    previousLifecycle = state;
  });

  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("notes.title")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <If when={mode() !== "list"}>
            <UiButton
              variant="ghost"
              size="icon"
              onPress={goBack}
              accessibilityLabel={t("notes.back")}
            >
              <Text class="text-2xl text-foreground">‹</Text>
            </UiButton>
          </If>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {headerTitle()}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.open.set(false)}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={session.isChannelEncrypted(channel())}>
        <Text class="text-sm text-muted-foreground">
          {t("notes.encryptedUnavailable")}
        </Text>
      </If>
      <If when={!session.isChannelEncrypted(channel())}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(480) }} contentClass="gap-3">
          <If when={mode() !== "reorder" && error() !== null}>
            <View role="alert">
              <Text class="text-sm text-destructive">{error() ?? ""}</Text>
            </View>
          </If>
          <If when={mode() === "list"}>
            <View class="gap-2">
              <If when={canEdit()}>
                <View class="flex-row flex-wrap gap-2">
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="note-new"
                    onPress={startCreate}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {t("notes.new")}
                    </Text>
                  </UiButton>
                  <If when={isPublicChannel() && session.me()?.zeee_enabled === true}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="note-zeee-import"
                      onPress={() => {
                        error.set(null);
                        mode.set("zeee");
                      }}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.zeeeImport")}
                      </Text>
                    </UiButton>
                  </If>
                  <If when={notes().length > 1}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="note-reorder"
                      onPress={openReorder}
                      disabled={busy()}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.reorder")}
                      </Text>
                    </UiButton>
                  </If>
                </View>
              </If>
              <If when={readOnlyHint() !== null}>
                <Text class="text-xs text-muted-foreground">{readOnlyHint() ?? ""}</Text>
              </If>
              <If when={loading()}>
                <Text class="text-sm text-muted-foreground">
                  {t("notes.loading")}
                </Text>
              </If>
              <If when={!loading() && notes().length === 0}>
                <Text class="text-sm text-muted-foreground">
                  {t("notes.empty")}
                </Text>
              </If>
              <Each of={notes()} key={(note) => note.id}>
                {(note) => (
                  <UiButton
                    variant="outline"
                    size="md"
                    class="justify-between gap-2"
                    testID={`note-row-${note().id}`}
                    onPress={() => void openNote(note())}
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-semibold text-foreground line-clamp-1">
                        {note().title}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {t("notes.updatedAt", {
                          time: formatTimestamp(note().updated_at),
                        })}
                      </Text>
                    </View>
                    <Text class="text-sm text-muted-foreground">›</Text>
                  </UiButton>
                )}
              </Each>
              <If when={notesHasMore()}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  testID="note-load-more"
                  disabled={notesLoadingMore() || loading()}
                  onPress={() => void loadMoreNotes()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("notes.loadMore")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={mode() === "zeee"}>
            <ZeeeNotesPicker
              session={session}
              channelId={props.channelId}
              onImported={(note) => {
                selected.set(note);
                error.set(null);
                mode.set("detail");
                void loadList();
              }}
            />
          </If>
          <If when={mode() === "reorder"}>
            <View class="gap-3">
              <Text class="text-lg font-semibold text-foreground">
                {t("notes.reorderHeading")}
              </Text>
              <Text class="text-xs text-muted-foreground">{t("notes.reorderHint")}</Text>
              <If when={!canEdit() && readOnlyHint() !== null}>
                <View role="alert">
                  <Text class="text-sm text-destructive">{readOnlyHint() ?? ""}</Text>
                </View>
              </If>
              <If when={reorderError() === "conflict"}>
                <View class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border bg-secondary/40 p-3">
                  <Text class="min-w-0 flex-1 text-sm text-foreground">
                    {t("notes.reorderConflict")}
                  </Text>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="note-reorder-reload"
                    disabled={!canEdit() || reorderLoading() || busy()}
                    onPress={() => void prepareReorder()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("notes.reload")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={reorderError() !== null && reorderError() !== "conflict"}>
                <View role="alert">
                  <Text class="text-sm text-destructive">
                    {reorderError() === "forbidden"
                      ? t("notes.errorForbidden")
                      : t("notes.reorderError")}
                  </Text>
                </View>
              </If>
              <If when={reorderLoading()}>
                <Text class="text-sm text-muted-foreground">{t("notes.loading")}</Text>
              </If>
              <If when={!reorderLoading() && reorderError() === null}>
                <View class="gap-1">
                  <Each of={reorderDraft()} key={(id) => id}>
                    {(id, index) => (
                      <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-2">
                        <Text class="min-w-0 flex-1 text-sm text-foreground line-clamp-1">
                          {reorderTitles()[id()] ?? id()}
                        </Text>
                        <View class="flex-row gap-1">
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID={`note-move-up-${id()}`}
                            accessibilityLabel={t("notes.moveUpNote", {
                              title: reorderTitles()[id()] ?? id(),
                            })}
                            disabled={!canEdit() || busy() || index() === 0}
                            onPress={() => moveReorder(index(), -1)}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("notes.moveUp")}
                            </Text>
                          </UiButton>
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID={`note-move-down-${id()}`}
                            accessibilityLabel={t("notes.moveDownNote", {
                              title: reorderTitles()[id()] ?? id(),
                            })}
                            disabled={
                              !canEdit() ||
                              busy() ||
                              index() === reorderDraft().length - 1
                            }
                            onPress={() => moveReorder(index(), 1)}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("notes.moveDown")}
                            </Text>
                          </UiButton>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
                <View class="flex-row flex-wrap gap-2">
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="note-reorder-save"
                    disabled={!canEdit() || busy() || !isReorderDirty()}
                    onPress={() => void saveReorder()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {busy() ? t("notes.saving") : t("notes.saveOrder")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="note-reorder-reset"
                    disabled={!canEdit() || busy() || !isReorderDirty()}
                    onPress={resetReorder}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("notes.reset")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="secondary"
                    size="md"
                    onPress={cancelReorder}
                    disabled={busy()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("notes.cancel")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={reorderLoading() || reorderError() !== null}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  onPress={cancelReorder}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("notes.cancel")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={mode() === "detail" && selected() !== null}>
            <View class="gap-3">
              <Text class="text-xl font-semibold text-foreground">
                {selected()?.title ?? ""}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-xs text-muted-foreground">
                  {t("notes.updatedAt", {
                    time: formatTimestamp(selected()?.updated_at ?? ""),
                  })}
                </Text>
              </View>
              <If when={selected()?.zeee !== null && selected()?.zeee !== undefined}>
                <View
                  testID="note-zeee-link"
                  class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
                >
                  <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
                    {isPublicChannel()
                      ? selected()?.zeee?.failed
                        ? t("notes.zeeeFailed")
                        : t("notes.zeeeLinked")
                      : t("notes.zeeePrivate")}
                  </Text>
                  <If when={isPublicChannel()}>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      testID="note-zeee-open"
                      onPress={() =>
                        openExternalUrl(
                          `https://zeee.zli.works/pages/${encodeURIComponent(
                            selected()?.zeee?.page_id ?? "",
                          )}`,
                          session,
                        )
                      }
                    >
                      <Text class="text-xs font-medium text-primary">
                        {t("notes.zeeeOpen")}
                      </Text>
                    </UiButton>
                  </If>
                  <If when={canEdit()}>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      testID="note-zeee-unlink"
                      disabled={busy()}
                      onPress={() => void unlinkSelected()}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("notes.zeeeUnlink")}
                      </Text>
                    </UiButton>
                  </If>
                </View>
              </If>
              <If when={(selected()?.content.trim() ?? "") !== ""}>
                <View class="rounded-xl border border-border bg-background p-3">
                  <MfmContent
                    content={() => selected()?.content ?? ""}
                    session={session}
                    interactive={false}
                  />
                </View>
              </If>
              <If when={canEdit()}>
                <View class="flex-row gap-2">
                  <If when={selected()?.zeee === null || selected()?.zeee === undefined}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      class="flex-1"
                      testID="note-edit"
                      onPress={() => selected() && startEdit(selected()!)}
                      disabled={busy()}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.edit")}
                      </Text>
                    </UiButton>
                  </If>
                  <UiButton
                    variant="danger"
                    size="md"
                    class="flex-1"
                    testID="note-delete"
                    onPress={() => void remove()}
                    disabled={busy()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {t("notes.delete")}
                    </Text>
                  </UiButton>
                </View>
              </If>
            </View>
          </If>
          <If when={mode() === "create" || mode() === "edit"}>
            <View class="gap-3">
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.titleLabel")}
                </Text>
                <TextField
                  testID="note-title-input"
                  value={title()}
                  onChange={(event) => title.set(event.value)}
                  placeholder={t("notes.titlePlaceholder")}
                  maxLength={200}
                />
              </View>
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.contentLabel")}
                </Text>
                <TextField
                  testID="note-content-input"
                  value={content()}
                  onChange={(event) => content.set(event.value)}
                  placeholder={t("notes.contentPlaceholder")}
                  multiline
                  maxLength={100000}
                  style={{ minHeight: 200, maxHeight: 320 }}
                />
              </View>
              <If when={readOnlyHint() !== null && !canEdit()}>
                <View role="alert">
                  <Text class="text-sm text-destructive">{readOnlyHint() ?? ""}</Text>
                </View>
              </If>
              <View class="flex-row justify-end gap-2">
                <UiButton
                  variant="secondary"
                  size="md"
                  onPress={goBack}
                  disabled={busy()}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="note-save"
                  onPress={() => void save()}
                  disabled={busy() || !canEdit() || title().trim() === ""}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {busy() ? t("notes.saving") : t("notes.save")}
                  </Text>
                </UiButton>
              </View>
            </View>
          </If>
        </Scroll>
      </If>
    </Sheet>
  );
}

type PendingAttachment =
  | { kind: "plain"; id: string; attachment: AttachmentDisplay }
  | { kind: "encrypted"; id: string; attachment: EncryptedAttachmentInfo };

const DRAFT_TARGET_KEYS = {
  ja: "translation.targets.ja",
  en: "translation.targets.en",
  "zh-hans": "translation.targets.zh-hans",
  "zh-hant": "translation.targets.zh-hant",
  ko: "translation.targets.ko",
} as const;

const DRAFT_FORM_KEYS = {
  polite: "translation.forms.polite",
  plain: "translation.forms.plain",
} as const;

function draftTranslationLabel(option: DraftTranslationOption): string {
  const language = t(DRAFT_TARGET_KEYS[option.target]);
  if (!option.form) return language;
  return t("translation.targetWithForm", {
    language,
    form: t(DRAFT_FORM_KEYS[option.form]),
  });
}

function pendingAttachmentName(item: PendingAttachment): string {
  return item.kind === "encrypted"
    ? item.attachment.name
    : item.attachment.file_name ?? t("chat.attachment");
}

function Composer(props: {
  session: Session;
  parentId?: () => string | null;
  editing?: () => Message | null;
  onFinishEdit?: () => void;
  onOpenSettings?: () => void;
}) {
  const session = props.session;
  const editing = () => (props.editing ? props.editing() : null);
  const key = () => {
    const channelId = session.activeChannelId();
    if (!channelId) return null;
    return draftKey(channelId, session.threadRootId());
  };
  const draft = linkedSignal(() => {
    const editingMessage = editing();
    if (editingMessage) return messageEditableText(session, editingMessage);
    const currentKey = key();
    return currentKey ? session.getDraft(currentKey) : "";
  });
  const sending = signal(false);
  const uploading = signal(false);
  const emojiOpen = signal(false);
  const draftTranslateOpen = linkedSignal(() => {
    key();
    return false;
  });
  const draftTranslateBusy = linkedSignal(() => {
    key();
    return false;
  });
  const draftTranslateError = linkedSignal<string | null>(() => {
    key();
    return null;
  });
  const draftUndo = linkedSignal<{ original: string; translated: string } | null>(() => {
    key();
    return null;
  });
  let draftEditGeneration = 0;
  let lastDraftValue = draft();
  let ownDraftChange: string | null = null;
  effect(() => {
    const value = draft();
    if (value === lastDraftValue) return;
    lastDraftValue = value;
    if (ownDraftChange !== null && value === ownDraftChange) {
      ownDraftChange = null;
      return;
    }
    ownDraftChange = null;
    untracked(() => {
      draftEditGeneration += 1;
      draftUndo.set(null);
      draftTranslateError.set(null);
    });
  });
  const inputRef = signal<InputRef | null>(null);
  const pendingAttachments = linkedSignal<PendingAttachment[]>(() => {
    session.activeChannelId();
    session.threadRootId();
    return [];
  });
  let consumedRecoveredAttachments: unknown = null;
  effect(() => {
    const currentKey = key();
    if (!currentKey) return;
    session.setComposerAttachmentCount(
      currentKey,
      editing() ? 0 : pendingAttachments().length,
    );
  });
  effect(() => {
    if (editing()) return;
    const currentKey = key();
    if (!currentKey) return;
    const recovered = session.recoveredSends()[currentKey];
    if (!recovered || recovered === consumedRecoveredAttachments) return;
    consumedRecoveredAttachments = recovered;
    if (
      pendingAttachments().length > 0 ||
      !recovered.attachments ||
      recovered.attachments.length === 0
    ) {
      return;
    }
    pendingAttachments.set(
      recovered.attachments.map((attachment, index) => ({
        kind: "plain" as const,
        id: attachment.id ?? `${attachment.file_name ?? "file"}:${index}`,
        attachment,
      })),
    );
  });
  const currentChannel = () => {
    const id = session.activeChannelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const encrypted = () => session.isChannelEncrypted(currentChannel());
  const encryptionReady = () => session.e2eeStatus() === "unlocked";
  const encryptedBlocked = () => encrypted() && !encryptionReady();
  const encryptionMessage = () => {
    const status = session.e2eeStatus();
    if (status === "unavailable") return t("chat.encryptedUnsupported");
    if (status === "loading") return t("e2ee.loading");
    if (status === "needs_setup") return t("e2ee.errors.needsSetup");
    if (status === "locked") return t("e2ee.errors.locked");
    return t("e2ee.errors.notReady");
  };
  const updateDraft = (value: string) => {
    if (!(ownDraftChange !== null && value === ownDraftChange)) {
      ownDraftChange = null;
      draftEditGeneration += 1;
      draftUndo.set(null);
      draftTranslateError.set(null);
    }
    draft.set(value);
    if (editing()) return;
    const currentKey = key();
    if (currentKey) session.setDraft(currentKey, value);
  };
  const translationChannelId = () => {
    if (!session.translationEnabled()) return null;
    const channel = currentChannel();
    if (!channel || session.isChannelEncrypted(channel)) return null;
    return channel.id;
  };
  const canShowDraftTranslate = () => translationChannelId() !== null;
  const draftTranslationErrorText = (result: {
    status?: number;
    code?: string;
  }): string => {
    if (result.code === "E2EE_TRANSLATION_UNAVAILABLE") {
      return t("translation.errors.encrypted");
    }
    if (result.code === "TRANSLATION_TEXT_TOO_LONG") {
      return t("translation.errors.tooLong");
    }
    if (result.status === 429) return t("translation.errors.busy");
    if (result.status === 503) return t("translation.errors.unavailable");
    return t("translation.errors.failed");
  };
  const translateDraftTo = async (
    target: TranslationTarget,
    form?: TranslationForm,
  ) => {
    const channelId = translationChannelId();
    const original = draft();
    if (!channelId || draftTranslateBusy() || original.trim() === "") return;
    if (isTranslationTextTooLong(original)) {
      draftTranslateError.set(t("translation.errors.tooLong"));
      return;
    }
    const generation = draftEditGeneration;
    const currentKey = key();
    draftTranslateBusy.set(true);
    draftTranslateError.set(null);
    const result = await session.translateDraft(channelId, original, target, form);
    if (key() !== currentKey || translationChannelId() !== channelId) {
      draftTranslateBusy.set(false);
      return;
    }
    if (draftEditGeneration !== generation) {
      draftTranslateBusy.set(false);
      draftTranslateError.set(t("translation.errors.draftChanged"));
      return;
    }
    draftTranslateBusy.set(false);
    if (!result.ok || !result.text) {
      draftTranslateError.set(draftTranslationErrorText(result));
      return;
    }
    if (result.text === original) {
      draftTranslateOpen.set(false);
      return;
    }
    if (draft() !== original) {
      draftTranslateError.set(t("translation.errors.draftChanged"));
      return;
    }
    draftUndo.set({ original, translated: result.text });
    ownDraftChange = result.text;
    updateDraft(result.text);
    draftTranslateOpen.set(false);
  };
  const undoDraftTranslation = () => {
    const undo = draftUndo();
    if (!undo) return;
    ownDraftChange = undo.original;
    updateDraft(undo.original);
    draftUndo.set(null);
    draftEditGeneration += 1;
    draftTranslateError.set(null);
  };
  const insertEmoji = (value: string) => {
    const before = draft();
    const input = inputRef();
    if (input && canInsertTextAtCursor) {
      input.insertText(value);
      return;
    }
    updateDraft(`${before}${value}`);
  };
  const attach = async () => {
    const channelId = session.activeChannelId();
    if (!channelId || uploading() || editing()) return;
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: true,
        limit: Math.max(1, 10 - pendingAttachments().length),
        maxSize: 50 * 1024 * 1024,
      });
    } catch (error) {
      session.notice.set(error instanceof Error ? error.message : String(error));
      return;
    }
    if (picked.length === 0) return;
    uploading.set(true);
    const encryptedChannel = encrypted();
    for (const entry of picked) {
      if (pendingAttachments().length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
      if (entry.status !== "read" || !entry.file) {
        session.notice.set(t("chat.attachmentTooLarge", { name: entry.name }));
        continue;
      }
      if (encryptedChannel) {
        const result = await session.uploadEncryptedAttachment(channelId, entry.file);
        if (result.ok && result.attachment) {
          const attachment = result.attachment;
          pendingAttachments.update((list) => [
            ...list,
            { kind: "encrypted", id: attachment.attachment_id, attachment },
          ]);
        }
      } else {
        const result = await session.uploadAttachment(channelId, entry.file);
        if (result.ok && result.attachment) {
          const attachment = result.attachment;
          pendingAttachments.update((list) => [
            ...list,
            {
              kind: "plain",
              id: attachment.id ?? `${attachment.file_name ?? "file"}:${list.length}`,
              attachment,
            },
          ]);
        }
      }
    }
    uploading.set(false);
  };
  const send = () => {
    const content = draft();
    const pending = editing() ? [] : pendingAttachments();
    if (
      (content.trim() === "" && pending.length === 0) ||
      sending() ||
      uploading() ||
      (encrypted() && !encryptionReady())
    ) {
      return;
    }
    sending.set(true);
    const editingMessage = editing();
    if (editingMessage) {
      void session.editMessage(editingMessage.id, content).then((result) => {
        sending.set(false);
        if (result.ok) props.onFinishEdit?.();
      });
      return;
    }
    const parentId = props.parentId ? props.parentId() : null;
    const currentKey = key();
    const plainAttachments = pending
      .filter(
        (item): item is Extract<PendingAttachment, { kind: "plain" }> =>
          item.kind === "plain",
      )
      .map((item) => item.attachment);
    const encryptedAttachments = pending
      .filter(
        (item): item is Extract<PendingAttachment, { kind: "encrypted" }> =>
          item.kind === "encrypted",
      )
      .map((item) => item.attachment);
    const wasEncrypted = encrypted();
    const result = session.sendMessage(
      content,
      parentId,
      plainAttachments,
      encryptedAttachments,
    );
    if (!wasEncrypted) {
      // 平文チャンネルは本文をすぐ入力欄から消し、添付も送信待ちへ移す。
      if (draft() === content) draft.set("");
      pendingAttachments.set([]);
    }
    void result.then((outcome) => {
      sending.set(false);
      if (wasEncrypted) {
        if (outcome.ok) {
          if (draft() === content) {
            draft.set("");
            if (currentKey) session.clearDraft(currentKey);
          }
          pendingAttachments.set([]);
        } else if (outcome.error && draft() === "") {
          draft.set(content);
          if (currentKey) session.setDraft(currentKey, content);
        }
      }
    });
  };
  const placeholder = () => {
    if (editing()) return t("chat.editPlaceholder");
    if (props.parentId && props.parentId() !== null) {
      return t("chat.threadPlaceholder");
    }
    const id = session.activeChannelId();
    const channel = id ? session.channels().find((item) => item.id === id) : undefined;
    if (!channel || channel.is_dm || isDmName(channel.channel_name)) {
      return t("chat.messagePlaceholderDm");
    }
    return t("chat.messagePlaceholder", { channel: channel.channel_name });
  };
  return (
    <View>
      <If when={encryptedBlocked()}>
        <View class="gap-2 border-t border-border bg-background px-4 pb-[calc(env(safe-area-inset-bottom)+14px)] pt-3">
          <Text class="text-sm text-muted-foreground">{encryptionMessage()}</Text>
          <If
            when={
              session.e2eeStatus() === "error" &&
              (session.e2eeError() ?? "") !== ""
            }
          >
            <Text class="text-xs text-destructive">{session.e2eeError() ?? ""}</Text>
          </If>
          <View class="flex-row flex-wrap items-center gap-2">
            <If
              when={
                session.e2eeStatus() !== "unavailable" &&
                props.onOpenSettings !== undefined
              }
            >
              <UiButton
                variant="secondary"
                size="md"
                testID="open-encryption-settings"
                onPress={() => props.onOpenSettings?.()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("e2ee.openSettings")}
                </Text>
              </UiButton>
            </If>
            <If when={session.e2eeStatus() === "error"}>
              <UiButton
                variant="ghost"
                size="md"
                onPress={() => void session.refreshEncryptionStatus()}
              >
                <Text class="text-xs font-medium text-primary">{t("common.retry")}</Text>
              </UiButton>
            </If>
          </View>
        </View>
      </If>
      <If when={!encryptedBlocked()}>
        <View class="gap-2 border-t border-border bg-background px-3 pb-[calc(env(safe-area-inset-bottom)+10px)] pt-2">
          <If when={editing() !== null}>
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-xs font-medium text-muted-foreground">
                {t("chat.editing")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => props.onFinishEdit?.()}
              >
                <Text class="text-xs text-muted-foreground">{t("common.cancel")}</Text>
              </UiButton>
            </View>
          </If>
          <If when={editing() === null && pendingAttachments().length > 0}>
            <View class="flex-row flex-wrap gap-2">
              <Each
                of={pendingAttachments()}
                key={(attachment) => attachment.id}
              >
                {(attachment) => (
                  <View class="flex-row items-center gap-1 rounded-full bg-secondary px-2.5 py-1">
                    <Text
                      class="text-xs text-secondary-foreground line-clamp-1"
                      style={{ maxWidth: 180 }}
                    >
                      {pendingAttachmentName(attachment())}
                    </Text>
                    <UiButton
                      variant="ghost"
                      size="iconSm"
                      onPress={() =>
                        pendingAttachments.update((list) =>
                          list.filter((item) => item.id !== attachment().id),
                        )
                      }
                      accessibilityLabel={t("chat.removeAttachment")}
                      class="rounded-full"
                    >
                      <Text class="text-xs text-muted-foreground">×</Text>
                    </UiButton>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={draftUndo() !== null}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary/50 px-3 py-2">
              <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                {t("translation.translatedDraft")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="composer-translate-undo"
                onPress={undoDraftTranslation}
              >
                <Text class="text-xs font-medium text-primary">
                  {t("translation.undo")}
                </Text>
              </UiButton>
            </View>
          </If>
          <View class="flex-row items-end gap-2">
            <If when={editing() === null}>
              <UiButton
                testID="composer-attach"
                variant="secondary"
                size="iconLg"
                onPress={() => void attach()}
                disabled={uploading()}
                accessibilityLabel={t("chat.attach")}
              >
                <Text class="text-xl font-normal leading-none text-secondary-foreground">
                  {uploading() ? "…" : "+"}
                </Text>
              </UiButton>
            </If>
            <If when={editing() === null}>
              <UiButton
                testID="composer-emoji"
                variant="secondary"
                size="iconLg"
                onPress={() => emojiOpen.set(true)}
                accessibilityLabel={t("chat.emojiPicker")}
              >
                <Text class="text-[11px] font-medium text-secondary-foreground">
                  {t("chat.emoji")}
                </Text>
              </UiButton>
            </If>
            <If when={canShowDraftTranslate()}>
              <UiButton
                variant="secondary"
                size="lg"
                testID="composer-translate"
                onPress={() => {
                  draftTranslateError.set(null);
                  draftTranslateOpen.set(true);
                }}
                disabled={
                  draft().trim() === "" ||
                  draftTranslateBusy() ||
                  sending() ||
                  uploading()
                }
                accessibilityLabel={t("translation.translateDraft")}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("translation.translateDraftShort")}
                </Text>
              </UiButton>
            </If>
            <TextField
              testID="composer"
              ref={(node) => inputRef.set(node)}
              style={{ minHeight: 46, maxHeight: 160 }}
              value={draft()}
              placeholder={placeholder()}
              multiline
              class="flex-1"
              onChange={(event) => updateDraft(event.value)}
            />
            <UiButton
              variant="primary"
              size="lg"
              onPress={send}
              disabled={
                (draft().trim() === "" &&
                  (editing() !== null || pendingAttachments().length === 0)) ||
                sending() ||
                uploading()
              }
              accessibilityLabel={editing() ? t("chat.save") : t("chat.send")}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {editing() ? t("chat.save") : t("chat.send")}
              </Text>
            </UiButton>
          </View>
        </View>
      </If>
      <EmojiPickerSheet session={session} open={emojiOpen} onPick={insertEmoji} />
      <Sheet
        open={draftTranslateOpen()}
        onOpenChange={({ open }) => draftTranslateOpen.set(open)}
        accessibilityLabel={t("translation.translateDraft")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View testID="composer-translate-sheet" class="gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">
              {t("translation.translateDraftTo")}
            </Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="composer-translate-close"
              onPress={() => draftTranslateOpen.set(false)}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={draftTranslateBusy()}>
            <Text testID="composer-translate-busy" class="text-sm text-muted-foreground">
              {t("translation.translating")}
            </Text>
          </If>
          <If when={draftTranslateError() !== null}>
            <View role="alert">
              <Text
                testID="composer-translate-error"
                class="text-sm text-destructive"
              >
                {draftTranslateError() ?? ""}
              </Text>
            </View>
          </If>
          <Each
            of={[...DRAFT_TRANSLATION_OPTIONS]}
            key={(option) => `${option.target}:${option.form ?? ""}`}
          >
            {(option) => (
              <UiButton
                variant="outline"
                size="md"
                testID={`composer-translate-option-${option().target}${option().form ? `-${option().form}` : ""}`}
                disabled={draftTranslateBusy()}
                onPress={() =>
                  void translateDraftTo(option().target, option().form)
                }
                accessibilityLabel={draftTranslationLabel(option())}
              >
                <Text class="text-sm font-medium text-foreground">
                  {draftTranslationLabel(option())}
                </Text>
              </UiButton>
            )}
          </Each>
        </View>
      </Sheet>
    </View>
  );
}

function ChannelNotificationSheet(props: {
  session: Session;
  channelId: () => string | null;
  open: Signal<boolean>;
}) {
  const session = props.session;
  const channel = () => {
    const id = props.channelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const member = () => {
    const id = props.channelId();
    return id !== null && session.isMember(id);
  };
  const current = () => {
    const id = props.channelId();
    return id ? session.notificationLevel(id) : "mentions";
  };
  const ready = () => session.notificationSettingsUpToDate();
  const choose = async (level: NotificationLevel) => {
    const id = props.channelId();
    if (!id || !member() || !ready()) return;
    await session.setNotificationLevel(id, level);
  };
  const encryptBusy = signal(false);
  const encryptError = linkedSignal<string | null>(() => {
    props.channelId();
    props.open();
    return null;
  });
  const canEncrypt = () => {
    const current = channel();
    return (
      current !== undefined &&
      member() &&
      current.archive_at === null &&
      !session.isChannelEncrypted(current) &&
      (current.is_private || current.is_dm)
    );
  };
  const startEncrypt = async () => {
    const current = channel();
    if (!current || encryptBusy() || !canEncrypt()) return;
    const isDm = current.is_dm;
    const pointKeys = isDm
      ? (["future", "earlier", "irreversible"] as const)
      : (["future", "earlier", "published", "integrations", "irreversible"] as const);
    const lines = pointKeys.map((key) => `• ${t(`e2ee.convert.points.${key}`)}`).join("\n");
    const confirmed = await showConfirm({
      title: t(isDm ? "e2ee.convert.titleDm" : "e2ee.convert.title"),
      description: `${t("e2ee.convert.description")}\n\n${lines}`,
      actions: [
        { id: "encrypt", label: t("e2ee.convert.confirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "encrypt") return;
    encryptBusy.set(true);
    encryptError.set(null);
    const result = await session.encryptChannel(current.id);
    encryptBusy.set(false);
    if (result.ok) {
      props.open.set(false);
    } else {
      encryptError.set(result.error ?? t("common.error"));
    }
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("notifications.channelSettings")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-xl font-bold text-card-foreground">
            {t("notifications.channelSettings")}
          </Text>
          <Text class="text-sm text-muted-foreground line-clamp-1">
            {t("notifications.channelScope")}
            {channel() ? ` · ${session.channelTitle(channel()!)}` : ""}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.open.set(false)}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={!member()}>
        <Text class="text-sm text-muted-foreground">{t("notifications.notMember")}</Text>
      </If>
      <If when={member()}>
        <View class="gap-2">
          <View class="flex-row items-center justify-between">
            <Text class="text-sm font-medium text-foreground">
              {t("notifications.levelTitle")}
            </Text>
            <If when={!ready()}>
              <Text class="text-xs text-muted-foreground">
                {t("notifications.levelLoading")}
              </Text>
            </If>
          </View>
          <RadioGroup
            axis="vertical"
            accessibilityLabel={t("notifications.levelTitle")}
            class="gap-2"
          >
            <Each of={NOTIFICATION_LEVELS} key={(level) => level}>
              {(level) => (
                <Radio
                  checked={current() === level()}
                  disabled={!ready()}
                  onChange={() => void choose(level())}
                  accessibilityLabel={notificationLevelLabel(level())}
                  class="group flex-row items-start gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                >
                  <View class="mt-0.5 size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                    <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-sm font-medium text-foreground">
                      {notificationLevelLabel(level())}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {notificationLevelHelp(level())}
                    </Text>
                  </View>
                </Radio>
              )}
            </Each>
          </RadioGroup>
          <If when={session.isChannelEncrypted(channel())}>
            <Text class="text-xs text-muted-foreground">
              {t("notifications.levelEncryptedHint")}
            </Text>
          </If>
        </View>
      </If>
      <If when={canEncrypt()}>
        <View testID="channel-encrypt-section" class="gap-2 border-t border-border pt-3">
          <Text class="text-sm font-medium text-foreground">
            {channel()?.is_dm ? t("e2ee.convert.actionDm") : t("e2ee.convert.action")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("e2ee.convert.settingHelp")}</Text>
          <If when={encryptError() !== null}>
            <Text testID="channel-encrypt-error" class="text-xs text-destructive">
              {encryptError() ?? ""}
            </Text>
          </If>
          <UiButton
            variant="primary"
            size="md"
            testID="channel-encrypt"
            disabled={encryptBusy()}
            onPress={() => void startEncrypt()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {encryptBusy() ? t("e2ee.convert.pending") : t("e2ee.convert.start")}
            </Text>
          </UiButton>
        </View>
      </If>
    </Sheet>
  );
}

function Conversation(props: { session: Session; onOpenSettings: () => void }) {
  const session = props.session;
  const channelId = () => session.activeChannelId();
  const channel = () =>
    channelId() ? session.channels().find((item) => item.id === channelId()) : undefined;
  const editing = linkedSignal<Message | null>(() => {
    session.activeChannelId();
    return null;
  });
  const encryptionMarks = () =>
    encryptedBoundaryMarks(
      [...session.messages()].reverse(),
      session.isChannelEncrypted(channel()),
    );
  const notifyOpen = signal(false);
  const notesOpen = signal(false);
  let listRef: ListRef | null = null;
  let lastScrolledTarget = "";
  effect(() => {
    const request = session.channelLinkRequest();
    const rows = session.messages();
    const active = session.activeChannelId();
    if (!request || !active || request.channelId !== active || !request.messageId) return;
    const index = rows.findIndex((message) => message.id === request.messageId);
    if (index < 0) return;
    const key = `${request.nonce}:${request.messageId}`;
    if (lastScrolledTarget === key) return;
    lastScrolledTarget = key;
    void Promise.resolve().then(() => {
      listRef?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    });
  });
  return (
    <View class="flex-1 bg-background">
      <If when={channelId() === null}>
        <View class="flex-1 items-center justify-center gap-2 p-8">
          <Text class="text-lg font-semibold text-foreground">
            {t("chat.noChannelSelected")}
          </Text>
          <Text class="text-sm text-muted-foreground">{t("chat.chooseChannel")}</Text>
        </View>
      </If>
      <If when={channelId() !== null}>
        <View class="flex-1">
          <View testID="conversation-header" class={paneHeaderClass}>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-semibold text-foreground line-clamp-1">
                {channel() ? session.channelTitle(channel()!) : ""}
              </Text>
              <If when={channel() && session.channelDescription(channel()!) !== ""}>
                <Text class="text-xs text-muted-foreground line-clamp-1">
                  {channel() ? session.channelDescription(channel()!) : ""}
                </Text>
              </If>
            </View>
            <If when={channel() !== undefined && channel()!.archive_at === null}>
              <UiButton
                testID="channel-call"
                variant="secondary"
                size="sm"
                disabled={
                  !session.callMediaAvailable() ||
                  (session.callState().phase === "connecting" &&
                    session.callState().channelId === channelId())
                }
                onPress={() => {
                  const id = channelId();
                  const state = session.callState();
                  if (!id) return;
                  if (
                    state.channelId === id &&
                    state.phase !== "idle" &&
                    state.phase !== "error"
                  ) {
                    void session.leaveCall();
                  } else {
                    void session.joinCall(id);
                  }
                }}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {session.callState().channelId === channelId() &&
                  session.callState().phase !== "idle" &&
                  session.callState().phase !== "error"
                    ? t("call.inCall")
                    : t("call.start")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && !session.isChannelEncrypted(channel())}>
              <UiButton
                testID="channel-notes"
                variant="ghost"
                size="sm"
                onPress={() => notesOpen.set(true)}
                accessibilityLabel={t("notes.title")}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.short")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && session.isMember(channelId()!)}>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => notifyOpen.set(true)}
                testID="channel-notify"
                accessibilityLabel={t("notifications.channelSettings")}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {notificationLevelShort(session.notificationLevel(channelId()!))}
                </Text>
              </UiButton>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => void session.togglePin(channelId()!)}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {session.pinnedChannels()[channelId()!] !== undefined
                    ? t("chat.unpin")
                    : t("chat.pin")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && !session.isMember(channelId()!)}>
              <UiButton
                variant="primary"
                size="sm"
                onPress={() => void session.joinChannel(channelId()!)}
              >
                <Text class="text-xs font-semibold text-primary-foreground">
                  {t("chat.join")}
                </Text>
              </UiButton>
            </If>
          </View>
          <List
            testID="message-list"
            ref={(node) => {
              listRef = node;
            }}
            class="flex-1"
            each={session.messages()}
            keyExtractor={(message) => message.id}
            inverted
            contentClass="gap-0.5 py-2"
            empty={<EmptyMessages session={session} />}
          >
            {(message) => (
              <MessageRow
                item={message}
                session={session}
                onEdit={(target) => editing.set(target)}
                mark={() => encryptionMarks()[message().id] ?? null}
                highlightNonce={() => {
                  const request = session.channelLinkRequest();
                  if (!request || request.channelId !== session.activeChannelId()) return null;
                  return linkedMessageId(request) === message().id ? request.nonce : null;
                }}
              />
            )}
          </List>
          <Composer
            session={session}
            editing={() => editing()}
            onFinishEdit={() => editing.set(null)}
            onOpenSettings={props.onOpenSettings}
          />
        </View>
      </If>
      <ChannelNotificationSheet session={session} channelId={channelId} open={notifyOpen} />
      <ChannelNotesSheet session={session} channelId={channelId} open={notesOpen} />
    </View>
  );
}

function ThreadEmpty() {
  return (
    <View class="items-center justify-center gap-2 px-6 py-10">
      <Text class="text-sm text-muted-foreground">{t("chat.threadEmpty")}</Text>
    </View>
  );
}

function ThreadPane(props: { session: Session; onOpenSettings: () => void }) {
  const session = props.session;
  const orderedReplies = () => [...session.threadReplies()].reverse();
  const chronologicalThread = () => {
    const root = session.threadRoot();
    const replies = session.threadReplies().slice().reverse();
    return root ? [root, ...replies] : replies;
  };
  const threadMarks = () => {
    const root = session.threadRoot();
    const channel = root
      ? session.channels().find((item) => item.id === root.channel_id)
      : undefined;
    return encryptedBoundaryMarks(chronologicalThread(), session.isChannelEncrypted(channel));
  };
  const editing = linkedSignal<Message | null>(() => {
    session.threadRootId();
    return null;
  });
  let threadListRef: ListRef | null = null;
  let lastScrolledReply = "";
  effect(() => {
    const request = session.channelLinkRequest();
    if (!request || request.channelId !== session.activeChannelId()) return;
    const root = session.threadRoot();
    if (!root) return;
    const targetId = linkedMessageId(request);
    if (!targetId || targetId === root.id) return;
    const replies = orderedReplies();
    const index = replies.findIndex((message) => message.id === targetId);
    if (index < 0) return;
    const key = `${request.nonce}:${targetId}`;
    if (lastScrolledReply === key) return;
    lastScrolledReply = key;
    void Promise.resolve().then(() => {
      threadListRef?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    });
  });
  return (
    <View class="flex-1 bg-background">
      <View class={`${paneHeaderClass} justify-between`}>
        <Text class="text-base font-semibold text-foreground">{t("chat.thread")}</Text>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => session.closeThread()}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("common.close")}
          </Text>
        </UiButton>
      </View>
      <If when={session.threadRoot()}>
        {(root) => (
          <View class="border-b border-border bg-secondary/30">
            <MessageRow
              item={root}
              session={session}
              inThread
              onEdit={(target) => editing.set(target)}
              mark={() => {
                const current = session.threadRoot();
                return current ? threadMarks()[current.id] ?? null : null;
              }}
              highlightNonce={() => {
                const request = session.channelLinkRequest();
                if (!request || request.channelId !== session.activeChannelId()) return null;
                return linkedMessageId(request) === root().id ? request.nonce : null;
              }}
            />
          </View>
        )}
      </If>
      <List
        testID="thread-list"
        ref={(node) => {
          threadListRef = node;
        }}
        class="flex-1"
        each={orderedReplies()}
        keyExtractor={(message) => message.id}
        alignment="top"
        contentClass="py-2"
        empty={<ThreadEmpty />}
      >
        {(message) => (
          <MessageRow
            item={message}
            session={session}
            inThread
            onEdit={(target) => editing.set(target)}
            mark={() => threadMarks()[message().id] ?? null}
            highlightNonce={() => {
              const request = session.channelLinkRequest();
              if (!request || request.channelId !== session.activeChannelId()) return null;
              return linkedMessageId(request) === message().id ? request.nonce : null;
            }}
          />
        )}
      </List>
      <Composer
        session={session}
        parentId={() => session.threadRootId()}
        editing={() => editing()}
        onFinishEdit={() => editing.set(null)}
        onOpenSettings={props.onOpenSettings}
      />
    </View>
  );
}

function NotificationRow(props: {
  item: () => NotificationItem;
  session: Session;
  mirrorUnread?: () => boolean;
  onOpen: (item: NotificationItem) => void;
}) {
  const session = props.session;
  const unread = () => !props.item().is_read || (props.mirrorUnread?.() ?? false);
  return (
    <View
      testID={`notification-${props.item().id}`}
      onPress={() => props.onOpen(props.item())}
      role="button"
      class={
        unread()
          ? "flex-row gap-3 bg-primary/5 px-4 py-3 active:bg-accent"
          : "flex-row gap-3 px-4 py-3 active:bg-accent"
      }
    >
      <View
        class={
          unread()
            ? "mt-1.5 size-2 rounded-full bg-primary"
            : "mt-1.5 size-2 rounded-full bg-transparent"
        }
      />
      <View class="min-w-0 flex-1 gap-1">
        <Text class="text-sm font-medium text-foreground">
          {notificationText(props.item(), session)}
        </Text>
        <If when={notificationExcerpt(props.item()) !== ""}>
          <Text class="text-sm text-muted-foreground line-clamp-2">
            {notificationExcerpt(props.item())}
          </Text>
        </If>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(props.item().created_at)}
        </Text>
      </View>
    </View>
  );
}

function ApubNotificationBadge(props: {
  item: () => ApubNotification;
  session: Session;
}) {
  const failed = linkedSignal(() => {
    props.item().id;
    props.item().reaction;
    return false;
  });
  const reaction = () => props.item().reaction ?? "";
  const emoji = () => props.item().emoji;
  const source = () => {
    const current = emoji();
    if (!current?.url) return null;
    return {
      src: props.session.resolveUrl(current.url),
      width: current.width ?? 0,
      height: current.height ?? 0,
    };
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <View class="flex-row items-center gap-1 self-start rounded-full border border-border bg-secondary px-2 py-0.5">
      <If when={image() !== null}>
        <Image
          src={image()!.src}
          onError={() => failed.set(true)}
          accessibilityLabel={reaction() || "reaction"}
          style={{ width: size().width, height: size().height }}
        />
      </If>
      <If when={reaction() !== "" && image() === null}>
        <Text class="text-sm text-foreground">{reaction()}</Text>
      </If>
    </View>
  );
}

function ApubNotificationRow(props: {
  item: () => ApubNotification;
  session: Session;
  onOpenPost: (item: ApubNotification) => void;
  onOpenActor: (actorId: string) => void;
  onRead: (ids: string[]) => void;
}) {
  const session = props.session;
  const item = props.item;
  const acting = linkedSignal(() => {
    item().id;
    return false;
  });
  const failed = linkedSignal(() => {
    item().id;
    return false;
  });
  const actorName = () => apubNotificationActorName(item());
  const actorTarget = () => apubNotificationActorTarget(item().actor_id);
  const kindText = () => apubNotificationKindText(item());
  const hasPost = () =>
    Boolean((item().post_id ?? item().target_post_id ?? "").trim());
  const unread = () => !item().is_read;
  const respond = async (accept: boolean) => {
    if (acting()) return;
    acting.set(true);
    failed.set(false);
    const result = await session.respondApubFollowRequest(
      item().actor_id,
      item().activity_id,
      accept,
    );
    acting.set(false);
    if (!result.ok) failed.set(true);
  };
  const openActor = () => {
    props.onRead([item().id]);
    props.onOpenActor(actorTarget());
  };
  const openPost = () => {
    props.onRead([item().id]);
    props.onOpenPost(item());
  };
  return (
    <View
      testID={`apub-notification-${item().id}`}
      class={
        unread()
          ? "flex-row gap-3 bg-primary/5 px-4 py-3"
          : "flex-row gap-3 px-4 py-3"
      }
    >
      <View
        class={
          unread()
            ? "mt-1.5 size-2 rounded-full bg-primary"
            : "mt-1.5 size-2 rounded-full bg-transparent"
        }
      />
      <View
        testID={`apub-notification-actor-${item().id}`}
        onPress={openActor}
        role="button"
        accessibilityLabel={t("apub.openAuthorProfile", { author: actorName() })}
        class="rounded-full active:opacity-70"
      >
        <Avatar
          class="size-9 rounded-full"
          name={actorName()}
          src={apubNotificationAvatar(item(), session)}
          fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
        />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <View
            onPress={openActor}
            role="button"
            accessibilityLabel={actorName()}
            class="active:opacity-70"
          >
            <ApubEmojiText
              text={actorName}
              session={session}
              emojis={() => item().actor_emojis}
              class="text-sm font-semibold text-foreground"
            />
          </View>
          <Text class="text-sm text-muted-foreground">{kindText()}</Text>
        </View>
        <If when={item().kind === "like" && (item().reaction ?? "") !== ""}>
          <ApubNotificationBadge item={item} session={session} />
        </If>
        <If when={(item().content ?? "").trim() !== ""}>
          <MfmContent
            content={() => item().content ?? ""}
            session={session}
            emojis={() => item().content_emojis}
          />
        </If>
        <If when={hasPost()}>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID={`apub-notification-open-${item().id}`}
            onPress={openPost}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notifications.apub.openPost")}
            </Text>
          </UiButton>
        </If>
        <If when={item().kind === "follow_request" && item().pending}>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="primary"
              size="sm"
              testID={`apub-notification-approve-${item().id}`}
              disabled={acting()}
              onPress={() => void respond(true)}
            >
              <Text class="text-xs font-medium text-primary-foreground">
                {acting() ? "…" : t("notifications.apub.approve")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              testID={`apub-notification-reject-${item().id}`}
              disabled={acting()}
              onPress={() => void respond(false)}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("notifications.apub.reject")}
              </Text>
            </UiButton>
          </View>
          <If when={failed()}>
            <Text
              testID={`apub-notification-error-${item().id}`}
              class="text-xs text-destructive"
            >
              {t("notifications.apub.respondError")}
            </Text>
          </If>
        </If>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(item().created_at)}
        </Text>
      </View>
    </View>
  );
}

function NotificationsPane(props: {
  session: Session;
  close: () => void;
  onOpenPost?: (postId: string) => void;
  onOpenActor?: (actorId: string) => void;
}) {
  const session = props.session;
  effect(() => {
    void Promise.resolve().then(() => session.refreshApubNotifications());
  });
  const feed = () => notificationFeed(session);
  const markAll = async () => {
    const channelIds = session
      .notifications()
      .filter((item) => !item.is_read)
      .map((item) => item.id);
    await Promise.all([
      session.markNotificationsRead(channelIds),
      session.markApubNotificationsRead(),
    ]);
  };
  const openApubPost = (item: ApubNotification) => {
    const id = (item.post_id ?? item.target_post_id ?? "").trim();
    if (!id) return;
    if (id.startsWith("https://")) {
      void openUrl(id).catch((failure) => {
        session.notice.set(
          failure instanceof Error ? failure.message : String(failure),
        );
      });
      return;
    }
    props.onOpenPost?.(id);
  };
  return (
    <View class="flex-1 bg-background">
      <View class={`${paneHeaderClass} justify-between`}>
        <Text class="text-base font-semibold text-foreground">
          {t("notifications.title")}
        </Text>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => void markAll()}
          disabled={unreadNotificationsTotal(session) === 0}
        >
          <Text class="text-xs font-medium text-primary">
            {t("notifications.markAllRead")}
          </Text>
        </UiButton>
      </View>
      <If when={session.apubNotificationsError() !== null}>
        <View class="mx-4 mt-2 flex-row flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2">
          <Text class="min-w-0 flex-1 text-xs text-destructive">
            {session.apubNotificationsError() ?? ""}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            testID="apub-notifications-retry"
            onPress={() => void session.refreshApubNotifications()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <List
        testID="notification-list"
        class="flex-1"
        each={feed().entries}
        keyExtractor={(entry) => entry.key}
        alignment="top"
        contentClass="py-1"
        empty={
          <View class="items-center justify-center gap-2 px-6 py-12">
            <If when={session.apubNotificationsLoading()}>
              <Text class="text-sm text-muted-foreground">
                {t("notifications.apub.loading")}
              </Text>
            </If>
            <If when={!session.apubNotificationsLoading()}>
              <Text class="text-sm text-muted-foreground">{t("notifications.empty")}</Text>
            </If>
          </View>
        }
      >
        {(entry) => (
          <View>
            <If when={entry().channel !== null}>
              <NotificationRow
                item={() => entry().channel!}
                session={session}
                mirrorUnread={() =>
                  entry().mirrors.some((mirror) => !mirror.is_read)
                }
                onOpen={(target) => {
                  const mirrors = entry().mirrors;
                  void session.markNotificationsRead([target.id]);
                  const unreadMirrorIds = mirrors
                    .filter((mirror) => !mirror.is_read)
                    .map((mirror) => mirror.id);
                  if (unreadMirrorIds.length > 0) {
                    void session.markApubNotificationsRead(unreadMirrorIds);
                  }
                  session.selectChannel(target.channel_id);
                  props.close();
                }}
              />
            </If>
            <If when={entry().apub !== null}>
              <ApubNotificationRow
                item={() => entry().apub!}
                session={session}
                onOpenPost={openApubPost}
                onOpenActor={(actorId) => props.onOpenActor?.(actorId)}
                onRead={(ids) => void session.markApubNotificationsRead(ids)}
              />
            </If>
          </View>
        )}
      </List>
      <If when={session.apubNotificationsNextCursor() !== null}>
        <View class="border-t border-border p-3">
          <UiButton
            variant="secondary"
            size="md"
            testID="apub-notifications-more"
            onPress={() => void session.loadMoreApubNotifications()}
            disabled={session.apubNotificationsLoadingMore()}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {session.apubNotificationsLoadingMore()
                ? t("notifications.apub.loadingMore")
                : t("notifications.apub.loadOlder")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}

function homeVisibilityLabel(post: HomePost): string {
  if (post.visibility === "public") return t("home.publicBadge");
  if (post.visibility === "unlisted") return t("home.unlistedBadge");
  if (post.visibility === "followers") return t("home.followersBadge");
  if (post.visibility === "local") return t("home.localBadge");
  return post.apub ? t("home.publicBadge") : t("home.localBadge");
}

function homePostName(post: HomePost, session: Session): string {
  if (post.display_name.trim()) return post.display_name.trim();
  if (post.user_name.trim()) return post.user_name.trim();
  const user = session.users()[post.user_id];
  return user ? displayNameOf(user) : post.user_id.slice(0, 8);
}

function homePostAvatar(post: HomePost, session: Session): string | null {
  return post.avatar_url ?? session.users()[post.user_id]?.avatar_url ?? null;
}

function homePostBody(post: HomePost): string {
  const quote = post.quote;
  const content = post.content;
  if (!quote) return content;
  const reSuffix = `\n\nRE: <${quote.uri}>`;
  if (content.endsWith(reSuffix)) return content.slice(0, -reSuffix.length);
  if (content === `<${quote.uri}>`) return "";
  const suffix = `\n\n<${quote.uri}>`;
  if (content.endsWith(suffix)) return content.slice(0, -suffix.length);
  return content;
}

function HomeImageCard(props: {
  media: () => HomeMedia;
  index: () => number;
  postId: string;
  session: Session;
}) {
  const session = props.session;
  const failed = signal(false);
  const revealed = linkedSignal(() => {
    props.media().url;
    return false;
  });
  const sensitive = () => props.media().is_sensitive;
  const covered = () => sensitive() && !revealed();
  const blurhash = () => blurhashDataUrl(props.media().blurhash);
  const url = () => {
    const raw = props.media().url;
    const resolved = session.resolveUrl(raw);
    if (raw.startsWith("/api/home/images/")) {
      return `${resolved}${resolved.includes("?") ? "&" : "?"}thumbnail=true`;
    }
    return resolved;
  };
  const height = () =>
    attachmentImageHeight({
      width: props.media().width,
      height: props.media().height,
    });
  const label = () =>
    props.media().description || props.media().name || t("chat.attachment");
  return (
    <View
      testID={`home-image-${props.postId}-${props.index()}`}
      class="gap-1"
    >
      <If when={covered()}>
        <View
          testID={`home-sensitive-cover-${props.postId}-${props.index()}`}
          onPress={() => revealed.set(true)}
          role="button"
          accessibilityLabel={t("chat.sensitiveImage")}
          class={
            blurhash() !== null
              ? "relative items-center justify-center overflow-hidden rounded-xl border border-border active:opacity-80"
              : "items-center justify-center gap-1 overflow-hidden rounded-xl border border-border bg-secondary active:opacity-80"
          }
          style={{ width: 260, height: height(), position: "relative" }}
        >
          <If when={blurhash() !== null}>
            <Image
              testID={`home-blurhash-${props.postId}-${props.index()}`}
              src={blurhash() ?? undefined}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100%",
                height: "100%",
                objectFit: "fill",
                pointerEvents: "none",
              }}
            />
            <View class="items-center justify-center gap-0.5 rounded-lg bg-background/85 px-3 py-1.5">
              <Text class="text-sm font-medium text-foreground">
                {t("chat.sensitiveImage")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("chat.showSensitive")}
              </Text>
            </View>
          </If>
          <If when={blurhash() === null}>
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("chat.sensitiveImage")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("chat.showSensitive")}
            </Text>
          </If>
        </View>
      </If>
      <If when={!covered()}>
        <If when={!failed()}>
          <View class="overflow-hidden rounded-xl border border-border" style={{ width: 260 }}>
            <Image
              testID={`home-image-view-${props.postId}-${props.index()}`}
              src={url()}
              placeholder={blurhash() ?? undefined}
              onError={() => failed.set(true)}
              accessibilityLabel={label()}
              style={{ width: 260, height: height() }}
            />
          </View>
        </If>
        <If when={failed()}>
          <View
            class="items-center justify-center rounded-xl border border-border bg-secondary"
            style={{ width: 260, height: 96 }}
          >
            <Text class="text-xs text-muted-foreground">
              {t("chat.attachmentImageFailed")}
            </Text>
          </View>
        </If>
        <If when={sensitive()}>
          <UiButton
            variant="ghost"
            size="sm"
            class="self-start"
            testID={`home-sensitive-hide-${props.postId}-${props.index()}`}
            onPress={() => revealed.set(false)}
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {t("chat.hideSensitive")}
            </Text>
          </UiButton>
        </If>
      </If>
      <If when={props.media().description.trim() !== ""}>
        <Text class="text-xs text-muted-foreground">
          {props.media().description}
        </Text>
      </If>
    </View>
  );
}

function HomePostRow(props: {
  item: () => HomePost;
  session: Session;
  inThread?: boolean;
  onDelete: (id: string) => void;
  onReply: (post: HomePost) => void;
  onQuote: (post: HomePost) => void;
  onOpenPost: (post: HomePost) => void;
  onOpenProfile: (actorId: string) => void;
  onChanged: () => void;
}) {
  const session = props.session;
  const pending = signal(false);
  const editing = signal(false);
  const editText = signal("");
  const editBusy = signal(false);
  const editError = signal<string | null>(null);
  const reactionOpen = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionTab = linkedSignal<"emoji" | "kitchen">(() => {
    props.item().id;
    return "emoji";
  });
  const name = () => homePostName(props.item(), session);
  const quotePost = () => props.item().quote?.post ?? null;
  const isMine = () => {
    const currentMe = session.me();
    return currentMe !== null && props.item().user_id === currentMe.id;
  };
  const canQuote = () =>
    props.item().apub &&
    (props.item().visibility === "public" || props.item().visibility === "unlisted");
  const openExternal = (uri: string) => {
    if (!uri) return;
    void openUrl(uri).catch((error) => {
      session.notice.set(error instanceof Error ? error.message : String(error));
    });
  };
  const openQuotePost = () => {
    const quoted = quotePost();
    if (!quoted) return;
    if (quoted.remote) openExternal(props.item().quote?.uri ?? "");
    else props.onOpenPost(quoted);
  };
  const beginEdit = () => {
    editText.set(props.item().content);
    editError.set(null);
    editing.set(true);
  };
  const cancelEdit = () => {
    if (editBusy()) return;
    editing.set(false);
    editError.set(null);
  };
  const saveEdit = async () => {
    if (editBusy()) return;
    const text = editText().trim();
    if (!text) return;
    editBusy.set(true);
    editError.set(null);
    const result = await session.editHomePost(props.item().id, text);
    editBusy.set(false);
    if (result.ok) {
      editing.set(false);
      props.onChanged();
    } else {
      editError.set(result.error ?? t("home.editError"));
    }
  };
  const confirmDelete = async () => {
    const id = props.item().id;
    const result = await showConfirm({
      title: t("home.deleteConfirmTitle"),
      description: t("home.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("home.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (result.action === "delete") props.onDelete(id);
  };
  const react = async (
    reaction: string,
    remove: boolean,
    emojiId?: string | null,
  ) => {
    if (pending()) return;
    pending.set(true);
    const result = await session.setHomeReaction(
      props.item().id,
      reaction,
      remove,
      emojiId,
    );
    pending.set(false);
    if (result.ok) props.onChanged();
  };
  const toggleLike = async () => {
    const reaction = "❤️";
    const remove =
      reactionKey(props.item().my_reaction ?? "") === reactionKey(reaction) ||
      (props.item().liked && props.item().my_reaction === null);
    await react(reaction, remove, null);
  };
  const chooseReaction = (reaction: string, emojiId?: string | null) => {
    const mine = props.item().my_reaction;
    const remove =
      (mine !== null && reactionKey(mine) === reactionKey(reaction)) ||
      (reactionKey(reaction) === "❤️" &&
        props.item().liked &&
        mine === null);
    void react(reaction, remove, emojiId ?? null);
    reactionOpen.set(false);
  };
  const toggleRepost = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await session.toggleHomeRepost(
      props.item().id,
      props.item().reposted,
    );
    pending.set(false);
    if (result.ok) props.onChanged();
  };
  const actionText = (label: string, count: number) =>
    count > 0 ? `${label} · ${count}` : label;
  return (
    <View
      testID={`home-post-${props.item().id}`}
      class="gap-2 border-b border-border px-4 py-3"
    >
      <View class="flex-row items-start gap-3">
        <View
          testID={`home-author-avatar-${props.item().id}`}
          onPress={() => props.onOpenProfile(props.item().user_id)}
          role="button"
          accessibilityLabel={t("apub.openAuthorProfile", { author: name() })}
          class="rounded-full active:opacity-70"
        >
          <Avatar
            class="size-9 rounded-full"
            name={name()}
            src={homePostAvatar(props.item(), session)}
            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
          />
        </View>
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-baseline gap-2">
            <Text
              testID={`home-author-name-${props.item().id}`}
              onPress={() => props.onOpenProfile(props.item().user_id)}
              class="text-sm font-semibold text-foreground"
            >
              {name()}
            </Text>
            <Text class="text-xs text-muted-foreground">@{props.item().user_name}</Text>
            <Text class="text-xs text-muted-foreground">
              {formatTimestamp(props.item().created_at)}
            </Text>
            <If when={props.item().visibility !== null || props.item().apub || props.item().remote}>
              <Text class="text-xs font-medium text-primary">
                {homeVisibilityLabel(props.item())}
              </Text>
            </If>
            <If when={props.item().channel_name !== null && props.item().channel_name !== ""}>
              <Text class="text-xs text-muted-foreground">
                #{props.item().channel_name ?? ""}
              </Text>
            </If>
          </View>
          <If when={!props.inThread && props.item().parent !== null}>
            <View class="gap-0.5 border-l-2 border-border pl-2">
              <Text class="text-xs text-muted-foreground">
                {t("home.replyTo", {
                  name: props.item().parent
                    ? homePostName(props.item().parent!, session)
                    : "",
                })}
              </Text>
              <Text class="text-xs text-muted-foreground line-clamp-2">
                {props.item().parent?.content ?? ""}
              </Text>
            </View>
          </If>
          <If when={editing()}>
            <View testID={`home-edit-form-${props.item().id}`} class="gap-1.5">
              <TextField
                testID={`home-edit-input-${props.item().id}`}
                value={editText()}
                multiline
                maxLength={1000}
                onChange={(event) => editText.set(event.value)}
                style={{ minHeight: 60, maxHeight: 160 }}
              />
              <If when={editError() !== null}>
                <Text class="text-xs text-destructive">{editError() ?? ""}</Text>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <UiButton
                  variant="primary"
                  size="sm"
                  testID={`home-edit-save-${props.item().id}`}
                  disabled={editBusy() || editText().trim() === ""}
                  onPress={() => void saveEdit()}
                >
                  <Text class="text-xs font-medium text-primary-foreground">
                    {editBusy() ? t("home.editSaving") : t("home.editSave")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="sm"
                  testID={`home-edit-cancel-${props.item().id}`}
                  disabled={editBusy()}
                  onPress={cancelEdit}
                >
                  <Text class="text-xs font-medium text-muted-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
              </View>
            </View>
          </If>
          <If when={!editing() && homePostBody(props.item()).trim() !== ""}>
            <MfmContent
              content={() => homePostBody(props.item())}
              session={session}
              emojis={() => props.item().emojis}
            />
            <LinkPreviews
              content={() => homePostBody(props.item())}
              excludeUrl={() => props.item().quote?.uri ?? null}
              limit={1}
              session={session}
            />
          </If>
          <If when={props.item().quote !== null}>
            <View
              testID={`home-quote-card-${props.item().id}`}
              class="gap-1.5 rounded-xl border border-border bg-card p-3"
            >
              <If when={quotePost() !== null}>
                <View
                  testID={`home-quote-author-${props.item().id}`}
                  onPress={() => props.onOpenProfile(quotePost()!.user_id)}
                  role="button"
                  accessibilityLabel={t("apub.openAuthorProfile", {
                    author: homePostName(quotePost()!, session),
                  })}
                  class="flex-row items-center gap-2 rounded-xl active:opacity-70"
                >
                  <Avatar
                    class="size-7 rounded-full"
                    name={homePostName(quotePost()!, session)}
                    src={homePostAvatar(quotePost()!, session)}
                    fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
                  />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-sm font-semibold text-foreground line-clamp-1">
                      {homePostName(quotePost()!, session)}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      @{quotePost()!.user_name}
                    </Text>
                  </View>
                </View>
                <If when={homePostBody(quotePost()!).trim() !== ""}>
                  <MfmContent
                    content={() => homePostBody(quotePost()!)}
                    session={session}
                    emojis={() => quotePost()!.emojis}
                  />
                </If>
                <If when={quotePost()!.media.length > 0}>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={quotePost()!.media.map((media, index) => ({ media, index }))}
                      key={(entry) => `${entry.media.url}:${entry.index}`}
                    >
                      {(entry) => (
                        <HomeImageCard
                          media={() => entry().media}
                          index={() => entry().index}
                          postId={`quote-${props.item().id}`}
                          session={session}
                        />
                      )}
                    </Each>
                  </View>
                </If>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {formatTimestamp(quotePost()!.created_at)}
                  </Text>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    testID={`home-quote-open-${props.item().id}`}
                    onPress={openQuotePost}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {t("home.open")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={quotePost() === null}>
                <Text class="text-xs text-muted-foreground">
                  {t("home.quoteUnavailable")}
                </Text>
                <If when={!(props.item().quote?.local ?? false)}>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    class="self-start"
                    testID={`home-quote-external-${props.item().id}`}
                    onPress={() => openExternal(props.item().quote?.uri ?? "")}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {t("home.openQuotedPost")}
                    </Text>
                  </UiButton>
                </If>
              </If>
            </View>
          </If>
          <If when={props.item().media.length > 0}>
            <View
              testID={`home-images-${props.item().id}`}
              class="flex-row flex-wrap gap-2 pt-1"
            >
              <Each
                of={props.item().media.map((media, index) => ({ media, index }))}
                key={(entry) => `${entry.media.url}:${entry.index}`}
              >
                {(entry) => (
                  <HomeImageCard
                    media={() => entry().media}
                    index={() => entry().index}
                    postId={props.item().id}
                    session={session}
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={props.item().reactions.length > 0}>
            <View class="flex-row flex-wrap gap-1 pt-1">
              <Each
                of={props.item().reactions}
                key={(reaction) => reaction.reaction}
              >
                {(reaction) => (
                  <Button
                    onPress={() =>
                      void react(
                        reaction().reaction,
                        reaction().selected,
                        reaction().emoji?.image_id ?? null,
                      )
                    }
                    disabled={pending()}
                    selected={reaction().selected}
                    accessibilityLabel={`${reaction().reaction} ${reaction().count}`}
                    class={
                      reaction().selected
                        ? "flex-row items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 active:opacity-70 disabled:opacity-50"
                        : "flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 active:opacity-70 disabled:opacity-50"
                    }
                  >
                    <ReactionEmojiView emoji={reaction().reaction} session={session} />
                    <Text class="text-xs font-medium text-foreground">
                      {reaction().count}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
          <View class="flex-row flex-wrap items-center gap-1 pt-1">
            <If when={!props.inThread}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-open-${props.item().id}`}
                onPress={() => props.onOpenPost(props.item())}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("home.open")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-reply-${props.item().id}`}
              onPress={() => props.onReply(props.item())}
              accessibilityLabel={t("home.reply")}
            >
              <Text class="text-xs font-medium text-primary">
                {actionText(t("home.reply"), props.item().replies)}
              </Text>
            </UiButton>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-repost-${props.item().id}`}
              onPress={() => void toggleRepost()}
              disabled={
                pending() || props.item().visibility === "followers"
              }
              selected={props.item().reposted}
              accessibilityLabel={
                props.item().reposted ? t("home.undoRepost") : t("home.repost")
              }
            >
              <Text
                class={
                  props.item().reposted
                    ? "text-xs font-medium text-primary"
                    : "text-xs font-medium text-muted-foreground"
                }
              >
                {actionText(
                  props.item().reposted ? t("home.undoRepost") : t("home.repost"),
                  props.item().reposts,
                )}
              </Text>
            </UiButton>
            <If when={canQuote() && !editing()}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-quote-${props.item().id}`}
                onPress={() => props.onQuote(props.item())}
                disabled={pending()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("home.quote")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-like-${props.item().id}`}
              onPress={() => void toggleLike()}
              disabled={pending()}
              selected={props.item().liked}
              accessibilityLabel={props.item().liked ? t("home.liked") : t("home.like")}
            >
              <Text
                class={
                  props.item().liked
                    ? "text-xs font-medium text-primary"
                    : "text-xs font-medium text-muted-foreground"
                }
              >
                {actionText(
                  props.item().liked ? t("home.liked") : t("home.like"),
                  props.item().likes,
                )}
              </Text>
            </UiButton>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-react-${props.item().id}`}
              onPress={() => {
                reactionTab.set("emoji");
                reactionOpen.set(true);
              }}
              accessibilityLabel={t("home.react")}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("home.react")}
              </Text>
            </UiButton>
            <If when={isMine() && !editing()}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-edit-${props.item().id}`}
                onPress={beginEdit}
              >
                <Text class="text-xs font-medium text-primary">{t("home.edit")}</Text>
              </UiButton>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => void confirmDelete()}
              >
                <Text class="text-xs font-medium text-destructive">{t("home.delete")}</Text>
              </UiButton>
            </If>
          </View>
        </View>
      </View>
      <ReactionPickerSheet
        session={session}
        open={reactionOpen}
        tab={reactionTab}
        title={t("home.react")}
        testIDPrefix={`home-react-${props.item().id}`}
        onPick={(value) => chooseReaction(value, null)}
      />
    </View>
  );
}

function ApubInlineEmoji(props: {
  name: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const failed = signal(false);
  const source = () => {
    const map = props.emojis?.();
    const embedded = map?.[props.name] ?? map?.[`:${props.name}:`];
    if (!embedded?.url) return null;
    return {
      src: props.session.resolveUrl(embedded.url),
      width: embedded.width ?? 0,
      height: embedded.height ?? 0,
    };
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <Text>
      <If when={image() !== null}>
        <Image
          testID={`apub-emoji-image-${props.name}`}
          src={image()!.src}
          onError={() => failed.set(true)}
          accessibilityLabel={`:${props.name}:`}
          copyText={`:${props.name}:`}
          style={{ width: size().width, height: size().height, verticalAlign: "middle" }}
        />
      </If>
      <If when={image() === null}>
        <Text>{`:${props.name}:`}</Text>
      </If>
    </Text>
  );
}

function ApubEmojiText(props: {
  text: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  class?: string;
  testID?: string;
}) {
  return (
    <Text testID={props.testID} class={props.class}>
      <Each of={splitEmojiText(props.text())} key="index">
        {(segment) => (
          <Text>
            <If when={segment().kind === "emoji"}>
              <ApubInlineEmoji
                name={segment().name}
                session={props.session}
                emojis={props.emojis}
              />
            </If>
            <If when={segment().kind === "text"}>
              <Text>{segment().text}</Text>
            </If>
          </Text>
        )}
      </Each>
    </Text>
  );
}

function apubHost(actorId: string): string {
  try {
    const url = new URL(actorId);
    return url.protocol === "https:" ? url.host : "";
  } catch {
    return "";
  }
}

function apubHandle(userName: string, actorId: string, remote: boolean): string {
  if (!remote) return `@${userName}`;
  const host = apubHost(actorId);
  if (host && userName.endsWith(`@${host}`)) return `@${userName}`;
  return host ? `@${userName}@${host}` : `@${userName}`;
}

function apubAvatarUrl(
  avatar: { image_id: string } | null,
  avatarUrl: string | null,
  remote: boolean,
  userId: string,
  session: Session,
): string | null {
  if (remote && avatar && /^[a-f0-9]{64}$/.test(avatar.image_id)) {
    return session.resolveUrl(`/api/activitypub/emoji-images/${avatar.image_id}`);
  }
  if (avatarUrl) return session.resolveUrl(avatarUrl);
  if (!remote) {
    const user = session.users()[userId];
    if (user?.avatar_url) return session.resolveUrl(user.avatar_url);
  }
  return null;
}

function apubJoinedDate(createdAt: string | null): string | null {
  if (!createdAt) return null;
  const date = parseTimestamp(createdAt);
  if (!date) return null;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

function ApubSearchResult(props: {
  user: () => ApubSearchUser;
  index: () => number;
  session: Session;
  follow: () => ApubFollow | undefined;
  busyActor: () => string | null;
  canFollow: () => boolean;
  onOpen: (actorId: string) => void;
  onToggleFollow: (user: ApubSearchUser, follow: ApubFollow | undefined) => void;
}) {
  const session = props.session;
  const displayName = () =>
    props.user().display_name.trim() || props.user().user_name.trim();
  const joined = () => apubJoinedDate(props.user().created_at);
  const busy = () => props.busyActor() === props.user().id;
  const followLabel = () => (props.follow() ? t("apub.unfollow") : t("apub.follow"));
  const open = () => props.onOpen(props.user().id);
  return (
    <View
      testID={`apub-search-user-${props.index()}`}
      class="gap-2 rounded-xl border border-border bg-background p-3"
    >
      <View class="flex-row items-center gap-3">
        <View
          testID={`apub-search-open-${props.index()}`}
          onPress={open}
          role="button"
          accessibilityLabel={`${t("apub.openProfile")}: ${displayName()}`}
          class="min-w-0 flex-1 flex-row items-center gap-3 rounded-xl active:opacity-70"
        >
          <Avatar
            class="size-10 rounded-full"
            name={displayName()}
            src={apubAvatarUrl(
              props.user().avatar,
              props.user().avatar_url,
              props.user().remote,
              props.user().id,
              session,
            )}
            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
          />
          <View class="min-w-0 flex-1 gap-0.5">
            <ApubEmojiText
              testID={`apub-search-name-${props.index()}`}
              text={displayName}
              session={session}
              emojis={() => props.user().emojis}
              class="text-sm font-semibold text-foreground"
            />
            <Text
              testID={`apub-search-handle-${props.index()}`}
              class="text-xs text-muted-foreground"
            >
              {apubHandle(props.user().user_name, props.user().id, props.user().remote)}
            </Text>
          </View>
        </View>
      </View>
      <If when={joined() !== null}>
        <Text class="text-xs text-muted-foreground">
          {t("apub.joinedAt", { date: joined() ?? "" })}
        </Text>
      </If>
      <If when={props.user().remote}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="sm"
            testID={`apub-search-follow-${props.index()}`}
            onPress={() => props.onToggleFollow(props.user(), props.follow())}
            disabled={busy() || !props.canFollow()}
            accessibilityLabel={followLabel()}
          >
            <Text class="text-xs font-medium text-primary-foreground">
              {busy() ? "…" : followLabel()}
            </Text>
          </UiButton>
          <If when={props.follow() !== undefined}>
            <Text
              testID={`apub-search-status-${props.index()}`}
              class="text-xs text-muted-foreground"
            >
              {props.follow()!.accepted ? t("apub.following") : t("apub.followPending")}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function HomeProfileView(props: {
  session: Session;
  actorId: () => string;
  refreshTick: () => number;
  federationEnabled: () => boolean;
  controlsLoaded: () => boolean;
  controlsLoading: () => boolean;
  controlsError: () => string | null;
  onRetryControls: () => void;
  onFollowChanged: () => void;
  onOpenSettings?: () => void;
  selfProfileVersion: () => number;
  onBack: () => void;
  onOpenPost: (post: HomePost) => void;
  onOpenProfile: (actorId: string) => void;
  onReply: (post: HomePost) => void;
  onQuote: (post: HomePost) => void;
  onChanged: () => void;
  onDelete: (id: string) => void;
}) {
  const session = props.session;
  const account = resource(() => props.actorId(), async (actor, info) => {
    const result = await session.fetchApubAccount(actor, info.signal);
    if (!result.ok || !result.account) {
      throw new Error(result.error ?? t("apub.profileUnavailable"));
    }
    return result.account;
  });
  const page = resource(() => props.actorId(), async (actor, info) => {
    const result = await session.fetchHomeTimeline("social", null, actor, info.signal);
    if (!result.ok || !result.posts) {
      throw new Error(result.error ?? t("apub.postsError"));
    }
    return result.posts;
  });
  const posts = linkedSignal<HomePost[]>(() => page() ?? []);
  const loadingMore = linkedSignal(() => {
    page();
    return false;
  });
  const loadMoreError = linkedSignal<string | null>(() => {
    page();
    return null;
  });
  const exhausted = linkedSignal(() => {
    page();
    return false;
  });
  const followBusy = signal(false);
  const followError = signal<string | null>(null);
  let alive = true;
  let loadMoreAbort: AbortController | null = null;
  effect(() => () => {
    alive = false;
    loadMoreAbort?.abort();
  });
  let seenTick = props.refreshTick();
  effect(() => {
    const tick = props.refreshTick();
    if (tick === seenTick) return;
    seenTick = tick;
    void Promise.resolve().then(() => {
      if (!alive) return;
      loadMoreAbort?.abort();
      account.refetch();
      page.refetch();
    });
  });
  let seenSelfVersion = props.selfProfileVersion();
  effect(() => {
    const version = props.selfProfileVersion();
    if (version === seenSelfVersion) return;
    seenSelfVersion = version;
    void Promise.resolve().then(() => {
      if (!alive) return;
      account.refetch();
      page.refetch();
    });
  });
  const accountFailed = () => Boolean(account.error());
  const postsFailed = () => Boolean(page.error());
  const postsLoading = () =>
    page.state() === "pending" || page.state() === "unresolved";
  const accountLoading = () =>
    account.state() === "pending" || account.state() === "unresolved";
  const openOriginal = () => {
    const url = account()?.url ?? "";
    if (!url.startsWith("https://")) return;
    void openUrl(url).catch((failure) => {
      session.notice.set(failure instanceof Error ? failure.message : String(failure));
    });
  };
  const toggleFollow = async () => {
    const current = account();
    if (!current || !current.remote || followBusy()) return;
    const removing = current.following !== null;
    followBusy.set(true);
    followError.set(null);
    const result = removing
      ? await session.unfollowApubActor(current.id)
      : await session.followApubActor(current.id);
    if (!alive) return;
    if (!result.ok) {
      followBusy.set(false);
      followError.set(t("apub.followError"));
      return;
    }
    account.mutate({ ...current, following: removing ? null : false });
    followBusy.set(false);
    props.onFollowChanged();
    void account.refetch();
  };
  const loadMore = async () => {
    if (loadingMore() || posts().length === 0) return;
    const actor = props.actorId();
    const last = posts()[posts().length - 1];
    const controller = new AbortController();
    loadMoreAbort?.abort();
    loadMoreAbort = controller;
    loadingMore.set(true);
    loadMoreError.set(null);
    const result = await session.fetchHomeTimeline(
      "social",
      homeEntryId(last),
      actor,
      controller.signal,
    );
    if (!alive || props.actorId() !== actor) return;
    loadMoreAbort = null;
    loadingMore.set(false);
    if (!result.ok || !result.posts) {
      loadMoreError.set(t("apub.postsError"));
      return;
    }
    if (result.posts.length === 0) {
      exhausted.set(true);
      return;
    }
    const current = posts();
    const ids = new Set(current.map(homeEntryId));
    posts.set([
      ...current,
      ...result.posts.filter((post) => !ids.has(homeEntryId(post))),
    ]);
  };
  const followStatusLabel = (current: ApubAccount) =>
    current.following ? t("apub.following") : t("apub.followPending");
  const followButtonLabel = (current: ApubAccount) =>
    current.following !== null ? t("apub.unfollow") : t("apub.follow");
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center justify-between border-b border-border px-4 py-2">
        <UiButton
          variant="ghost"
          size="sm"
          testID="profile-back"
          onPress={props.onBack}
        >
          <Text class="text-sm font-medium text-muted-foreground">
            ‹ {t("home.back")}
          </Text>
        </UiButton>
        <Text class="text-sm font-semibold text-foreground">{t("apub.profile")}</Text>
        <View class="w-12" />
      </View>
      <List
        testID="profile-list"
        class="flex-1"
        each={posts()}
        keyExtractor={(post) => homeEntryId(post)}
        alignment="top"
        contentClass="pb-6"
        header={
          <View>
            <View testID="profile-account" class="gap-3 border-b border-border p-4">
              <If when={account()}>
                {(current) => (
                  <View testID="profile-account-card" class="gap-3">
                    <View class="flex-row items-center gap-3">
                      <Avatar
                        class="size-16 rounded-full"
                        name={current().display_name.trim() || current().user_name}
                        src={apubAvatarUrl(
                          current().avatar,
                          current().avatar_url,
                          current().remote,
                          current().id,
                          session,
                        )}
                        fallbackClass="items-center justify-center rounded-full bg-secondary text-base font-semibold text-secondary-foreground"
                      />
                      <View class="min-w-0 flex-1 gap-0.5">
                        <ApubEmojiText
                          testID="profile-name"
                          text={() =>
                            current().display_name.trim() || current().user_name
                          }
                          session={session}
                          emojis={() => current().emojis}
                          class="text-lg font-semibold text-foreground"
                        />
                        <Text
                          testID="profile-handle"
                          class="text-sm text-muted-foreground"
                        >
                          {apubHandle(
                            current().user_name,
                            current().id,
                            current().remote,
                          )}
                        </Text>
                      </View>
                    </View>
                    <If when={current().summary.trim() !== ""}>
                      <View testID="profile-summary">
                        <MfmContent
                          content={() => current().summary}
                          session={session}
                          emojis={() => current().emojis}
                        />
                      </View>
                    </If>
                    <If when={current().remote}>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <UiButton
                          variant="primary"
                          size="sm"
                          testID="profile-follow"
                          onPress={() => void toggleFollow()}
                          disabled={
                            followBusy() ||
                            !props.federationEnabled() ||
                            props.controlsError() !== null ||
                            props.controlsLoading()
                          }
                          accessibilityLabel={followButtonLabel(current())}
                        >
                          <Text class="text-xs font-medium text-primary-foreground">
                            {followBusy() ? "…" : followButtonLabel(current())}
                          </Text>
                        </UiButton>
                        <If when={current().following !== null}>
                          <Text
                            testID="profile-follow-status"
                            class="text-xs text-muted-foreground"
                          >
                            {followStatusLabel(current())}
                          </Text>
                        </If>
                      </View>
                      <If when={followError() !== null}>
                        <Text testID="profile-follow-error" class="text-xs text-destructive">
                          {followError() ?? ""}
                        </Text>
                      </If>
                      <If
                        when={
                          props.controlsError() !== null
                        }
                      >
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-xs text-destructive">
                            {props.controlsError() ?? ""}
                          </Text>
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID="profile-controls-retry"
                            onPress={props.onRetryControls}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("common.retry")}
                            </Text>
                          </UiButton>
                        </View>
                      </If>
                      <If
                        when={
                          props.controlsLoaded() &&
                          props.controlsError() === null &&
                          !props.controlsLoading() &&
                          !props.federationEnabled()
                        }
                      >
                        <Text class="text-xs text-muted-foreground">
                          {t("apub.federationDisabled")}
                        </Text>
                      </If>
                    </If>
                    <If
                      when={
                        !current().remote &&
                        current().id === (session.me()?.id ?? "")
                      }
                    >
                      <UiButton
                        variant="secondary"
                        size="sm"
                        class="self-start"
                        testID="profile-edit"
                        onPress={() => props.onOpenSettings?.()}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {t("apub.profileEdit.editProfile")}
                        </Text>
                      </UiButton>
                    </If>
                    <If
                      when={
                        current().remote &&
                        (current().url ?? "").startsWith("https://")
                      }
                    >
                      <UiButton
                        variant="secondary"
                        size="sm"
                        class="self-start"
                        testID="profile-original"
                        onPress={openOriginal}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {t("apub.originalProfile")}
                        </Text>
                      </UiButton>
                    </If>
                  </View>
                )}
              </If>
              <If when={account() === undefined && accountFailed()}>
                <View class="items-center justify-center gap-2 py-4">
                  <Text class="text-sm text-destructive">
                    {t("apub.profileUnavailable")}
                  </Text>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="profile-account-retry"
                    onPress={() => account.refetch()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("common.retry")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If
                when={
                  account() === undefined &&
                  !accountFailed() &&
                  accountLoading()
                }
              >
                <Text class="text-sm text-muted-foreground">
                  {t("apub.loadingProfile")}
                </Text>
              </If>
            </View>
            <View class="flex-row items-center gap-2 px-4 pb-2 pt-4">
              <Text class="text-sm font-semibold text-foreground">
                {t("apub.posts")}
              </Text>
            </View>
            <If when={page() === undefined && postsLoading()}>
              <View class="items-center justify-center p-6">
                <Text class="text-sm text-muted-foreground">{t("home.loading")}</Text>
              </View>
            </If>
            <If when={page() === undefined && postsFailed()}>
              <View class="items-center justify-center gap-2 p-6">
                <Text class="text-sm text-destructive">{t("apub.postsError")}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-posts-retry"
                  onPress={() => page.refetch()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If when={posts().length === 0 && !postsLoading() && !postsFailed()}>
              <View class="items-center justify-center p-6">
                <Text class="text-sm text-muted-foreground">{t("apub.noPosts")}</Text>
              </View>
            </If>
          </View>
        }
        footer={
          <View class="gap-2 p-4">
            <If when={postsFailed() && posts().length > 0}>
              <View class="items-center justify-center gap-2">
                <Text class="text-sm text-destructive">{t("apub.postsError")}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-posts-retry"
                  onPress={() => page.refetch()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If when={loadMoreError() !== null}>
              <View class="items-center justify-center gap-2">
                <Text class="text-sm text-destructive">{loadMoreError() ?? ""}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-load-more-retry"
                  onPress={() => void loadMore()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If
              when={
                posts().length > 0 &&
                !exhausted() &&
                !postsFailed() &&
                loadMoreError() === null
              }
            >
              <UiButton
                variant="secondary"
                size="md"
                testID="profile-load-more"
                onPress={() => void loadMore()}
                disabled={loadingMore()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {loadingMore() ? t("home.loading") : t("apub.loadMorePosts")}
                </Text>
              </UiButton>
            </If>
          </View>
        }
      >
        {(post) => (
          <HomePostRow
            item={post}
            session={session}
            onDelete={props.onDelete}
            onReply={props.onReply}
            onQuote={props.onQuote}
            onOpenPost={props.onOpenPost}
            onOpenProfile={props.onOpenProfile}
            onChanged={props.onChanged}
          />
        )}
      </List>
    </View>
  );
}

function HomeEmpty(props: { loading: () => boolean }) {
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">
        {props.loading() ? t("home.loading") : t("home.empty")}
      </Text>
    </View>
  );
}

interface PendingHomeImage {
  key: string;
  name: string;
  previewUrl: string;
  id: string | null;
  width: number;
  height: number;
  description: string;
  sensitive: boolean;
}

interface HomeTimelineState {
  timeline: HomeTimeline;
  lastHead: HomePost[];
  visibleIds: string[];
  scrollY: number;
  busy: boolean;
  queued: boolean;
}

export function HomePane(props: {
  session: Session;
  onOpenSettings?: () => void;
  onBack?: () => void;
  openRequest?: Signal<{
    kind: "post" | "profile";
    id: string;
    nonce: number;
  } | null>;
}) {
  const session = props.session;
  const timeline = signal<HomeTimeline>("home");
  const posts = signal<HomePost[]>([]);
  const loading = signal(true);
  const loadingMore = signal(false);
  const error = signal<string | null>(null);
  const newPosts = signal(0);
  const composer = signal("");
  const visibility = signal<HomeVisibility>("unlisted");
  const apub = signal(true);
  const posting = signal(false);
  const replyTarget = signal<HomePost | null>(null);
  const quoteTarget = signal<HomePost | null>(null);
  const selectedPostId = signal<string | null>(null);
  const profileActor = signal<string | null>(null);
  const profileReturnPost = signal("");
  const profileRefreshTick = signal(0);
  const searchOpen = signal(false);
  const searchQuery = signal("");
  const searchResults = signal<ApubSearchUser[] | null>(null);
  const searchPending = signal(false);
  const searchError = signal<string | null>(null);
  const apubFollows = signal<ApubFollow[]>([]);
  const apubFederationEnabled = signal(false);
  const apubControlsLoaded = signal(false);
  const apubControlsLoading = signal(false);
  const apubControlsError = signal<string | null>(null);
  const followBusyActor = signal<string | null>(null);
  const followActionError = signal<string | null>(null);
  let apubSearchVersion = 0;
  const pendingImages = signal<PendingHomeImage[]>([]);
  const imagesUploading = signal(false);
  const homeEmojiOpen = signal(false);
  const imageError = signal<string | null>(null);
  let imageKeySeq = 0;
  let listRef: ListRef | null = null;
  let timelineState: HomeTimelineState | null = null;
  const detail = resource(selectedPostId, async (id) => {
    if (!id) return [];
    const result = await session.fetchHomeThread(id);
    if (!result.ok || !result.posts) {
      throw new Error(result.error ?? t("home.postUnavailable"));
    }
    return result.posts;
  });
  const detailError = () => {
    const failed = detail.error();
    if (!failed) return null;
    return failed instanceof Error ? failed.message : String(failed);
  };

  const allPosts = () => posts();
  const isLoading = () => loading() || loadingMore();
  const loadError = () => {
    if (error()) return error();
    const failed = detail.error();
    if (failed) return failed instanceof Error ? failed.message : String(failed);
    return null;
  };
  const lastId = () => {
    const list = allPosts();
    if (list.length === 0) return null;
    const last = list[list.length - 1];
    return homeEntryId(last);
  };

  async function refreshTimeline(state: HomeTimelineState, retain: boolean) {
    if (timelineState !== state) return;
    if (state.busy) {
      if (retain) state.queued = true;
      return;
    }
    state.busy = true;
    try {
      const current = posts();
      const fetched = await session.fetchHomeTimeline(state.timeline, null);
      if (timelineState !== state) return;
      if (!fetched.ok || !fetched.posts) {
        error.set(fetched.error ?? t("home.empty"));
        return;
      }
      const head = fetched.posts;
      const headIds = new Set(head.map(homeEntryId));
      const complete = head.length < 50;
      const checkedIds = retain && current.length > 0 ? state.visibleIds.slice(0, 100) : [];
      const missingIds = complete
        ? []
        : checkedIds.filter((id) => !headIds.has(id));
      let checked: HomePost[] = [];
      let checkedOk = true;
      if (missingIds.length > 0) {
        const result = await session.fetchHomeEntries(missingIds, state.timeline);
        if (timelineState !== state) return;
        if (!result.ok || !result.posts) {
          checkedOk = false;
        } else {
          checked = result.posts;
        }
      }
      const atTop = state.scrollY < 80;
      const previous = state.lastHead.length > 0 ? state.lastHead : current;
      const added =
        retain && current.length > 0 ? countNewHomePosts(head, previous) : 0;
      if (!atTop && added > 0) {
        newPosts.update((count) => count + added);
      }
      state.lastHead = head;
      if (atTop) newPosts.set(0);
      const rows = retain
        ? mergeHomeTimelineWindow(
            current,
            head,
            complete ? current.map(homeEntryId) : checkedOk ? checkedIds : [],
            checked,
            complete || atTop,
          )
        : head;
      posts.set(rows);
      error.set(null);
      if (atTop && added > 0) {
        state.scrollY = 0;
        listRef?.scrollToOffset({ offset: 0, animated: false });
      }
    } catch (failure) {
      if (timelineState === state) {
        error.set(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (timelineState === state) {
        state.busy = false;
        if (!retain) loading.set(false);
        if (state.queued) {
          state.queued = false;
          void refreshTimeline(state, true);
        }
      }
    }
  }

  const requestTimelineRefresh = (retain: boolean) => {
    const state = timelineState;
    if (!state) return;
    if (state.busy) {
      if (retain) state.queued = true;
      return;
    }
    void refreshTimeline(state, retain);
  };

  effect(() => {
    const current = timeline();
    let state: HomeTimelineState | null = null;
    untracked(() => {
      posts.set([]);
      loading.set(true);
      loadingMore.set(false);
      error.set(null);
      newPosts.set(0);
      listRef?.scrollToOffset({ offset: 0, animated: false });
      state = {
        timeline: current,
        lastHead: [],
        visibleIds: [],
        scrollY: 0,
        busy: false,
        queued: false,
      };
      timelineState = state;
      void refreshTimeline(state, false);
    });
    return () => {
      if (state && timelineState === state) timelineState = null;
    };
  });

  const loadMore = async () => {
    const state = timelineState;
    if (!state || loadingMore()) return;
    const list = posts();
    if (list.length === 0) return;
    const last = list[list.length - 1];
    const cursor = homeEntryId(last);
    loadingMore.set(true);
    error.set(null);
    const result = await session.fetchHomeTimeline(state.timeline, cursor);
    if (timelineState !== state) return;
    loadingMore.set(false);
    if (!result.ok || !result.posts) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    const current = posts();
    const ids = new Set(current.map(homeEntryId));
    posts.set([
      ...current,
      ...result.posts.filter((post) => !ids.has(homeEntryId(post))),
    ]);
  };

  const addHomeImages = async () => {
    if (imagesUploading() || posting()) return;
    const remaining = 10 - pendingImages().length;
    if (remaining <= 0) return;
    imageError.set(null);
    let picked;
    try {
      picked = await Picker.pickImages({ multiple: true, limit: remaining });
    } catch (failure) {
      imageError.set(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    if (picked.length === 0) return;
    imagesUploading.set(true);
    for (const pickedImage of picked) {
      const file = pickedImage.file;
      const contentType = file.type.trim() || "application/octet-stream";
      if (
        !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(contentType) ||
        file.size <= 0 ||
        file.size > 8 * 1024 * 1024 ||
        pendingImages().length >= 10
      ) {
        imageError.set(t("home.imageInvalid"));
        continue;
      }
      const key = `img-${++imageKeySeq}`;
      const previewUrl = URL.createObjectURL(file);
      pendingImages.update((list) => [
        ...list,
        {
          key,
          name: file.name,
          previewUrl,
          id: null,
          width: pickedImage.size.width,
          height: pickedImage.size.height,
          description: "",
          sensitive: false,
        },
      ]);
      const result = await session.uploadHomeImage(file);
      if (!result.ok || !result.image) {
        pendingImages.update((list) => list.filter((item) => item.key !== key));
        URL.revokeObjectURL(previewUrl);
        imageError.set(result.error ?? t("home.imageUploadFailed"));
        continue;
      }
      if (!pendingImages().some((item) => item.key === key)) {
        URL.revokeObjectURL(previewUrl);
        void session.discardHomeImage(result.image.id);
        continue;
      }
      const uploaded = result.image;
      pendingImages.update((list) =>
        list.map((item) =>
          item.key === key
            ? {
                ...item,
                id: uploaded.id,
                width: uploaded.width || item.width,
                height: uploaded.height || item.height,
              }
            : item,
        ),
      );
    }
    imagesUploading.set(false);
  };
  const updatePendingImage = (key: string, patch: Partial<PendingHomeImage>) => {
    pendingImages.update((list) =>
      list.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  };
  const removePendingImage = (key: string) => {
    const target = pendingImages().find((item) => item.key === key);
    if (!target) return;
    pendingImages.update((list) => list.filter((item) => item.key !== key));
    URL.revokeObjectURL(target.previewUrl);
    if (target.id) void session.discardHomeImage(target.id);
  };
  effect(() => {
    return () => {
      for (const image of pendingImages()) {
        URL.revokeObjectURL(image.previewUrl);
        if (image.id) void session.discardHomeImage(image.id);
      }
    };
  });

  const submit = async () => {
    const content = composer().trim();
    const images = pendingImages();
    if ((!content && images.length === 0) || posting() || imagesUploading()) return;
    if (images.some((image) => image.id === null)) return;
    posting.set(true);
    error.set(null);
    imageError.set(null);
    const parent = replyTarget();
    const quote = quoteTarget();
    const imageInputs: HomeImageInput[] = images.map((image) => ({
      image_id: image.id!,
      description: image.description,
      sensitive: image.sensitive,
    }));
    const result = await session.createHomePost(
      content,
      visibility(),
      apub(),
      parent?.id ?? null,
      quote?.id ?? null,
      imageInputs,
    );
    posting.set(false);
    if (!result.ok) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    composer.set("");
    replyTarget.set(null);
    quoteTarget.set(null);
    for (const image of pendingImages()) URL.revokeObjectURL(image.previewUrl);
    pendingImages.set([]);
    imageError.set(null);
    requestTimelineRefresh(true);
    if (selectedPostId() !== null) detail.refetch();
  };

  const deletePost = async (id: string) => {
    const result = await session.deleteHomePost(id);
    if (!result.ok) {
      error.set(result.error ?? t("home.empty"));
      return;
    }
    posts.update((list) => list.filter((post) => post.id !== id));
    if (profileActor() !== null && selectedPostId() === null) {
      profileRefreshTick.update((value) => value + 1);
    }
    if (selectedPostId() === id) {
      selectedPostId.set(null);
      const state = timelineState;
      if (state) state.scrollY = 0;
      newPosts.set(0);
      requestTimelineRefresh(true);
    } else {
      requestTimelineRefresh(true);
      if (selectedPostId() !== null) detail.refetch();
    }
  };

  const closeDetail = () => {
    selectedPostId.set(null);
    if (profileActor() !== null) return;
    const state = timelineState;
    if (state) {
      state.scrollY = 0;
      state.visibleIds = [];
    }
    newPosts.set(0);
    requestTimelineRefresh(true);
  };

  const loadApubControls = async (force = false) => {
    if (apubControlsLoading()) return;
    if (!force && apubControlsLoaded() && apubControlsError() === null) return;
    apubControlsLoading.set(true);
    const [followsResult, statusResult] = await Promise.all([
      session.fetchApubFollows(),
      session.fetchApubStatus(),
    ]);
    apubControlsLoading.set(false);
    let loaded = true;
    if (followsResult.ok && followsResult.follows) {
      apubFollows.set(followsResult.follows);
    } else {
      loaded = false;
    }
    if (statusResult.ok && statusResult.status) {
      apubFederationEnabled.set(statusResult.status.enabled);
    } else {
      loaded = false;
      apubFederationEnabled.set(false);
    }
    apubControlsLoaded.set(loaded);
    apubControlsError.set(
      followsResult.ok && statusResult.ok ? null : t("apub.controlsError"),
    );
  };

  const closeApubSearch = () => {
    apubSearchVersion++;
    searchPending.set(false);
    searchOpen.set(false);
  };

  const openApubSearch = () => {
    followActionError.set(null);
    searchOpen.set(true);
    void loadApubControls();
  };

  const openProfile = (actorId: string) => {
    const currentPost = selectedPostId();
    if (profileActor() === null && currentPost !== null) {
      profileReturnPost.set(currentPost);
    }
    if (currentPost !== null) selectedPostId.set(null);
    profileActor.set(actorId);
    if (searchOpen()) closeApubSearch();
    void loadApubControls();
  };

  const closeProfile = () => {
    const back = profileReturnPost();
    profileActor.set(null);
    profileReturnPost.set("");
    if (back) {
      selectedPostId.set(back);
    } else {
      requestTimelineRefresh(true);
    }
  };

  effect(() => {
    const off = BackHandler.on("press", () => {
      if (selectedPostId() !== null) {
        closeDetail();
        return true;
      }
      if (profileActor() !== null) {
        closeProfile();
        return true;
      }
      if (searchOpen()) {
        closeApubSearch();
        return true;
      }
      props.onBack?.();
      return true;
    });
    return off;
  });

  let seenOpenRequest = 0;
  effect(() => {
    const request = props.openRequest?.();
    if (!request || request.nonce === seenOpenRequest) return;
    seenOpenRequest = request.nonce;
    untracked(() => {
      replyTarget.set(null);
      quoteTarget.set(null);
      if (request.kind === "profile") {
        openProfile(request.id);
      } else {
        profileActor.set(null);
        profileReturnPost.set("");
        selectedPostId.set(request.id);
      }
    });
  });

  const runApubSearch = async () => {
    const term = searchQuery().trim();
    if (!term || searchPending()) return;
    const version = ++apubSearchVersion;
    searchPending.set(true);
    searchError.set(null);
    searchResults.set(null);
    followActionError.set(null);
    const result = await session.searchApubUsers(term);
    if (version !== apubSearchVersion) return;
    searchPending.set(false);
    if (!result.ok || !result.users) {
      searchError.set(t("apub.searchError"));
      return;
    }
    searchResults.set(result.users);
  };

  const toggleSearchFollow = async (
    user: ApubSearchUser,
    follow: ApubFollow | undefined,
  ) => {
    if (followBusyActor() !== null) return;
    const previous = apubFollows();
    const removing = follow !== undefined;
    followBusyActor.set(user.id);
    followActionError.set(null);
    apubFollows.set(
      removing
        ? previous.filter(
            (item) => !(item.direction === "outgoing" && item.actor_id === user.id),
          )
        : [
            ...previous,
            {
              actor_id: user.id,
              activity_id: "",
              accepted: false,
              direction: "outgoing",
              user_name: user.user_name,
              display_name: user.display_name,
            },
          ],
    );
    const result = removing
      ? await session.unfollowApubActor(user.id)
      : await session.followApubActor(user.id);
    if (!result.ok) {
      apubFollows.set(previous);
      followBusyActor.set(null);
      followActionError.set(t("apub.followError"));
      return;
    }
    followBusyActor.set(null);
    void loadApubControls(true);
  };

  const applyAudience = (post: HomePost) => {
    if (post.visibility === "followers") {
      visibility.set("followers");
    } else if (post.visibility === "unlisted" && visibility() === "public") {
      visibility.set("unlisted");
    }
    if (!post.apub) apub.set(false);
  };
  const beginReply = (post: HomePost) => {
    quoteTarget.set(null);
    replyTarget.set(post);
    applyAudience(post);
  };
  const beginQuote = (post: HomePost) => {
    replyTarget.set(null);
    quoteTarget.set(post);
    applyAudience(post);
  };
  const openPost = (post: HomePost) => {
    if (post.remote) {
      if (post.user_id) {
        // リモートの投稿は Home の詳細ではなく、元の投稿 URL を開く。
        const direct = post.id.startsWith("https://") ? post.id : "";
        if (direct) {
          void openUrl(direct).catch((failure) => {
            session.notice.set(
              failure instanceof Error ? failure.message : String(failure),
            );
          });
        }
      }
      return;
    }
    selectedPostId.set(post.id);
  };

  const visibilityBlocked = (value: HomeVisibility) => {
    const constraint = replyTarget() ?? quoteTarget();
    if (!constraint) return false;
    if (constraint.visibility === "followers") return value !== "followers";
    if (constraint.visibility === "unlisted") return value === "public";
    return false;
  };
  const federationLocked = () => {
    const constraint = replyTarget() ?? quoteTarget();
    return constraint !== null && !constraint.apub;
  };
  const refreshHome = () => {
    requestTimelineRefresh(true);
    if (selectedPostId() !== null) detail.refetch();
    if (profileActor() !== null && selectedPostId() === null) {
      profileRefreshTick.update((value) => value + 1);
    }
  };

  const refreshFromLive = () => {
    if (selectedPostId() !== null) {
      detail.refetch();
    } else if (profileActor() !== null) {
      profileRefreshTick.update((value) => value + 1);
    } else {
      requestTimelineRefresh(true);
    }
    if (searchOpen()) void loadApubControls(true);
    void session.refreshApubNotifications();
  };

  const onTimelineScroll = (offsetY: number) => {
    const state = timelineState;
    if (!state) return;
    state.scrollY = offsetY;
    if (offsetY < 80 && newPosts() > 0) requestTimelineRefresh(true);
  };

  const revealNewPosts = () => {
    const state = timelineState;
    if (!state) return;
    state.scrollY = 0;
    listRef?.scrollToOffset({ offset: 0, animated: true });
    newPosts.set(0);
    requestTimelineRefresh(true);
  };

  effect(() => {
    // Background apps, offline devices and sleep drop the live connection;
    // returning, reconnecting or waking opens it again with fresh credentials.
    const visible = lifecycle() !== "background";
    const online = network().online;
    wakeCount();
    if (!visible || !online) return;
    const live = untracked(() => session.openHomeLive(refreshFromLive));
    return () => live.stop();
  });

  return (
    <View class="flex-1 bg-background">
      <View class="gap-2 border-b border-border px-4 py-3">
        <View class="flex-row items-center gap-2">
          <SegmentedTabs
            value={timeline()}
            stretch={false}
            onChange={(value) => {
              const changingTimeline = timeline() !== value;
              const closingDetail = selectedPostId() !== null;
              const closingProfile = profileActor() !== null;
              if (!changingTimeline && closingDetail) {
                closeDetail();
                return;
              }
              if (!changingTimeline && !closingDetail && closingProfile) {
                closeProfile();
                return;
              }
              replyTarget.set(null);
              quoteTarget.set(null);
              selectedPostId.set(null);
              profileActor.set(null);
              profileReturnPost.set("");
              if (changingTimeline) timeline.set(value);
            }}
            accessibilityLabel={t("home.timeline.home")}
            options={HOME_TIMELINES.map((value) => ({
              value,
              label:
                value === "home"
                  ? t("home.timeline.home")
                  : value === "local"
                    ? t("home.timeline.local")
                    : t("home.timeline.social"),
            }))}
          />
          <View class="flex-1" />
          <UiButton
            variant="secondary"
            size="sm"
            testID="home-people"
            onPress={openApubSearch}
            accessibilityLabel={t("apub.search")}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("apub.searchShort")}
            </Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-2xl border border-border bg-card p-3">
          <If when={replyTarget() !== null}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary px-3 py-2">
              <Text class="min-w-0 flex-1 text-xs font-medium text-secondary-foreground line-clamp-1">
                {t("home.replyingTo", {
                  name: replyTarget() ? homePostName(replyTarget()!, session) : "",
                })}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="home-cancel-reply"
                onPress={() => replyTarget.set(null)}
              >
                <Text class="text-xs text-muted-foreground">
                  {t("home.cancelReply")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={quoteTarget() !== null}>
            <View
              testID="home-quote-preview"
              class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary px-3 py-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("home.quoting", {
                    name: quoteTarget() ? homePostName(quoteTarget()!, session) : "",
                  })}
                </Text>
                <Text class="text-xs text-muted-foreground line-clamp-1">
                  {quoteTarget() ? homePostBody(quoteTarget()!).trim() : ""}
                </Text>
              </View>
              <UiButton
                variant="ghost"
                size="sm"
                testID="home-cancel-quote"
                onPress={() => quoteTarget.set(null)}
              >
                <Text class="text-xs text-muted-foreground">
                  {t("home.cancelQuote")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={pendingImages().length > 0}>
            <Scroll style={{ maxHeight: sheetScrollMaxHeight(230) }} contentClass="gap-2">
              <View class="flex-row flex-wrap gap-2">
                <Each of={pendingImages()} key={(image) => image.key}>
                  {(image) => (
                    <View
                      testID={`home-pending-image-${image().key}`}
                      class="w-36 gap-1.5 rounded-xl border border-border bg-background p-1.5"
                    >
                      <View class="overflow-hidden rounded-lg bg-secondary" style={{ height: 96 }}>
                        <Image
                          src={image().previewUrl}
                          style={{ width: 132, height: 96 }}
                          accessibilityLabel={image().name}
                        />
                      </View>
                      <If when={image().id === null}>
                        <Text class="text-[10px] text-muted-foreground">
                          {t("home.imageUploading")}
                        </Text>
                      </If>
                      <TextField
                        testID={`home-image-description-${image().key}`}
                        value={image().description}
                        placeholder={t("home.imageDescription")}
                        maxLength={1000}
                        onChange={(event) =>
                          updatePendingImage(image().key, { description: event.value })
                        }
                      />
                      <View class="flex-row items-center justify-between gap-1">
                        <CheckboxField
                          inline
                          testID={`home-image-sensitive-${image().key}`}
                          label={t("home.imageSensitive")}
                          checked={image().sensitive}
                          onChange={(checked) =>
                            updatePendingImage(image().key, {
                              sensitive: checked,
                            })
                          }
                          class="gap-1"
                        />
                        <UiButton
                          variant="ghost"
                          size="sm"
                          testID={`home-image-remove-${image().key}`}
                          onPress={() => removePendingImage(image().key)}
                        >
                          <Text class="text-[10px] text-destructive">
                            {t("home.removeImage")}
                          </Text>
                        </UiButton>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
          <TextField
            testID="home-composer"
            value={composer()}
            placeholder={t("home.composerPlaceholder")}
            multiline
            maxLength={1000}
            onChange={(event) => composer.set(event.value)}
            style={{ minHeight: 60, maxHeight: 160 }}
          />
          <View class="flex-row flex-wrap items-center gap-1">
            <UiButton
              variant="secondary"
              size="sm"
              testID="home-add-images"
              onPress={() => void addHomeImages()}
              disabled={imagesUploading() || posting() || pendingImages().length >= 10}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {imagesUploading() ? t("home.imageUploading") : t("home.addImages")}
              </Text>
            </UiButton>
            <UiButton
              testID="home-composer-emoji"
              variant="secondary"
              size="sm"
              onPress={() => homeEmojiOpen.set(true)}
              accessibilityLabel={t("chat.emojiPicker")}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("chat.emoji")}
              </Text>
            </UiButton>
            <SegmentedTabs
              value={visibility()}
              stretch={false}
              onChange={(value) => visibility.set(value)}
              accessibilityLabel={t("home.visibility.public")}
              options={HOME_VISIBILITIES.map((value) => ({
                value,
                label:
                  value === "public"
                    ? t("home.visibility.public")
                    : value === "unlisted"
                      ? t("home.visibility.unlisted")
                      : t("home.visibility.followers"),
                disabled: visibilityBlocked(value),
              }))}
            />
            <CheckboxField
              inline
              testID="home-federate"
              label={t("home.federate")}
              checked={apub()}
              disabled={federationLocked()}
              onChange={(checked) => apub.set(checked)}
            />
            <View class="flex-1" />
            <UiButton
              variant="primary"
              size="sm"
              testID="home-post"
              onPress={() => void submit()}
              disabled={
                (composer().trim() === "" && pendingImages().length === 0) ||
                posting() ||
                imagesUploading()
              }
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {posting() ? t("home.posting") : t("home.post")}
              </Text>
            </UiButton>
          </View>
        </View>
        <If when={imageError() !== null}>
          <Text testID="home-image-error" class="text-xs text-destructive">
            {imageError() ?? ""}
          </Text>
        </If>
        <If when={loadError() !== null}>
          <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
        </If>
      </View>
      <If when={selectedPostId() !== null}>
        <View class="flex-row items-center justify-between border-b border-border px-4 py-2">
          <UiButton
            variant="ghost"
            size="sm"
            testID="home-detail-back"
            onPress={closeDetail}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              ‹ {t("home.back")}
            </Text>
          </UiButton>
          <Text class="text-sm font-semibold text-foreground">{t("home.post")}</Text>
          <View class="w-12" />
        </View>
        <If when={detail.state() === "pending"}>
          <View class="items-center justify-center p-6">
            <Text class="text-sm text-muted-foreground">{t("home.loading")}</Text>
          </View>
        </If>
        <If when={detailError() !== null}>
          <View class="items-center justify-center gap-2 p-6">
            <Text class="text-sm text-destructive">{detailError() ?? ""}</Text>
            <UiButton
              variant="secondary"
              size="sm"
              testID="home-detail-back-error"
              onPress={closeDetail}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("home.back")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={detail.state() === "ready"}>
          <List
            testID="home-detail-list"
            class="flex-1"
            each={detail() ?? []}
            keyExtractor={(post) => post.entry_id ?? post.id}
            alignment="top"
            contentClass="py-1"
            empty={<HomeEmpty loading={() => false} />}
          >
            {(post) => (
              <HomePostRow
                item={post}
                session={session}
                inThread
                onDelete={(id) => void deletePost(id)}
                onReply={beginReply}
                onQuote={beginQuote}
                onOpenPost={openPost}
                onOpenProfile={openProfile}
                onChanged={refreshHome}
              />
            )}
          </List>
        </If>
      </If>
      <If when={selectedPostId() === null && profileActor() !== null}>
        <Each of={profileActor() !== null ? [profileActor()!] : []} key={(id) => id}>
          {(actorId) => (
            <HomeProfileView
              session={session}
              actorId={actorId}
              refreshTick={() => profileRefreshTick()}
              federationEnabled={() => apubFederationEnabled()}
              controlsLoaded={() => apubControlsLoaded()}
              controlsLoading={() => apubControlsLoading()}
              controlsError={() => apubControlsError()}
              onRetryControls={() => void loadApubControls(true)}
              onFollowChanged={() => void loadApubControls(true)}
              onOpenSettings={props.onOpenSettings}
              selfProfileVersion={() => session.apubSelfProfileVersion()}
              onBack={closeProfile}
              onOpenPost={openPost}
              onOpenProfile={openProfile}
              onReply={beginReply}
              onQuote={beginQuote}
              onChanged={refreshHome}
              onDelete={(id) => void deletePost(id)}
            />
          )}
        </Each>
      </If>
      <If when={selectedPostId() === null && profileActor() === null}>
        <View class="flex-1">
          <List
            testID="home-timeline"
            ref={(node) => {
              listRef = node;
            }}
            class="flex-1"
            each={allPosts()}
            keyExtractor={(post) => homeEntryId(post)}
            alignment="top"
            contentClass="py-1"
            empty={<HomeEmpty loading={isLoading} />}
            onScroll={(event) => onTimelineScroll(event.offset.y)}
            onViewableItemsChange={(info) => {
              const state = timelineState;
              if (!state) return;
              state.visibleIds = info.viewableItems
                .filter((token) => token.isViewable)
                .map((token) => homeEntryId(token.item));
            }}
          >
            {(post) => (
              <HomePostRow
                item={post}
                session={session}
                onDelete={(id) => void deletePost(id)}
                onReply={beginReply}
                onQuote={beginQuote}
                onOpenPost={openPost}
                onOpenProfile={openProfile}
                onChanged={refreshHome}
              />
            )}
          </List>
          <If when={newPosts() > 0}>
            <View
              style={{
                position: "absolute",
                top: 8,
                left: 0,
                right: 0,
                alignItems: "center",
                zIndex: 10,
                pointerEvents: "box-none",
              }}
            >
              <UiButton
                variant="primary"
                size="md"
                testID="home-new-posts"
                onPress={revealNewPosts}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("home.newPosts", { count: newPosts() })}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={lastId() !== null}>
            <View class="border-t border-border p-3">
              <UiButton
                variant="secondary"
                size="md"
                onPress={() => void loadMore()}
                disabled={loadingMore()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("home.loadMore")}
                </Text>
              </UiButton>
            </View>
          </If>
        </View>
      </If>
      <Sheet
        open={searchOpen()}
        onOpenChange={({ open }) => {
          if (open) searchOpen.set(true);
          else closeApubSearch();
        }}
        accessibilityLabel={t("apub.search")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View class="gap-4">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">{t("apub.search")}</Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="apub-search-close"
              onPress={closeApubSearch}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <View class="flex-row items-center gap-2">
            <TextField
              testID="apub-search-input"
              value={searchQuery()}
              placeholder={t("apub.searchPlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={2048}
              returnKeyType="search"
              onSubmit={() => void runApubSearch()}
              class="min-w-0 flex-1"
              onChange={(event) => searchQuery.set(event.value)}
            />
            <UiButton
              variant="primary"
              size="md"
              testID="apub-search-submit"
              onPress={() => void runApubSearch()}
              disabled={searchPending() || searchQuery().trim() === ""}
              accessibilityLabel={t("apub.searchSubmit")}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {searchPending() ? t("apub.searching") : t("apub.searchSubmit")}
              </Text>
            </UiButton>
          </View>
          <If when={apubControlsError() !== null}>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-xs text-destructive">{apubControlsError() ?? ""}</Text>
              <UiButton
                variant="secondary"
                size="sm"
                testID="apub-controls-retry"
                onPress={() => void loadApubControls(true)}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If
            when={
              apubControlsLoaded() &&
              apubControlsError() === null &&
              !apubControlsLoading() &&
              !apubFederationEnabled() &&
              (searchResults() ?? []).some((user) => user.remote)
            }
          >
            <Text class="text-xs text-muted-foreground">
              {t("apub.federationDisabled")}
            </Text>
          </If>
          <If when={searchPending()}>
            <Text class="text-sm text-muted-foreground">{t("apub.searching")}</Text>
          </If>
          <If when={searchError() !== null}>
            <Text testID="apub-search-error" class="text-sm text-destructive">
              {searchError() ?? ""}
            </Text>
          </If>
          <If when={followActionError() !== null}>
            <Text testID="apub-follow-error" class="text-sm text-destructive">
              {followActionError() ?? ""}
            </Text>
          </If>
          <If when={searchResults() !== null && !searchPending()}>
            <Scroll style={{ maxHeight: sheetScrollMaxHeight(360) }} contentClass="gap-2">
              <If when={(searchResults() ?? []).length === 0}>
                <View class="items-center justify-center py-6">
                  <Text class="text-sm text-muted-foreground">{t("apub.noUsers")}</Text>
                </View>
              </If>
              <Each of={searchResults() ?? []} key={(user) => user.id}>
                {(user, index) => (
                  <ApubSearchResult
                    user={user}
                    index={index}
                    session={session}
                    follow={() =>
                      apubFollows().find(
                        (item) =>
                          item.direction === "outgoing" &&
                          item.actor_id === user().id,
                      )
                    }
                    busyActor={() => followBusyActor()}
                    canFollow={() =>
                      apubFederationEnabled() &&
                      apubControlsLoaded() &&
                      !apubControlsLoading() &&
                      apubControlsError() === null
                    }
                    onOpen={openProfile}
                    onToggleFollow={(target, follow) =>
                      void toggleSearchFollow(target, follow)
                    }
                  />
                )}
              </Each>
            </Scroll>
          </If>
        </View>
      </Sheet>
      <EmojiPickerSheet
        session={session}
        open={homeEmojiOpen}
        onPick={(value) => composer.update((text) => `${text}${value}`)}
      />
    </View>
  );
}

function SearchEmpty(props: { loading: Signal<boolean>; searched: Signal<boolean> }) {
  const message = () =>
    props.loading()
      ? t("search.searching")
      : props.searched()
        ? t("search.empty")
        : t("search.hint");
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">{message()}</Text>
    </View>
  );
}

function searchChannelLabel(item: SearchItem, session: Session): string {
  const channel = session.channels().find((entry) => entry.id === item.channel_id);
  if (channel) {
    const title = session.channelTitle(channel);
    return channel.is_dm ? title : `#${title}`;
  }
  if (item.is_dm || isDmName(item.channel_name)) {
    return item.channel_name && !isDmName(item.channel_name)
      ? item.channel_name
      : t("chat.dm");
  }
  return item.channel_name ? `#${item.channel_name}` : t("notifications.channel");
}

function searchResultHeading(item: SearchItem): string {
  if (item.kind === "file") return t("search.file");
  if (item.kind === "note") return t("search.note");
  return t("search.messages");
}

function SearchResultRow(props: {
  item: () => SearchItem;
  session: Session;
  onOpen: (item: SearchItem) => void;
}) {
  const session = props.session;
  const heading = () => searchResultHeading(props.item());
  return (
    <View
      testID={`search-result-${props.item().kind ?? "item"}-${props.item().id}`}
      onPress={() => props.onOpen(props.item())}
      role="button"
      class="gap-1 border-b border-border/60 px-4 py-3 active:bg-accent"
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-xs font-semibold text-muted-foreground">{heading()}</Text>
        <Text class="text-sm font-medium text-primary">
          {searchChannelLabel(props.item(), session)}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(props.item().created_at)}
        </Text>
      </View>
      <If when={props.item().author !== null}>
        <Text class="text-xs text-muted-foreground">{props.item().author ?? ""}</Text>
      </If>
      <If when={(props.item().file_name ?? props.item().title ?? "") !== ""}>
        <Text class="text-sm font-medium text-foreground">
          {props.item().file_name ?? props.item().title ?? ""}
        </Text>
      </If>
      <Text class="text-sm text-foreground line-clamp-3">{props.item().snippet}</Text>
    </View>
  );
}

function SearchPane(props: { session: Session; close: () => void }) {
  const session = props.session;
  const query = signal("");
  const kind = signal<SearchKind>("all");
  const results = signal<SearchItem[]>([]);
  const cursor = signal<string | null>(null);
  const loading = signal(false);
  const searched = signal(false);
  const error = signal<string | null>(null);
  const run = async (append: boolean) => {
    const text = query().trim();
    if (!text || loading()) return;
    loading.set(true);
    error.set(null);
    const result = await session.search(kind(), text, append ? cursor() : null);
    loading.set(false);
    if (!result.ok || !result.page) {
      error.set(result.error ?? t("search.error"));
      return;
    }
    const page = result.page;
    results.set(append ? [...results(), ...page.items] : page.items);
    cursor.set(page.next_cursor);
    searched.set(true);
  };
  const chooseKind = (next: SearchKind) => {
    kind.set(next);
    if (query().trim() !== "") void run(false);
  };
  return (
    <View class="flex-1 bg-background">
      <View class="gap-2 border-b border-border px-4 py-3">
        <View class="flex-row items-center gap-2">
          <TextField
            testID="search-input"
            class="flex-1"
            value={query()}
            placeholder={t("search.placeholder")}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onSubmit={() => void run(false)}
            onChange={(event) => query.set(event.value)}
          />
          <UiButton
            variant="primary"
            size="lg"
            testID="search-run"
            onPress={() => void run(false)}
            disabled={query().trim() === "" || loading()}
            accessibilityLabel={t("search.run")}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {loading() ? t("search.searching") : t("search.run")}
            </Text>
          </UiButton>
        </View>
        <View>
          <SegmentedTabs
            value={kind()}
            onChange={(value) => chooseKind(value)}
            accessibilityLabel={t("search.title")}
            options={SEARCH_KINDS.map((value) => ({
              value,
              testID: `search-kind-${value}`,
              label:
                value === "all"
                  ? t("search.all")
                  : value === "messages"
                    ? t("search.messages")
                    : value === "files"
                      ? t("search.files")
                      : t("search.notes"),
            }))}
          />
        </View>
      </View>
      <If when={error() !== null}>
        <View class="px-4 py-2">
          <Text class="text-sm text-destructive">{error() ?? ""}</Text>
        </View>
      </If>
      <List
        testID="search-results"
        class="flex-1"
        each={results()}
        keyExtractor={(item) => `${item.kind ?? "item"}:${item.id}`}
        alignment="top"
        contentClass="py-1"
        empty={<SearchEmpty loading={loading} searched={searched} />}
      >
        {(item) => (
          <SearchResultRow
            item={item}
            session={session}
            onOpen={(target) => {
              session.selectChannel(target.channel_id);
              if (target.parent_id) session.openThread(target.parent_id);
              props.close();
            }}
          />
        )}
      </List>
      <If when={cursor() !== null}>
        <View class="border-t border-border p-3">
          <UiButton
            variant="secondary"
            size="md"
            onPress={() => void run(true)}
            disabled={loading()}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("search.loadMore")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}

function keywordHasControl(value: string): boolean {
  for (const char of value) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

function keywordDraftError(
  draft: string,
  keywords: NotificationKeyword[],
): string | null {
  const keyword = draft.trim();
  if (draft !== "" && keyword === "") return t("notifications.keywordInvalid");
  if (keyword === "") return null;
  if (Array.from(keyword).length > 64 || keywordHasControl(keyword)) {
    return t("notifications.keywordInvalid");
  }
  if (keywords.length >= 10) return t("notifications.keywordLimit");
  if (keywords.some((item) => item.keyword === keyword)) {
    return t("notifications.keywordDuplicate");
  }
  return null;
}

function NotificationKeywordsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const session = props.session;
  const loading = signal(false);
  const busy = signal(false);
  const loaded = signal(false);
  const loadError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const draft = signal("");
  const draftDevice = signal(true);

  const load = async () => {
    loading.set(true);
    loadError.set(null);
    const result = await session.loadNotificationKeywords();
    loading.set(false);
    if (result.ok) loaded.set(true);
    else
      loadError.set(
        result.error
          ? `${t("notifications.keywordError")} ${result.error}`
          : t("notifications.keywordError"),
      );
  };

  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });

  const addError = () => keywordDraftError(draft(), session.notificationKeywords());
  const update = async (
    task: () => Promise<{ ok: boolean; error?: string }>,
    clearDraft: boolean,
  ) => {
    if (busy() || !loaded()) return;
    busy.set(true);
    actionError.set(null);
    const result = await task();
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        result.error
          ? `${t("notifications.keywordActionError")} ${result.error}`
          : t("notifications.keywordActionError"),
      );
      return;
    }
    if (clearDraft) draft.set("");
  };
  const add = () => {
    const keyword = draft().trim();
    if (keyword === "" || addError() !== null) return;
    void update(
      () => session.addNotificationKeyword(keyword, !draftDevice()),
      true,
    );
  };

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("notifications.keywordsTitle")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(460) }} contentClass="gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-muted-foreground">
            {t("notifications.channelScope")}
            {loaded()
              ? ` · ${session.notificationKeywords().length}/10`
              : ""}
          </Text>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => void load()}
            disabled={loading() || busy()}
            testID="keyword-reload"
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {loading() ? t("chat.loading") : t("notifications.keywordReload")}
            </Text>
          </UiButton>
        </View>
        <Text class="text-sm text-muted-foreground">
          {t("notifications.keywordsHint")}
        </Text>
        <If when={loadError() !== null}>
          <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
        </If>
        <If when={!loaded() && loading()}>
          <Text class="text-sm text-muted-foreground">{t("chat.loading")}</Text>
        </If>
        <If when={loaded()}>
          <View class="gap-2">
            <View class="flex-row items-end gap-2">
              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notifications.keywordInput")}
                </Text>
                <TextField
                  testID="keyword-input"
                  value={draft()}
                  onChange={(event) => draft.set(event.value)}
                  placeholder={t("notifications.keywordInput")}
                />
              </View>
              <UiButton
                variant="primary"
                size="md"
                onPress={add}
                disabled={busy() || draft().trim() === "" || addError() !== null}
                testID="keyword-add"
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("notifications.keywordAdd")}
                </Text>
              </UiButton>
            </View>
            <UiSwitch
              checked={draftDevice()}
              disabled={busy()}
              onChange={(checked) => draftDevice.set(checked)}
              testID="keyword-device-new"
              accessibilityLabel={t("notifications.keywordDeviceNew")}
              class="flex-row items-center gap-2"
            >
              <Text class="text-sm text-foreground">
                {t("notifications.keywordDevice")}
              </Text>
            </UiSwitch>
            <If when={addError() !== null}>
              <Text class="text-xs text-muted-foreground">{addError() ?? ""}</Text>
            </If>
            <If when={actionError() !== null}>
              <Text class="text-xs text-destructive">{actionError() ?? ""}</Text>
            </If>
            <View class="gap-1">
              <Each
                of={session.notificationKeywords()}
                key={(item) => item.keyword}
              >
                {(item) => (
                  <View class="flex-row items-center gap-2 rounded-xl border border-border p-3">
                    <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                      {item().keyword}
                    </Text>
                    <UiSwitch
                      checked={!item().in_app_only}
                      disabled={busy()}
                      onChange={(checked) =>
                        void update(
                          () =>
                            session.setNotificationKeywordDelivery(
                              item().keyword,
                              !checked,
                            ),
                          false,
                        )
                      }
                      testID={`keyword-device-${item().keyword}`}
                      accessibilityLabel={t("notifications.keywordDeviceRow", {
                        keyword: item().keyword,
                      })}
                      class="flex-row items-center"
                    />
                    <UiButton
                      variant="outline"
                      size="sm"
                      onPress={() =>
                        void update(
                          () => session.removeNotificationKeyword(item().keyword),
                          false,
                        )
                      }
                      disabled={busy()}
                      testID={`keyword-remove-${item().keyword}`}
                      accessibilityLabel={t("notifications.keywordRemoveRow", {
                        keyword: item().keyword,
                      })}
                    >
                      <Text class="text-xs font-medium text-foreground">
                        {t("notifications.keywordRemove")}
                      </Text>
                    </UiButton>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

const EMOJI_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_EMOJI_IMAGE_BYTES = 2 * 1024 * 1024;

function sniffEmojiImageFormat(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(...bytes.subarray(0, 6));
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(...bytes.subarray(0, 4));
    const webp = String.fromCharCode(...bytes.subarray(8, 12));
    if (riff === "RIFF" && webp === "WEBP") return "image/webp";
  }
  return null;
}

function emojiOperationMessage(status: number | undefined, fallback: string): string {
  if (status === 403) return t("customEmoji.permissionError");
  if (status === 503) return t("customEmoji.pausedError");
  return fallback;
}

function EmojiSettingsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const session = props.session;
  const serviceLoading = signal(true);
  const serviceReady = signal(false);
  const serviceUrl = signal<string | null>(null);
  const serviceError = signal<string | null>(null);
  const emojis = signal<WorkspaceEmoji[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const busy = signal(false);
  const formError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const editing = signal<string | null>(null);
  const name = signal("");
  const category = signal("");
  const aliasesInput = signal("");
  const imagePreviewUrl = signal<string | null>(null);
  const imageData = signal<{
    contentType: string;
    data: string;
    fileName: string;
  } | null>(null);
  const imageError = signal<string | null>(null);
  const syncing = signal(false);
  const syncError = signal<string | null>(null);
  let alive = true;
  let activePreviewUrl: string | null = null;
  effect(() => () => {
    alive = false;
    if (activePreviewUrl) {
      URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = null;
    }
  });

  const clearEmojiImage = () => {
    if (activePreviewUrl) {
      URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = null;
    }
    imagePreviewUrl.set(null);
    imageData.set(null);
    imageError.set(null);
  };

  const loadEmojis = async () => {
    loading.set(true);
    loadError.set(null);
    const result = await session.listManagedEmojis();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.emojis) {
      loadError.set(t("customEmoji.loadError"));
      return;
    }
    emojis.set(result.emojis);
  };

  const loadService = async () => {
    serviceReady.set(false);
    serviceLoading.set(true);
    serviceError.set(null);
    const result = await session.fetchEmojiService();
    if (!alive) return;
    serviceLoading.set(false);
    if (!result.ok) {
      serviceError.set(t("customEmoji.serviceError"));
      return;
    }
    const url = result.url ?? null;
    serviceUrl.set(url);
    serviceReady.set(true);
    if (url === null) void loadEmojis();
  };

  effect(() => {
    void Promise.resolve().then(() => {
      void loadService();
    });
  });

  const resetForm = () => {
    editing.set(null);
    name.set("");
    category.set("");
    aliasesInput.set("");
    clearEmojiImage();
    formError.set(null);
    actionError.set(null);
  };

  const startEdit = (emoji: WorkspaceEmoji) => {
    editing.set(emoji.name);
    name.set(emoji.name);
    category.set(emoji.category);
    aliasesInput.set(emoji.aliases.join(", "));
    clearEmojiImage();
    formError.set(null);
    actionError.set(null);
  };

  const parsedAliases = () => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of aliasesInput().split(",")) {
      const value = part.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
    return result;
  };
  const emojiNameError = () => {
    const value = name().trim();
    if (!/^[a-z0-9_-]{1,64}$/.test(value)) {
      return t("customEmoji.nameInvalid");
    }
    return null;
  };
  const emojiCategoryError = () => {
    const value = category().trim();
    if (
      Array.from(value).length > 100 ||
      /[\u0000-\u001F\u007F-\u009F]/.test(value)
    ) {
      return t("customEmoji.categoryInvalid");
    }
    return null;
  };
  const emojiAliasesError = () => {
    const aliases = parsedAliases();
    if (aliases.length > 32) return t("customEmoji.aliasesInvalid");
    for (const alias of aliases) {
      if (
        Array.from(alias).length > 100 ||
        alias.includes(":") ||
        /[\u0000-\u001F\u007F-\u009F]/.test(alias)
      ) {
        return t("customEmoji.aliasesInvalid");
      }
    }
    return null;
  };

  const chooseEmojiImage = async () => {
    if (busy()) return;
    imageError.set(null);
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        limit: 1,
        maxSize: MAX_EMOJI_IMAGE_BYTES,
        filters: [
          {
            name: t("customEmoji.image"),
            extensions: ["png", "jpg", "jpeg", "gif", "webp"],
          },
        ],
      });
    } catch (error) {
      imageError.set(
        error instanceof Error && error.message
          ? error.message
          : t("customEmoji.imageInvalid"),
      );
      return;
    }
    if (picked.length === 0) return;
    const entry = picked[0];
    if (
      entry.status !== "read" ||
      !entry.file ||
      entry.size <= 0 ||
      entry.size > MAX_EMOJI_IMAGE_BYTES
    ) {
      imageError.set(
        entry.status === "tooLarge" || entry.size > MAX_EMOJI_IMAGE_BYTES
          ? t("customEmoji.imageTooLarge")
          : t("customEmoji.imageInvalid"),
      );
      return;
    }
    const bytes = new Uint8Array(await entry.file.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_EMOJI_IMAGE_BYTES) {
      imageError.set(t("customEmoji.imageTooLarge"));
      return;
    }
    const detected = sniffEmojiImageFormat(bytes);
    if (!detected) {
      imageError.set(t("customEmoji.imageInvalid"));
      return;
    }
    const declared = (entry.file.type || entry.type || "").trim().toLowerCase();
    if (
      declared !== "" &&
      declared !== "application/octet-stream" &&
      !EMOJI_IMAGE_TYPES.includes(declared)
    ) {
      imageError.set(t("customEmoji.imageInvalid"));
      return;
    }
    if (
      declared !== "" &&
      declared !== "application/octet-stream" &&
      declared !== detected
    ) {
      imageError.set(t("customEmoji.imageFormatMismatch"));
      return;
    }
    if (activePreviewUrl) URL.revokeObjectURL(activePreviewUrl);
    activePreviewUrl = URL.createObjectURL(entry.file);
    imagePreviewUrl.set(activePreviewUrl);
    imageData.set({
      contentType: detected,
      data: bytesToBase64(bytes),
      fileName: entry.name,
    });
    imageError.set(null);
  };

  const formImageSrc = () => {
    const preview = imagePreviewUrl();
    if (preview) return preview;
    const current = editing();
    if (!current) return null;
    const item = emojis().find((emoji) => emoji.name === current);
    return item ? session.resolveUrl(item.url) : null;
  };

  const saveEmoji = async () => {
    if (busy()) return;
    if (
      emojiNameError() !== null ||
      emojiCategoryError() !== null ||
      emojiAliasesError() !== null
    ) {
      return;
    }
    const image = imageData();
    const previous = editing();
    if (!previous && !image) {
      imageError.set(t("customEmoji.imageRequired"));
      return;
    }
    if (imageError() !== null) return;
    const base = {
      name: name().trim(),
      previousName: previous,
      category: category().trim(),
      aliases: parsedAliases(),
    };
    busy.set(true);
    formError.set(null);
    actionError.set(null);
    let result;
    if (image) {
      result = await session.uploadManagedEmoji({
        ...base,
        contentType: image.contentType,
        data: image.data,
      });
    } else {
      const existing = emojis().find((emoji) => emoji.name === previous);
      if (!existing) {
        busy.set(false);
        formError.set(t("customEmoji.saveError"));
        return;
      }
      result = await session.saveManagedEmoji({ ...base, url: existing.url });
    }
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      formError.set(
        emojiOperationMessage(result.status, t("customEmoji.saveError")),
      );
      return;
    }
    resetForm();
    await loadEmojis();
  };

  const deleteEmoji = async (emoji: WorkspaceEmoji) => {
    if (busy()) return;
    const confirmed = await showConfirm({
      title: t("customEmoji.deleteConfirmTitle", { name: emoji.name }),
      description: t("customEmoji.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("customEmoji.deleteConfirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "delete") return;
    busy.set(true);
    actionError.set(null);
    const result = await session.deleteManagedEmoji(emoji.name);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        emojiOperationMessage(result.status, t("customEmoji.deleteError")),
      );
      return;
    }
    if (editing() === emoji.name) resetForm();
    await loadEmojis();
  };

  const syncEmojis = async () => {
    if (syncing()) return;
    syncing.set(true);
    syncError.set(null);
    const result = await session.syncManagedEmojis();
    if (!alive) return;
    if (!result.ok) {
      syncing.set(false);
      syncError.set(
        emojiOperationMessage(result.status, t("customEmoji.syncError")),
      );
      return;
    }
    const reloaded = await session.listManagedEmojis();
    if (!alive) return;
    syncing.set(false);
    if (reloaded.ok && reloaded.emojis) {
      emojis.set(reloaded.emojis);
      return;
    }
    syncError.set(t("customEmoji.syncError"));
  };

  const openService = () => {
    const url = serviceUrl();
    if (!url || !/^https?:\/\//.test(url)) return;
    void openUrl(url).catch((error) => {
      session.notice.set(error instanceof Error ? error.message : String(error));
    });
  };

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="emoji-settings-back"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("customEmoji.title")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="emoji-settings-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
        <If when={serviceLoading() && !serviceReady()}>
          <Text class="text-sm text-muted-foreground">{t("customEmoji.loading")}</Text>
        </If>
        <If when={serviceError() !== null}>
          <View class="gap-2">
            <Text testID="emoji-service-error" class="text-sm text-destructive">
              {serviceError() ?? ""}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="emoji-service-retry"
              onPress={() => void loadService()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={serviceReady() && serviceUrl() !== null}>
          <View testID="emoji-service-mode" class="gap-3 rounded-xl border border-border p-3">
            <Text class="text-sm text-muted-foreground">
              {t("customEmoji.serviceHint")}
            </Text>
            <If when={/^https?:\/\//.test(serviceUrl() ?? "")}>
              <UiButton
                variant="primary"
                size="md"
                class="self-start"
                testID="emoji-service-open"
                onPress={openService}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("customEmoji.manageService")}
                </Text>
              </UiButton>
            </If>
            <View class="flex-row flex-wrap items-center gap-2">
              <UiButton
                variant="secondary"
                size="md"
                testID="emoji-sync"
                disabled={syncing()}
                onPress={() => void syncEmojis()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {syncing() ? t("customEmoji.syncing") : t("customEmoji.sync")}
                </Text>
              </UiButton>
              <If when={syncing()}>
                <Text class="text-xs text-muted-foreground">{t("chat.loading")}</Text>
              </If>
            </View>
            <If when={syncError() !== null}>
              <Text testID="emoji-sync-error" class="text-xs text-destructive">
                {syncError() ?? ""}
              </Text>
            </If>
          </View>
        </If>
        <If when={serviceReady() && serviceUrl() === null}>
          <View class="gap-3">
            <View class="flex-row items-start justify-between gap-2">
              <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
                {t("customEmoji.hint")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="emoji-list-reload"
                onPress={() => void loadEmojis()}
                disabled={loading() || busy()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {loading() ? t("chat.loading") : t("customEmoji.reload")}
                </Text>
              </UiButton>
            </View>
            <If when={loadError() !== null}>
              <View class="gap-2">
                <Text testID="emoji-load-error" class="text-sm text-destructive">
                  {loadError() ?? ""}
                </Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="self-start"
                  testID="emoji-load-retry"
                  onPress={() => void loadEmojis()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <View testID="emoji-form" class="gap-2 rounded-xl border border-border bg-background p-3">
              <Text class="text-sm font-semibold text-foreground">
                {editing() !== null
                  ? t("customEmoji.editTitle", { name: editing() ?? "" })
                  : t("customEmoji.newTitle")}
              </Text>
              <View class="flex-row items-center gap-3">
                <If when={formImageSrc() !== null}>
                  <Image
                    testID="emoji-image-preview"
                    src={formImageSrc() ?? ""}
                    accessibilityLabel={t("customEmoji.image")}
                    style={{ width: 48, height: 48 }}
                  />
                </If>
                <View class="min-w-0 flex-1 gap-1">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    class="self-start"
                    testID="emoji-choose-image"
                    onPress={() => void chooseEmojiImage()}
                    disabled={busy()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {editing() !== null
                        ? t("customEmoji.changeImage")
                        : t("customEmoji.chooseImage")}
                    </Text>
                  </UiButton>
                  <If when={imageData() !== null}>
                    <Text
                      testID="emoji-selected-image"
                      class="text-xs text-muted-foreground line-clamp-1"
                    >
                      {t("customEmoji.selectedImage", {
                        name: imageData()?.fileName ?? "",
                      })}
                    </Text>
                  </If>
                </View>
              </View>
              <If when={imageError() !== null}>
                <Text testID="emoji-image-error" class="text-xs text-destructive">
                  {imageError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.name")}
              </Text>
              <TextField
                testID="emoji-form-name"
                value={name()}
                disabled={busy()}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={(event) => {
                  name.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiNameError() !== null}>
                <Text testID="emoji-name-error" class="text-xs text-destructive">
                  {emojiNameError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.category")}
              </Text>
              <TextField
                testID="emoji-form-category"
                value={category()}
                disabled={busy()}
                onChange={(event) => {
                  category.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiCategoryError() !== null}>
                <Text testID="emoji-category-error" class="text-xs text-destructive">
                  {emojiCategoryError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.aliases")}
              </Text>
              <TextField
                testID="emoji-form-aliases"
                value={aliasesInput()}
                disabled={busy()}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={(event) => {
                  aliasesInput.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiAliasesError() !== null}>
                <Text testID="emoji-aliases-error" class="text-xs text-destructive">
                  {emojiAliasesError() ?? ""}
                </Text>
              </If>
              <If when={formError() !== null}>
                <Text testID="emoji-form-error" class="text-xs text-destructive">
                  {formError() ?? ""}
                </Text>
              </If>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  variant="primary"
                  size="md"
                  testID="emoji-form-save"
                  disabled={
                    busy() ||
                    emojiNameError() !== null ||
                    emojiCategoryError() !== null ||
                    emojiAliasesError() !== null ||
                    imageError() !== null ||
                    (editing() === null && imageData() === null)
                  }
                  onPress={() => void saveEmoji()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {busy() ? t("customEmoji.saving") : t("customEmoji.save")}
                  </Text>
                </UiButton>
                <If when={editing() !== null || imageData() !== null}>
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="emoji-form-cancel"
                    disabled={busy()}
                    onPress={resetForm}
                  >
                    <Text class="text-xs font-medium text-muted-foreground">
                      {t("customEmoji.cancel")}
                    </Text>
                  </UiButton>
                </If>
              </View>
            </View>
            <If when={actionError() !== null}>
              <Text testID="emoji-action-error" class="text-sm text-destructive">
                {actionError() ?? ""}
              </Text>
            </If>
            <If when={loading() && emojis().length === 0}>
              <Text testID="emoji-list-loading" class="text-sm text-muted-foreground">
                {t("customEmoji.loading")}
              </Text>
            </If>
            <If when={!loading() && loadError() === null && emojis().length === 0}>
              <Text testID="emoji-list-empty" class="text-sm text-muted-foreground">
                {t("customEmoji.noEmojis")}
              </Text>
            </If>
            <View testID="emoji-list" class="gap-0">
              <Each of={emojis()} key={(emoji) => emoji.name}>
                {(emoji) => (
                  <View
                    testID={`emoji-row-${emoji().name}`}
                    class="flex-row flex-wrap items-center gap-3 border-b border-border py-2.5"
                  >
                    <Image
                      testID={`emoji-list-image-${emoji().name}`}
                      src={session.resolveUrl(emoji().url)}
                      accessibilityLabel={`:${emoji().name}:`}
                      style={{ width: 32, height: 32 }}
                    />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground">
                        {`:${emoji().name}:`}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {(emoji().category || t("customEmoji.uncategorized")) +
                          (emoji().aliases.length > 0
                            ? ` · ${emoji().aliases.join(", ")}`
                            : "")}
                      </Text>
                    </View>
                    <View class="flex-row gap-1.5">
                      <UiButton
                        variant="outline"
                        size="sm"
                        testID={`emoji-edit-${emoji().name}`}
                        disabled={busy()}
                        onPress={() => startEdit(emoji())}
                      >
                        <Text class="text-xs font-medium text-foreground">
                          {t("customEmoji.edit")}
                        </Text>
                      </UiButton>
                      <UiButton
                        variant="outline"
                        size="sm"
                        testID={`emoji-delete-${emoji().name}`}
                        disabled={busy()}
                        onPress={() => void deleteEmoji(emoji())}
                      >
                        <Text class="text-xs font-medium text-destructive">
                          {t("customEmoji.remove")}
                        </Text>
                      </UiButton>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

function WebPushSettings(props: { session: Session; active: () => boolean }) {
  const supported = signal(true);
  const permission = signal<NotificationPermission>("default");
  const subscription = signal<WebPushSubscription | null>(null);
  const publicKey = signal<string | null>(null);
  const loaded = signal(false);
  const checking = signal(true);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const refresh = async () => {
    checking.set(true);
    error.set(null);
    try {
      const status = await props.session.webPushStatus();
      supported.set(status.supported);
      permission.set(status.permission);
      subscription.set(status.subscription);
      if (!status.supported) {
        publicKey.set(null);
        loaded.set(true);
        return;
      }
      const config = await props.session.fetchWebPushConfig();
      if (!config.ok) {
        error.set(t("notifications.webPush.error"));
        loaded.set(true);
        return;
      }
      publicKey.set(config.publicKey);
      if (status.subscription && config.publicKey) {
        const saved = await props.session.registerWebPushSubscription(status.subscription);
        if (!saved.ok && saved.status === 409) {
          await props.session.unsubscribeWebPush();
          subscription.set(null);
        }
      }
      loaded.set(true);
    } finally {
      checking.set(false);
    }
  };
  effect(() => {
    if (!props.active()) return;
    untracked(() => {
      void refresh();
    });
  });
  const toggle = async (enabled: boolean) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      if (enabled) {
        if (!supported()) {
          error.set(t("notifications.webPush.unsupported"));
          return;
        }
        if (publicKey() === null) {
          error.set(t("notifications.webPush.unconfigured"));
          return;
        }
        let nextPermission = permission();
        if (nextPermission !== "granted") {
          nextPermission = await props.session.requestNotificationPermission();
          permission.set(nextPermission);
        }
        if (nextPermission !== "granted") {
          error.set(
            t(
              nextPermission === "unavailable"
                ? "notifications.webPush.unsupported"
                : "notifications.webPush.blocked",
            ),
          );
          return;
        }
        const key = publicKey();
        if (!key) {
          error.set(t("notifications.webPush.unconfigured"));
          return;
        }
        const subscribed = await props.session.subscribeWebPush(key);
        if (!subscribed.ok) {
          error.set(t("notifications.webPush.error"));
          return;
        }
        const saved = await props.session.registerWebPushSubscription(subscribed.subscription);
        if (!saved.ok) {
          await props.session.unsubscribeWebPush();
          error.set(
            t(
              saved.status === 409
                ? "notifications.webPush.conflict"
                : "notifications.webPush.error",
            ),
          );
          return;
        }
        subscription.set(subscribed.subscription);
      } else {
        const current = subscription();
        const local = await props.session.unsubscribeWebPush();
        if (!local.ok) {
          error.set(t("notifications.webPush.error"));
          return;
        }
        subscription.set(null);
        if (current) {
          const removed = await props.session.unregisterWebPushSubscription(current.endpoint);
          if (!removed.ok) {
            error.set(t("notifications.webPush.error"));
            return;
          }
        }
      }
    } finally {
      busy.set(false);
    }
  };
  const description = () => {
    if (checking() && !loaded()) return "";
    if (!supported()) return t("notifications.webPush.unsupported");
    if (publicKey() === null) return t("notifications.webPush.unconfigured");
    if (permission() === "denied") return t("notifications.webPush.blocked");
    return subscription() !== null
      ? t("notifications.webPush.onDescription")
      : t("notifications.webPush.offDescription");
  };
  const toggleDisabled = () =>
    busy() ||
    checking() ||
    !supported() ||
    publicKey() === null ||
    (permission() === "denied" && subscription() === null);
  return (
    <View testID="web-push-settings" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-foreground">
            {t("notifications.webPush.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">{description()}</Text>
        </View>
        <UiSwitch
          testID="web-push-toggle"
          checked={subscription() !== null}
          disabled={toggleDisabled()}
          onChange={(checked) => {
            void toggle(checked);
          }}
          class="flex-row items-center"
          accessibilityLabel={t("notifications.webPush.title")}
        />
      </View>
      <If when={error() !== null}>
        <Text testID="web-push-error" class="text-xs text-destructive">
          {error() ?? ""}
        </Text>
      </If>
    </View>
  );
}

function NativePushSettings(props: { session: Session; active: () => boolean }) {
  const state = () => props.session.nativePushState();
  const loaded = signal(false);
  effect(() => {
    if (!props.active()) return;
    untracked(() => {
      if (loaded()) return;
      loaded.set(true);
      void props.session.refreshNativePush();
    });
  });
  const description = () => {
    const current = state();
    if (!current.supported) return t("notifications.nativePush.unsupported");
    if (current.error === "permission" || current.permission === "denied") {
      return t("notifications.nativePush.blocked");
    }
    if (current.error === "unconfigured" || (current.enabled && !current.configured && !current.busy && current.error === null && !current.registered)) {
      return t("notifications.nativePush.unconfigured");
    }
    if (current.busy) return t("notifications.nativePush.working");
    if (current.enabled && current.registered) {
      return t("notifications.nativePush.onDescription");
    }
    if (current.enabled) return t("notifications.nativePush.registering");
    return t("notifications.nativePush.offDescription");
  };
  const errorText = () => {
    const current = state();
    if (current.error === "permission") return t("notifications.nativePush.blocked");
    if (current.error === "unconfigured") return t("notifications.nativePush.unconfigured");
    if (current.error === "failed") return t("notifications.nativePush.error");
    return null;
  };
  const testText = () => {
    switch (state().test) {
      case "sending":
        return t("notifications.nativePush.testSending");
      case "sent":
        return t("notifications.nativePush.testSent");
      case "received":
        return t("notifications.nativePush.testReceived");
      case "failed":
        return t("notifications.nativePush.testFailed");
      default:
        return null;
    }
  };
  return (
    <View testID="native-push-settings" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-foreground">
            {t("notifications.nativePush.title")}
          </Text>
          <Text testID="native-push-description" class="text-xs text-muted-foreground">
            {description()}
          </Text>
        </View>
        <UiSwitch
          testID="native-push-toggle"
          checked={state().enabled}
          disabled={!state().supported || state().busy}
          onChange={(checked) => {
            void props.session.setNativePushEnabled(checked);
          }}
          class="flex-row items-center"
          accessibilityLabel={t("notifications.nativePush.title")}
        />
      </View>
      <If when={errorText() !== null}>
        <Text testID="native-push-error" class="text-xs text-destructive">
          {errorText() ?? ""}
        </Text>
      </If>
      <If when={state().enabled && state().registered}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="outline"
            size="sm"
            testID="native-push-test"
            disabled={state().test === "sending"}
            onPress={() => void props.session.sendNativePushTest()}
          >
            <Text class="text-xs font-medium text-foreground">
              {t("notifications.nativePush.sendTest")}
            </Text>
          </UiButton>
          <If when={testText() !== null}>
            <Text testID="native-push-test-status" class="text-xs text-muted-foreground">
              {testText() ?? ""}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

type AdminSection =
  | "menu"
  | "roles"
  | "defaults"
  | "topics"
  | "ltl"
  | "apps"
  | "app-console"
  | "slack"
  | "integrations"
  | "sip-shared";

interface AdminActionResult {
  status?: number;
  error?: string;
  code?: string;
}

function AdminMenuCard(props: {
  testID: string;
  title: string;
  short: string;
  onPress: () => void;
}) {
  return (
    <UiButton
      variant="secondary"
      size="md"
      class="justify-between gap-3"
      testID={props.testID}
      onPress={props.onPress}
    >
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-secondary-foreground">
          {props.title}
        </Text>
        <Text class="text-xs text-muted-foreground">{props.short}</Text>
      </View>
      <Text class="text-sm text-muted-foreground">›</Text>
    </UiButton>
  );
}

function AdminSettingsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const section = signal<AdminSection>("menu");
  const title = () => {
    switch (section()) {
      case "roles":
        return t("admin.roles.title");
      case "defaults":
        return t("admin.defaultChannels.title");
      case "topics":
        return t("admin.themeTopics.title");
      case "ltl":
        return t("admin.ltl.title");
      case "apps":
        return t("admin.appPosting.title");
      case "app-console":
        return t("admin.apps.title");
      case "slack":
        return t("admin.slackImport.title");
      case "integrations":
        return t("admin.integrationStatus.title");
      case "sip-shared":
        return t("sip.sharedTitle");
      default:
        return t("admin.title");
    }
  };
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="admin-back"
            onPress={() => {
              if (section() === "menu") props.onBack();
              else section.set("menu");
            }}
            accessibilityLabel={
              section() === "menu" ? t("chat.back") : t("admin.back")
            }
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {title()}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="admin-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={section() === "menu"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <Text class="text-sm text-muted-foreground">{t("admin.description")}</Text>
          <AdminMenuCard
            testID="admin-menu-roles"
            title={t("admin.roles.title")}
            short={t("admin.roles.short")}
            onPress={() => section.set("roles")}
          />
          <AdminMenuCard
            testID="admin-menu-defaults"
            title={t("admin.defaultChannels.title")}
            short={t("admin.defaultChannels.short")}
            onPress={() => section.set("defaults")}
          />
          <AdminMenuCard
            testID="admin-menu-topics"
            title={t("admin.themeTopics.title")}
            short={t("admin.themeTopics.short")}
            onPress={() => section.set("topics")}
          />
          <AdminMenuCard
            testID="admin-menu-ltl"
            title={t("admin.ltl.title")}
            short={t("admin.ltl.short")}
            onPress={() => section.set("ltl")}
          />
          <AdminMenuCard
            testID="admin-menu-apps"
            title={t("admin.appPosting.title")}
            short={t("admin.appPosting.short")}
            onPress={() => section.set("apps")}
          />
          <AdminMenuCard
            testID="admin-menu-app-console"
            title={t("admin.apps.title")}
            short={t("admin.apps.short")}
            onPress={() => section.set("app-console")}
          />
          <AdminMenuCard
            testID="admin-menu-slack"
            title={t("admin.slackImport.title")}
            short={t("admin.slackImport.short")}
            onPress={() => section.set("slack")}
          />
          <AdminMenuCard
            testID="admin-menu-integrations"
            title={t("admin.integrationStatus.title")}
            short={t("admin.integrationStatus.short")}
            onPress={() => section.set("integrations")}
          />
          <AdminMenuCard
            testID="admin-menu-shared-sip"
            title={t("sip.sharedTitle")}
            short={t("sip.sharedShort")}
            onPress={() => section.set("sip-shared")}
          />
        </Scroll>
      </If>
      <If when={section() === "roles"}>
        <AdminRolesPanel session={props.session} />
      </If>
      <If when={section() === "defaults"}>
        <AdminDefaultChannelsPanel session={props.session} />
      </If>
      <If when={section() === "topics"}>
        <AdminThemeTopicsPanel session={props.session} />
      </If>
      <If when={section() === "ltl"}>
        <AdminLtlPanel session={props.session} />
      </If>
      <If when={section() === "apps"}>
        <AdminAppPostingPanel
          session={props.session}
          onOpenApps={() => section.set("app-console")}
        />
      </If>
      <If when={section() === "app-console"}>
        <AppsPanel session={props.session} />
      </If>
      <If when={section() === "slack"}>
        <AdminSlackImportPanel session={props.session} />
      </If>
      <If when={section() === "integrations"}>
        <AdminIntegrationStatusPanel session={props.session} />
      </If>
      <If when={section() === "sip-shared"}>
        <SipPanel session={props.session} sharedOnly />
      </If>
    </View>
  );
}

function AdminRolesPanel(props: { session: Session }) {
  const session = props.session;
  const loading = signal(true);
  const loadFailed = signal(false);
  const actionError = signal<string | null>(null);
  const admins = signal<string[]>([]);
  const protectedIds = signal<string[]>([]);
  const query = signal("");
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadFailed.set(false);
    const result = await session.listWorkspaceAdmins();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.admins) {
      loadFailed.set(true);
      return;
    }
    admins.set(result.admins.user_ids);
    protectedIds.set(result.admins.protected_user_ids);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const members = () => {
    const all: Record<string, User> = { ...session.users() };
    const current = session.me();
    if (current && !all[current.id]) all[current.id] = current;
    const needle = query().trim().toLowerCase();
    return Object.values(all)
      .filter((user) => !user.is_bot)
      .filter((user) => {
        if (!needle) return true;
        return (
          displayNameOf(user).toLowerCase().includes(needle) ||
          user.user_name.toLowerCase().includes(needle)
        );
      })
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const isLastAdmin = (userId: string) => admins().includes(userId) && admins().length <= 1;
  const promptRole = async (user: User, currentlyAdmin: boolean) => {
    if (pending()) return;
    const actionLabel = currentlyAdmin
      ? t("admin.roles.removeAdmin")
      : t("admin.roles.makeAdmin");
    const confirmed = await showConfirm({
      title: actionLabel,
      description: t("admin.roles.roleConfirm", {
        name: displayNameOf(user),
        role: currentlyAdmin ? t("admin.roles.member") : t("admin.roles.admin"),
      }),
      actions: [
        {
          id: "confirm",
          label: actionLabel,
          role: currentlyAdmin ? "destructive" : "default",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    pending.set(true);
    actionError.set(null);
    const result = await session.setWorkspaceAdmin(user.id, !currentlyAdmin);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      actionError.set(
        result.status === 409
          ? t("admin.roles.lastAdmin")
          : t("admin.roles.writeError"),
      );
      return;
    }
    admins.update((list) =>
      currentlyAdmin
        ? list.filter((id) => id !== user.id)
        : list.includes(user.id)
          ? list
          : [...list, user.id],
    );
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.roles.description")}
      </Text>
      <TextField
        testID="admin-roles-search"
        value={query()}
        placeholder={t("admin.roles.findMember")}
        accessibilityLabel={t("admin.roles.findMember")}
        onChange={(event) => query.set(event.value)}
      />
      <If when={loading()}>
        <Text testID="admin-roles-loading" class="text-sm text-muted-foreground">
          {t("admin.roles.loading")}
        </Text>
      </If>
      <If when={loadFailed()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-roles-load-error" class="text-sm text-destructive">
            {t("admin.roles.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-roles-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="admin-roles-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={!loading() && !loadFailed() && members().length === 0}>
        <Text class="text-sm text-muted-foreground">{t("admin.roles.noMembers")}</Text>
      </If>
      <View class="gap-2">
        <Each of={members()} key={(user) => user.id}>
          {(user) => (
            <View
              testID={`admin-role-row-${user().id}`}
              class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
            >
              <Avatar
                class="size-8 rounded-full"
                name={displayNameOf(user())}
                src={user().avatar_url ? session.resolveUrl(user().avatar_url!) : null}
                fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Text class="text-sm font-medium text-foreground">
                    {displayNameOf(user())}
                  </Text>
                  <If when={user().id === session.me()?.id}>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.roles.you")}
                    </Text>
                  </If>
                  <If when={admins().includes(user().id)}>
                    <Text
                      testID={`admin-role-badge-${user().id}`}
                      class="rounded-md bg-secondary px-1.5 py-0.5 text-xs font-medium text-secondary-foreground"
                    >
                      {t("admin.roles.admin")}
                    </Text>
                  </If>
                </View>
                <Text class="text-xs text-muted-foreground">@{user().user_name}</Text>
              </View>
              <UiButton
                variant="outline"
                size="sm"
                testID={`admin-role-action-${user().id}`}
                disabled={
                  loading() ||
                  loadFailed() ||
                  pending() ||
                  protectedIds().includes(user().id) ||
                  isLastAdmin(user().id)
                }
                accessibilityLabel={
                  admins().includes(user().id)
                    ? t("admin.roles.removeAdmin")
                    : t("admin.roles.makeAdmin")
                }
                onPress={() =>
                  void promptRole(user(), admins().includes(user().id))
                }
              >
                <Text class="text-xs font-medium text-foreground">
                  {admins().includes(user().id)
                    ? t("admin.roles.removeAdmin")
                    : t("admin.roles.makeAdmin")}
                </Text>
              </UiButton>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

function AdminDefaultChannelsPanel(props: { session: Session }) {
  const session = props.session;
  const settings = signal<{
    channel_ids: string[];
    channels: { id: string; channel_name: string }[];
  } | null>(null);
  const selected = signal<string[]>([]);
  const loading = signal(true);
  const loadError = signal(false);
  const writeError = signal(false);
  const pending = signal(false);
  const saved = signal(false);
  const refreshed = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async (restore: string[] | null = null) => {
    loading.set(true);
    loadError.set(false);
    settings.set(null);
    const result = await session.getDefaultChannels();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      loadError.set(true);
      return;
    }
    const next = result.settings;
    settings.set(next);
    const ids = restore ?? next.channel_ids;
    selected.set(ids.filter((id) => next.channels.some((channel) => channel.id === id)));
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const toggle = (channelId: string, checked: boolean) => {
    saved.set(false);
    selected.update((list) =>
      checked ? [...list, channelId] : list.filter((id) => id !== channelId),
    );
  };
  const save = async () => {
    if (pending()) return;
    refreshed.set(false);
    if (selected().length > 100) {
      writeError.set(true);
      return;
    }
    pending.set(true);
    writeError.set(false);
    saved.set(false);
    const ids = selected();
    const result = await session.updateDefaultChannels(ids);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.settings) {
      settings.set(result.settings);
      selected.set(result.settings.channel_ids);
      saved.set(true);
      return;
    }
    if (
      result.status === 400 &&
      result.code === "default_channel_unavailable"
    ) {
      refreshed.set(true);
      await load(ids);
      return;
    }
    writeError.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.defaultChannels.description")}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("admin.defaultChannels.limit")}
      </Text>
      <If when={refreshed() && settings() !== null}>
        <View role="alert">
          <Text testID="admin-defaults-refreshed" class="text-sm text-foreground">
            {t("admin.defaultChannels.refreshed")}
          </Text>
        </View>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-defaults-load-error" class="text-sm text-destructive">
            {t("admin.defaultChannels.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-defaults-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={writeError()}>
        <View role="alert">
          <Text testID="admin-defaults-error" class="text-sm text-destructive">
            {t("admin.defaultChannels.writeError")}
          </Text>
        </View>
      </If>
      <If when={loading() && settings() === null}>
        <Text testID="admin-defaults-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={settings() !== null}>
        <View class="gap-2 rounded-xl border border-border p-3">
          <If when={(settings()?.channels.length ?? 0) === 0}>
            <Text class="text-sm text-muted-foreground">
              {t("admin.defaultChannels.empty")}
            </Text>
          </If>
          <Each
            of={settings()?.channels ?? []}
            key={(channel) => channel.id}
          >
            {(channel) => (
              <View class="flex-row items-center justify-between gap-3">
                <Text class="min-w-0 flex-1 text-sm text-foreground">
                  #{channel().channel_name}
                </Text>
                <UiSwitch
                  testID={`admin-default-channel-${channel().id}`}
                  accessibilityLabel={`#${channel().channel_name}`}
                  checked={selected().includes(channel().id)}
                  disabled={
                    pending() ||
                    (selected().length >= 100 && !selected().includes(channel().id))
                  }
                  onChange={(checked) => toggle(channel().id, checked)}
                />
              </View>
            )}
          </Each>
          <UiButton
            variant="primary"
            size="md"
            class="self-start"
            testID="admin-defaults-save"
            disabled={pending() || loading()}
            onPress={() => void save()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("admin.ltl.save")}
            </Text>
          </UiButton>
          <If when={saved()}>
            <Text testID="admin-defaults-saved" class="text-sm text-muted-foreground">
              {t("admin.defaultChannels.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

function AdminThemeTopicsPanel(props: { session: Session }) {
  const session = props.session;
  type DraftRow = ThemeTopic & { key: string };
  const topics = signal<ThemeTopic[] | null>(null);
  const draft = signal<DraftRow[] | null>(null);
  const loadError = signal(false);
  const saving = signal(false);
  const status = signal<"idle" | "saved" | "invalid" | "failed">("idle");
  let nextKey = 0;
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const rows = () =>
    draft() ??
    (topics() ?? []).map((topic) => ({
      ...topic,
      key: `prefix:${topic.prefix}`,
    }));
  const edit = (next: DraftRow[]) => {
    status.set("idle");
    draft.set(next);
  };
  const load = async () => {
    loadError.set(false);
    topics.set(null);
    draft.set(null);
    const result = await session.getThemeTopics();
    if (!alive) return;
    if (!result.ok || !result.topics) {
      loadError.set(true);
      return;
    }
    topics.set(result.topics);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const save = async () => {
    if (!draft() || saving()) return;
    const payload = rows().map(({ prefix, name }) => ({
      prefix,
      name: name.trim(),
    }));
    if (!validateThemeTopics(payload)) {
      status.set("invalid");
      return;
    }
    status.set("idle");
    saving.set(true);
    const result = await session.updateThemeTopics(payload);
    if (!alive) return;
    saving.set(false);
    if (result.ok && result.topics) {
      topics.set(result.topics);
      draft.set(null);
      status.set("saved");
      return;
    }
    status.set(result.status === 400 ? "invalid" : "failed");
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.themeTopics.description")}
      </Text>
      <If when={topics() === null && !loadError()}>
        <Text testID="admin-topics-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-topics-load-error" class="text-sm text-destructive">
            {t("admin.themeTopics.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-topics-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={topics() !== null}>
        <View class="gap-3">
          <Each of={rows()} key={(row) => row.key}>
            {(row, index) => (
              <View
                testID={`admin-topic-row-${index()}`}
                class="gap-2 rounded-xl border border-border p-3"
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("admin.themeTopics.prefix")}
                </Text>
                <TextField
                  testID={`admin-topic-prefix-${index()}`}
                  accessibilityLabel={t("admin.themeTopics.prefix")}
                  value={row().prefix}
                  disabled={saving()}
                  onChange={(event) =>
                    edit(
                      rows().map((item) =>
                        item === row()
                          ? { ...item, prefix: event.value }
                          : item,
                      ),
                    )
                  }
                />
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("admin.themeTopics.displayName")}
                </Text>
                <TextField
                  testID={`admin-topic-name-${index()}`}
                  accessibilityLabel={t("admin.themeTopics.displayName")}
                  value={row().name}
                  disabled={saving()}
                  onChange={(event) =>
                    edit(
                      rows().map((item) =>
                        item === row()
                          ? { ...item, name: event.value }
                          : item,
                      ),
                    )
                  }
                />
                <UiButton
                  variant="outline"
                  size="sm"
                  class="self-start"
                  testID={`admin-topic-remove-${index()}`}
                  disabled={saving()}
                  onPress={() =>
                    edit(rows().filter((item) => item !== row()))
                  }
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.themeTopics.remove")}
                  </Text>
                </UiButton>
              </View>
            )}
          </Each>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="outline"
              size="sm"
              testID="admin-topic-add"
              disabled={saving() || rows().length >= 100}
              onPress={() =>
                edit([
                  ...rows(),
                  { key: `new:${nextKey++}`, prefix: "", name: "" },
                ])
              }
            >
              <Text class="text-xs font-medium text-foreground">
                {t("admin.themeTopics.add")}
              </Text>
            </UiButton>
            <UiButton
              variant="primary"
              size="sm"
              testID="admin-topic-save"
              disabled={saving() || draft() === null}
              onPress={() => void save()}
            >
              <Text class="text-xs font-semibold text-primary-foreground">
                {saving() ? t("notes.saving") : t("admin.ltl.save")}
              </Text>
            </UiButton>
          </View>
          <If when={status() === "invalid"}>
            <View role="alert">
              <Text testID="admin-topics-invalid" class="text-sm text-destructive">
                {t("admin.themeTopics.invalid")}
              </Text>
            </View>
          </If>
          <If when={status() === "failed"}>
            <View role="alert">
              <Text testID="admin-topics-failed" class="text-sm text-destructive">
                {t("admin.themeTopics.writeError")}
              </Text>
            </View>
          </If>
          <If when={status() === "saved"}>
            <Text testID="admin-topics-saved" class="text-sm text-muted-foreground">
              {t("admin.themeTopics.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

function AdminLtlPanel(props: { session: Session }) {
  const session = props.session;
  const settings = signal<{ ltl_channel_pattern: string; can_manage: boolean } | null>(null);
  const pattern = signal("");
  const loading = signal(true);
  const pending = signal(false);
  const saved = signal(false);
  const error = signal<string | null>(null);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    error.set(null);
    const result = await session.getHomeSettings();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.ltl.loadError"));
      return;
    }
    settings.set(result.settings);
    pattern.set(result.settings.ltl_channel_pattern);
    if (!result.settings.can_manage) {
      error.set(t("admin.ltl.forbidden"));
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const save = async () => {
    if (pending() || settings()?.can_manage !== true) return;
    const value = pattern();
    saved.set(false);
    if (Array.from(value).length > 200 || value.includes("\0")) {
      error.set(t("admin.ltl.invalid"));
      return;
    }
    pending.set(true);
    error.set(null);
    const result = await session.updateHomeSettings(value);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      error.set(
        result.status === 400
          ? t("admin.ltl.invalid")
          : result.status === 403
            ? t("admin.ltl.forbidden")
            : t("admin.ltl.writeError"),
      );
      return;
    }
    const current = settings();
    if (current) settings.set({ ...current, ltl_channel_pattern: value });
    saved.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">{t("admin.ltl.description")}</Text>
      <If when={loading() && settings() === null}>
        <Text testID="admin-ltl-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={error() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="admin-ltl-error" class="text-sm text-destructive">
            {error() ?? ""}
          </Text>
          <If when={settings() === null}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-ltl-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={settings()?.can_manage === true}>
        <View class="gap-2">
          <Text class="text-xs text-muted-foreground">{t("admin.ltl.hint")}</Text>
          <TextField
            testID="admin-ltl-input"
            accessibilityLabel={t("admin.ltl.inputLabel")}
            value={pattern()}
            placeholder="^public-.*$"
            maxLength={200}
            disabled={pending()}
            onChange={(event) => {
              pattern.set(event.value);
              saved.set(false);
              error.set(null);
            }}
          />
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="primary"
              size="md"
              testID="admin-ltl-save"
              disabled={pending()}
              onPress={() => void save()}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {pending() ? t("notes.saving") : t("admin.ltl.save")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="md"
              testID="admin-ltl-reset"
              disabled={pending()}
              onPress={() => {
                pattern.set(settings()?.ltl_channel_pattern ?? "");
                saved.set(false);
                error.set(null);
              }}
            >
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("common.cancel")}
              </Text>
            </UiButton>
          </View>
          <If when={saved()}>
            <Text testID="admin-ltl-saved" class="text-sm text-muted-foreground">
              {t("admin.ltl.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

function AdminAppPostingPanel(props: {
  session: Session;
  onOpenApps?: () => void;
}) {
  const session = props.session;
  const settings = signal<{ unjoined_posts_enabled: boolean } | null>(null);
  const loading = signal(true);
  const pending = signal(false);
  const saved = signal(false);
  const error = signal<string | null>(null);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    error.set(null);
    const result = await session.getAppPostingSettings();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.appPosting.loadError"));
      return;
    }
    settings.set(result.settings);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const update = async (enabled: boolean) => {
    if (pending() || !settings()) return;
    pending.set(true);
    saved.set(false);
    error.set(null);
    const result = await session.updateAppPostingSettings(enabled);
    if (!alive) return;
    pending.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.appPosting.writeError"));
      return;
    }
    settings.set(result.settings);
    saved.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.appPosting.description")}
      </Text>
      <If when={loading() && settings() === null}>
        <Text testID="admin-app-posting-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={error() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="admin-app-posting-error" class="text-sm text-destructive">
            {error() ?? ""}
          </Text>
          <If when={settings() === null}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-app-posting-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={settings() !== null}>
        <View class="gap-2 rounded-xl border border-border p-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="min-w-0 flex-1 text-sm text-foreground">
              {t("admin.appPosting.toggle")}
            </Text>
            <UiSwitch
              testID="admin-app-posting-toggle"
              accessibilityLabel={t("admin.appPosting.toggle")}
              checked={settings()?.unjoined_posts_enabled === true}
              disabled={pending()}
              onChange={(checked) => void update(checked)}
            />
          </View>
        </View>
      </If>
      <If when={saved()}>
        <Text testID="admin-app-posting-saved" class="text-sm text-muted-foreground">
          {t("admin.appPosting.saved")}
        </Text>
      </If>
      <If when={props.onOpenApps !== undefined}>
        <UiButton
          variant="secondary"
          size="sm"
          class="self-start"
          testID="admin-app-posting-open-apps"
          onPress={() => props.onOpenApps?.()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.appPosting.openApps")}
          </Text>
        </UiButton>
      </If>
    </Scroll>
  );
}

function AdminIntegrationStatusPanel(props: { session: Session }) {
  const session = props.session;
  const integrations = signal<
    {
      id: string;
      name: string;
      enabled: boolean;
      configured: boolean;
      worker_mode: "embedded" | "dedicated" | "off";
      queue: { due: number; capped: boolean } | null;
    }[]
  >([]);
  const loaded = signal(false);
  const loadError = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loadError.set(false);
    loaded.set(false);
    integrations.set([]);
    const result = await session.fetchIntegrationStatuses();
    if (!alive) return;
    if (!result.ok || !result.integrations) {
      loadError.set(true);
      return;
    }
    integrations.set(result.integrations);
    loaded.set(true);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const queueText = (queue: { due: number; capped: boolean } | null) => {
    if (queue === null) return t("admin.integrationStatus.queueUnavailable");
    if (queue.capped) {
      return t("admin.integrationStatus.queueMore", { limit: queue.due });
    }
    return String(queue.due);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.integrationStatus.description")}
      </Text>
      <If when={!loaded() && !loadError()}>
        <Text testID="admin-integrations-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-integrations-error" class="text-sm text-destructive">
            {t("admin.integrationStatus.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-integrations-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={loaded() && integrations().length === 0}>
        <Text testID="admin-integrations-empty" class="text-sm text-muted-foreground">
          {t("admin.integrationStatus.empty")}
        </Text>
      </If>
      <Each of={integrations()} key={(integration) => integration.id}>
        {(integration) => (
          <View
            testID={`admin-integration-${integration().id}`}
            class="gap-2 rounded-xl border border-border p-3"
          >
            <Text class="text-sm font-semibold text-foreground">
              {integration().name}
            </Text>
            <If when={integration().id === "slack"}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.slackQueueDescription")}
              </Text>
            </If>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.service")}
              </Text>
              <Text class="text-xs text-foreground">
                {t(
                  integration().enabled
                    ? "admin.integrationStatus.enabled"
                    : "admin.integrationStatus.disabled",
                )}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t(
                  integration().id === "slack"
                    ? "admin.integrationStatus.oauth"
                    : "admin.integrationStatus.configuration",
                )}
              </Text>
              <Text class="text-xs text-foreground">
                {t(
                  integration().configured
                    ? "admin.integrationStatus.configured"
                    : "admin.integrationStatus.unconfigured",
                )}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.worker")}
              </Text>
              <Text class="text-xs text-foreground">
                {t(`admin.integrationStatus.${integration().worker_mode}`)}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.queueDue")}
              </Text>
              <Text class="text-xs text-foreground">
                {queueText(integration().queue)}
              </Text>
            </View>
          </View>
        )}
      </Each>
    </Scroll>
  );
}

function appTestIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

function formatAppTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = parseTimestamp(value);
  return date ? date.toLocaleString(locale() || undefined) : value;
}

function appUserLabel(session: Session, userId: string): string {
  const user = session.users()[userId];
  if (!user) return userId;
  const name = user.display_name.trim() || user.user_name || userId;
  return user.user_name ? `${name} (@${user.user_name})` : name;
}

function appActionFailureText(
  result: { status?: number; error?: string },
  fallback: string,
): string {
  if (result.status === 403) return t("admin.apps.actions.forbidden");
  if (result.status === 404) return t("admin.apps.actions.notFound");
  if (result.status === 409) return t("admin.apps.actions.conflict");
  return result.error && result.error.trim() !== "" ? result.error : fallback;
}

function appGroupTitle(key: AppGroupKey): string {
  switch (key) {
    case "pending":
      return t("admin.apps.pending");
    case "mine":
      return t("admin.apps.mine");
    case "installed":
      return t("admin.apps.installed");
    case "other":
      return t("admin.apps.other");
  }
}

function appStatusText(status: AppSummary["status"]): string {
  return t(`admin.apps.statuses.${status}`);
}

function appSubtitle(app: AppSummary): string {
  return [
    appStatusText(app.status),
    app.system_key ? t("admin.apps.standard") : "",
    app.manifest.notification_only ? t("admin.apps.notificationOnly") : "",
    app.can_manage ? "" : t("admin.apps.viewOnly"),
  ]
    .filter((part) => part !== "")
    .join(" · ");
}

function approvalWarningText(warning: ApprovalWarning): string {
  switch (warning) {
    case "addressed":
      return t("admin.apps.approval.warning_addressed");
    case "workspaceCommands":
      return t("admin.apps.approval.warning_workspaceCommands");
    case "unjoined":
      return t("admin.apps.approval.warning_unjoined");
  }
}

function AdminAppMetaRow(props: { label: string; value: string; testID?: string }) {
  return (
    <View class="flex-row items-start justify-between gap-2">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        testID={props.testID}
        class="min-w-0 flex-1 text-right text-xs text-foreground"
      >
        {props.value}
      </Text>
    </View>
  );
}

function AppsSettingsScreen(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="apps-settings-back"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("admin.apps.title")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="apps-settings-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <AppsPanel session={props.session} />
    </View>
  );
}

function AppsPanel(props: { session: Session }) {
  const session = props.session;
  const apps = signal<AppSummary[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const selectedAppId = signal<string | null>(null);
  const creating = signal(false);
  const createName = signal("");
  const createDescription = signal("");
  const createBusy = signal(false);
  const createError = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listApps();
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.apps) {
      loadError.set(true);
      return;
    }
    apps.set(result.apps);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const groups = () => {
    const current = session.me();
    return groupApps(
      apps() ?? [],
      current?.id ?? null,
      current?.is_admin === true,
    ).map((group) => ({ ...group, title: appGroupTitle(group.key) }));
  };
  const openCreate = () => {
    createName.set("");
    createDescription.set("");
    createError.set(null);
    creating.set(true);
  };
  const submitCreate = async () => {
    if (createBusy()) return;
    const name = createName().trim();
    if (name === "") {
      createError.set(t("admin.apps.create.nameRequired"));
      return;
    }
    createBusy.set(true);
    createError.set(null);
    const result = await session.createApp(name, createDescription());
    if (!alive) return;
    createBusy.set(false);
    if (!result.ok || !result.id) {
      createError.set(
        result.error && result.error.trim() !== ""
          ? result.error
          : t("admin.apps.create.error"),
      );
      return;
    }
    const id = result.id;
    creating.set(false);
    createName.set("");
    createDescription.set("");
    selectedAppId.set(id);
    void load();
  };
  return (
    <View class="gap-2">
      <If when={selectedAppId() !== null}>
        <AppDetailPanel
          session={session}
          appId={selectedAppId() ?? ""}
          onBack={() => {
            selectedAppId.set(null);
            void load();
          }}
          onChanged={() => void load()}
          onDeleted={() => {
            selectedAppId.set(null);
            void load();
          }}
        />
      </If>
      <If when={selectedAppId() === null && creating()}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <View class="gap-1">
            <Text class="text-base font-semibold text-card-foreground">
              {t("admin.apps.create.title")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("admin.apps.create.help")}
            </Text>
          </View>
          <View testID="apps-create-form" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium text-foreground">
              {t("admin.apps.create.name")}
            </Text>
            <TextField
              testID="apps-create-name"
              accessibilityLabel={t("admin.apps.create.name")}
              value={createName()}
              maxLength={80}
              disabled={createBusy()}
              onChange={(event) => {
                createName.set(event.value);
                createError.set(null);
              }}
            />
            <Text class="text-xs font-medium text-foreground">
              {t("admin.apps.create.description")}
            </Text>
            <TextField
              testID="apps-create-description"
              accessibilityLabel={t("admin.apps.create.description")}
              value={createDescription()}
              multiline
              maxLength={4000}
              disabled={createBusy()}
              onChange={(event) => createDescription.set(event.value)}
              style={{ minHeight: 80, maxHeight: 180 }}
            />
            <If when={createError() !== null}>
              <View role="alert">
                <Text testID="apps-create-error" class="text-sm text-destructive">
                  {createError() ?? ""}
                </Text>
              </View>
            </If>
            <View class="flex-row flex-wrap gap-2">
              <UiButton
                variant="primary"
                size="md"
                testID="apps-create-submit"
                disabled={createBusy() || createName().trim() === ""}
                onPress={() => void submitCreate()}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {createBusy()
                    ? t("admin.apps.create.creating")
                    : t("admin.apps.create.submit")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="md"
                testID="apps-create-cancel"
                disabled={createBusy()}
                onPress={() => {
                  creating.set(false);
                  createError.set(null);
                }}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("admin.apps.create.cancel")}
                </Text>
              </UiButton>
            </View>
          </View>
        </Scroll>
      </If>
      <If when={selectedAppId() === null && !creating()}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <View class="flex-row items-start justify-between gap-2">
            <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
              {t("admin.apps.description")}
            </Text>
            <View class="flex-row items-center gap-2">
              <UiButton
                variant="primary"
                size="sm"
                testID="apps-create-open"
                onPress={openCreate}
              >
                <Text class="text-xs font-semibold text-primary-foreground">
                  {t("admin.apps.create.action")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                testID="admin-apps-refresh"
                disabled={loading()}
                onPress={() => void load()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("admin.apps.refresh")}
                </Text>
              </UiButton>
            </View>
          </View>
          <If when={loadError()}>
            <View role="alert" class="gap-2">
              <Text testID="admin-apps-load-error" class="text-sm text-destructive">
                {t("admin.apps.loadError")}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="admin-apps-retry"
                onPress={() => void load()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={loading() && apps() === null}>
            <Text testID="admin-apps-loading" class="text-sm text-muted-foreground">
              {t("admin.apps.loading")}
            </Text>
          </If>
          <If when={apps() !== null}>
            <Each of={groups()} key={(group) => group.key}>
              {(group) => (
                <View testID={`admin-apps-group-${group().key}`} class="gap-2">
                  <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {group().title}
                  </Text>
                  <If when={group().apps.length === 0}>
                    <Text class="text-sm text-muted-foreground">
                      {t("admin.apps.empty")}
                    </Text>
                  </If>
                  <View class="gap-2">
                    <Each of={group().apps} key={(app) => app.id}>
                      {(app) => (
                        <UiButton
                          variant="outline"
                          size="md"
                          class="gap-3"
                          testID={`admin-app-row-${app().id}`}
                          onPress={() => selectedAppId.set(app().id)}
                        >
                          <Avatar
                            class="size-9 rounded-full"
                            name={app().name}
                            src={
                              app().icon_url
                                ? session.resolveUrl(app().icon_url!)
                                : null
                            }
                            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
                          />
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-sm font-medium text-foreground">
                              {app().name}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {appSubtitle(app())}
                            </Text>
                          </View>
                          <Text class="text-sm text-muted-foreground">›</Text>
                        </UiButton>
                      )}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </If>
        </Scroll>
      </If>
    </View>
  );
}

function AppDetailPanel(props: {
  session: Session;
  appId: string;
  onBack: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const session = props.session;
  const detail = signal<AppDetail | null>(null);
  const loading = signal(true);
  const loadError = signal<"failed" | "accessLost" | null>(null);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  const showManifest = signal(false);
  const consentBusy = signal(false);
  const consentError = signal<string | null>(null);
  const consentRevoked = signal(false);
  const tab = signal<
    | "overview"
    | "edit"
    | "credentials"
    | "deliveries"
    | "collaborators"
    | "webhooks"
    | "history"
  >("overview");
  const savedDraft = signal<AppDraft | null>(null);
  const draft = signal<AppDraft | null>(null);
  const expectedUpdatedAt = signal("");
  const saving = signal(false);
  const editError = signal<string | null>(null);
  const editSaved = signal(false);
  const editConflict = signal(false);
  const eventCatalog = signal<EventCatalog | null>(null);
  const catalogLoading = signal(false);
  const catalogError = signal(false);
  const eventFilter = signal("");
  const isAdmin = () => session.me()?.is_admin === true;
  const access = () =>
    detail()
      ? appAccess(detail()!, session.me()?.id ?? null, isAdmin())
      : { canManage: false, canAdminister: false };
  let catalogRequested = false;
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const loadDetail = async (mode: "initial" | "refresh" | "reset") => {
    if (!detail()) loading.set(true);
    loadError.set(null);
    const result = await session.getAppDetail(props.appId);
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.app) {
      if (result.status === 403) {
        detail.set(null);
        loadError.set("accessLost");
      } else if (!detail()) {
        loadError.set("failed");
      } else {
        actionError.set(t("admin.apps.actions.error"));
      }
      return;
    }
    const app = result.app;
    const fresh = draftFromDetail(app);
    const previousSaved = savedDraft();
    const previousDraft = draft();
    const dirty =
      previousSaved !== null &&
      previousDraft !== null &&
      appDraftIsDirty(previousSaved, previousDraft);
    detail.set(app);
    if (mode === "refresh" && dirty) {
      if (app.updated_at !== expectedUpdatedAt()) {
        editConflict.set(true);
      }
    } else {
      savedDraft.set(fresh);
      draft.set(fresh);
      expectedUpdatedAt.set(app.updated_at);
      editConflict.set(false);
      if (mode === "reset") {
        editError.set(null);
        editSaved.set(false);
      }
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => loadDetail("initial"));
  });
  const loadCatalog = async () => {
    if (catalogLoading()) return;
    catalogLoading.set(true);
    catalogError.set(false);
    const result = await session.fetchAppEventCatalog();
    if (!alive) return;
    catalogLoading.set(false);
    if (!result.ok || !result.catalog) {
      catalogError.set(true);
      return;
    }
    eventCatalog.set(result.catalog);
  };
  effect(() => {
    if (catalogRequested) return;
    if (
      tab() !== "edit" ||
      !detail() ||
      detail()!.system_key !== null ||
      !access().canManage
    ) {
      return;
    }
    catalogRequested = true;
    void Promise.resolve().then(() => loadCatalog());
  });
  const canEdit = () =>
    detail() !== null &&
    detail()!.system_key === null &&
    access().canManage;
  const canCollaborators = () =>
    detail() !== null &&
    detail()!.system_key === null &&
    access().canManage;
  const canWebhooks = () =>
    detail() !== null &&
    detail()!.manifest.notification_only &&
    access().canManage;
  const visibleTab = () => {
    const current = tab();
    if (current === "edit" && !canEdit()) return "overview";
    if (current === "collaborators" && !canCollaborators()) return "overview";
    if (current === "webhooks" && !canWebhooks()) return "overview";
    if (
      (current === "credentials" ||
        current === "deliveries" ||
        current === "history") &&
      !access().canManage
    ) {
      return "overview";
    }
    return current;
  };
  const draftDirty = () => {
    const saved = savedDraft();
    const current = draft();
    return saved !== null && current !== null && appDraftIsDirty(saved, current);
  };
  const updateDraft = (update: (current: AppDraft) => AppDraft) => {
    const current = draft();
    if (!current) return;
    draft.set(update(current));
    editSaved.set(false);
    editError.set(null);
  };
  const scopeRequiredBy = (scope: string): string[] => {
    const current = draft();
    if (!current) return [];
    const settings = settingScopes(current.manifest);
    return [
      ...eventsNeedingScope(current.manifest, eventCatalog(), scope),
      ...(settings[scope] ?? []),
    ];
  };
  const filteredEvents = (): EventCatalogEntry[] => {
    const catalog = eventCatalog();
    if (!catalog) return [];
    const needle = eventFilter().trim().toLowerCase();
    const selected = draft()?.manifest.events ?? [];
    return catalog.native_events
      .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
      .slice()
      .sort((a, b) => {
        const aSelected = selected.includes(a.name) ? 0 : 1;
        const bSelected = selected.includes(b.name) ? 0 : 1;
        return aSelected - bSelected || a.name.localeCompare(b.name);
      });
  };
  const toggleScope = (scope: string, checked: boolean) => {
    updateDraft((current) => ({
      ...current,
      manifest: {
        ...current.manifest,
        scopes: checked
          ? current.manifest.scopes.includes(scope)
            ? current.manifest.scopes
            : [...current.manifest.scopes, scope]
          : current.manifest.scopes.filter((item) => item !== scope),
      },
    }));
  };
  const setListField = (key: AppListFieldKey, text: string) => {
    updateDraft((current) => updateDraftList(current, key, text));
  };
  const saveApp = async () => {
    const current = draft();
    const saved = savedDraft();
    if (!current || !saved || saving() || editConflict()) return;
    if (current.name.trim() === "") {
      editError.set(t("admin.apps.edit.nameRequired"));
      return;
    }
    saving.set(true);
    editError.set(null);
    editSaved.set(false);
    const result = await session.updateApp(
      props.appId,
      appSaveBody(current, saved, expectedUpdatedAt()),
    );
    if (!alive) return;
    saving.set(false);
    if (!result.ok) {
      if (result.status === 409) {
        editConflict.set(true);
      } else {
        editError.set(
          appActionFailureText(result, t("admin.apps.edit.saveError")),
        );
      }
      return;
    }
    await loadDetail("reset");
    if (!alive) return;
    editSaved.set(true);
    props.onChanged();
  };
  const discardEdits = () => {
    const saved = savedDraft();
    if (!saved) return;
    draft.set(saved);
    editError.set(null);
    editConflict.set(false);
    editSaved.set(false);
  };
  const reloadEdits = () => {
    editError.set(null);
    editConflict.set(false);
    editSaved.set(false);
    void loadDetail("reset");
  };
  const ownerLabel = () => {
    const current = detail();
    if (!current) return "";
    const owner = session.users()[current.owner_id];
    return owner ? displayNameOf(owner) : t("admin.apps.unknownDeveloper");
  };
  const warnings = () =>
    detail() ? approvalWarnings(detail()!.manifest) : [];
  const stopped = () =>
    detail()?.status === "draft" && detail()?.installation?.active === true;
  const runAction = async (
    action: AppAction,
    body?: Record<string, unknown>,
  ) => {
    if (busy() || !detail()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.runAppAction(props.appId, action, body);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      if (result.status === 409) {
        actionError.set(t("admin.apps.actions.conflict"));
        await loadDetail("refresh");
      } else {
        actionError.set(
          appActionFailureText(result, t("admin.apps.actions.error")),
        );
      }
      return;
    }
    if (action === "delete") {
      props.onDeleted();
      return;
    }
    await loadDetail("refresh");
    props.onChanged();
  };
  const confirmDisable = async () => {
    if (busy() || !detail()) return;
    const standard = detail()!.system_key !== null;
    const confirmed = await showConfirm({
      title: t("admin.apps.disable.title", { name: detail()!.name }),
      description: standard
        ? t("admin.apps.disable.standardHelp")
        : t("admin.apps.disable.help"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.disable.action"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    await runAction("disable");
  };
  const confirmDelete = async () => {
    if (busy() || !detail()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.delete.title", { name: detail()!.name }),
      description: t("admin.apps.delete.help"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.delete.action"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    await runAction("delete");
  };
  const revokeConsent = async () => {
    if (consentBusy()) return;
    consentBusy.set(true);
    consentError.set(null);
    consentRevoked.set(false);
    const result = await session.revokeAppAuthorization(props.appId);
    if (!alive) return;
    consentBusy.set(false);
    if (!result.ok) {
      consentError.set(
        appActionFailureText(result, t("admin.apps.consent.error")),
      );
      return;
    }
    consentRevoked.set(true);
  };
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="admin-app-back"
            onPress={props.onBack}
            accessibilityLabel={t("admin.apps.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-base font-semibold text-card-foreground line-clamp-1">
            {detail()?.name ?? t("admin.apps.title")}
          </Text>
        </View>
        <UiButton
          variant="secondary"
          size="sm"
          testID="admin-app-reload"
          disabled={loading() || busy() || saving()}
          onPress={() => void loadDetail("refresh")}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.apps.refresh")}
          </Text>
        </UiButton>
      </View>
      <If when={detail() !== null}>
        <View testID="apps-tabs">
          <SegmentedTabs
            value={visibleTab()}
            onChange={(value) => tab.set(value)}
            accessibilityLabel={t("admin.apps.title")}
            options={[
              {
                value: "overview" as const,
                testID: "apps-tab-overview",
                label: t("admin.apps.tab.overview"),
              },
              ...(canEdit()
                ? [
                    {
                      value: "edit" as const,
                      testID: "apps-tab-edit",
                      label: t("admin.apps.tab.edit"),
                    },
                  ]
                : []),
              ...(access().canManage
                ? [
                    {
                      value: "credentials" as const,
                      testID: "apps-tab-credentials",
                      label: t("admin.apps.tab.credentials"),
                    },
                    {
                      value: "deliveries" as const,
                      testID: "apps-tab-deliveries",
                      label: t("admin.apps.tab.deliveries"),
                    },
                  ]
                : []),
              ...(canCollaborators()
                ? [
                    {
                      value: "collaborators" as const,
                      testID: "apps-tab-collaborators",
                      label: t("admin.apps.tab.collaborators"),
                    },
                  ]
                : []),
              ...(canWebhooks()
                ? [
                    {
                      value: "webhooks" as const,
                      testID: "apps-tab-webhooks",
                      label: t("admin.apps.tab.webhooks"),
                    },
                  ]
                : []),
              ...(access().canManage
                ? [
                    {
                      value: "history" as const,
                      testID: "apps-tab-history",
                      label: t("admin.apps.tab.history"),
                    },
                  ]
                : []),
            ]}
          />
        </View>
      </If>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(400) }} contentClass="gap-3 pb-2">
        <If when={loading() && detail() === null}>
          <Text testID="admin-app-loading" class="text-sm text-muted-foreground">
            {t("admin.apps.loading")}
          </Text>
        </If>
        <If when={loadError() === "accessLost"}>
          <View role="alert">
            <Text testID="admin-app-access-lost" class="text-sm text-destructive">
              {t("admin.apps.accessLost")}
            </Text>
          </View>
        </If>
        <If when={loadError() === "failed"}>
          <View role="alert" class="gap-2">
            <Text testID="admin-app-load-error" class="text-sm text-destructive">
              {t("admin.apps.detailLoadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-app-retry"
              onPress={() => void loadDetail("initial")}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={detail() !== null}>
          <If when={visibleTab() === "overview"}>
          <View testID="admin-app-info" class="gap-2 rounded-xl border border-border p-3">
            <View class="flex-row items-center gap-3">
              <Avatar
                class="size-10 rounded-full"
                name={detail()!.name}
                src={
                  detail()!.icon_url
                    ? session.resolveUrl(detail()!.icon_url!)
                    : null
                }
                fallbackClass="items-center justify-center rounded-full bg-secondary text-sm font-semibold text-secondary-foreground"
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-base font-semibold text-foreground">
                  {detail()!.name}
                </Text>
                <Text testID="admin-app-summary" class="text-xs text-muted-foreground">
                  {appSubtitle(detail()!)}
                </Text>
              </View>
            </View>
            <If when={detail()!.description.trim() !== ""}>
              <Text testID="admin-app-description" class="text-sm text-foreground">
                {detail()!.description}
              </Text>
            </If>
            <View class="gap-1">
              <AdminAppMetaRow
                label={t("admin.apps.developer")}
                value={ownerLabel()}
              />
              <If
                when={
                  detail()!.bot_username !== null ||
                  detail()!.bot_user_id !== ""
                }
              >
                <AdminAppMetaRow
                  label={t("admin.apps.botUsername")}
                  value={`@${detail()!.bot_username ?? detail()!.bot_user_id}`}
                />
              </If>
              <AdminAppMetaRow
                label={t("admin.apps.revisionLabel")}
                value={String(detail()!.revision)}
              />
            </View>
            <If when={detail()!.system_key !== null}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.standard")} · {detail()!.system_key ?? ""}
              </Text>
            </If>
            <If when={!access().canManage}>
              <Text testID="admin-app-read-only" class="text-xs text-muted-foreground">
                {t("admin.apps.readOnly")}
              </Text>
            </If>
          </View>
          <If when={access().canManage}>
            <View testID="admin-app-approval" class="gap-2 rounded-xl border border-border p-3">
              <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("admin.apps.approval.title")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.approval.scope")} · {t("admin.apps.approval.help")}
              </Text>
              <Text testID="admin-app-status" class="text-sm font-medium text-foreground">
                {appStatusText(detail()!.status)}
                {stopped() ? ` · ${t("admin.apps.approval.stopped")}` : ""}
              </Text>
              <If when={detail()!.installation?.active === true}>
                <Text
                  testID="admin-app-installed-revision"
                  class="text-xs text-muted-foreground"
                >
                  {t("admin.apps.installedRevision", {
                    revision: detail()!.installation?.revision ?? 0,
                  })}
                </Text>
              </If>
              <If
                when={
                  detail()!.installation?.active === true &&
                  detail()!.installation?.rate_limit_per_minute !== null
                }
              >
                <Text testID="admin-app-rate-limit" class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.rateLimit", {
                    limit: detail()!.installation?.rate_limit_per_minute ?? 0,
                  })}
                </Text>
              </If>
              <If when={detail()!.system_key !== null}>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.standardHelp")}
                </Text>
              </If>
              <If when={warnings().length > 0}>
                <View
                  testID="admin-app-approval-warnings"
                  class="gap-1 rounded-xl border border-border bg-secondary/50 p-3"
                >
                  <Text class="text-xs font-semibold text-foreground">
                    {t("admin.apps.approval.warnings")}
                  </Text>
                  <Each of={warnings()} key={(warning) => warning}>
                    {(warning) => (
                      <Text
                        testID={`admin-app-warning-${warning()}`}
                        class="text-xs text-muted-foreground"
                      >
                        {approvalWarningText(warning())}
                      </Text>
                    )}
                  </Each>
                </View>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <If
                  when={
                    detail()!.status === "draft" ||
                    detail()!.status === "disabled"
                  }
                >
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="admin-app-submit"
                    disabled={busy()}
                    onPress={() => void runAction("submit")}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("admin.apps.approval.submit")}
                    </Text>
                  </UiButton>
                </If>
                <If when={isAdmin() && detail()!.status === "pending"}>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="admin-app-approve"
                    disabled={busy()}
                    onPress={() =>
                      void runAction("install", {
                        revision: detail()!.revision,
                      })
                    }
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {busy()
                        ? t("admin.apps.actions.working")
                        : t("admin.apps.approval.approve", {
                            revision: detail()!.revision,
                          })}
                    </Text>
                  </UiButton>
                </If>
                <If when={detail()!.status !== "disabled"}>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="admin-app-disable"
                    disabled={busy()}
                    onPress={() => void confirmDisable()}
                  >
                    <Text class="text-xs font-medium text-destructive">
                      {t("admin.apps.disable.action")}
                    </Text>
                  </UiButton>
                </If>
                <If
                  when={
                    detail()!.system_key === null &&
                    access().canAdminister
                  }
                >
                  <UiButton
                    variant="outline"
                    size="md"
                    testID="admin-app-delete"
                    disabled={busy()}
                    onPress={() => void confirmDelete()}
                  >
                    <Text class="text-xs font-medium text-destructive">
                      {t("admin.apps.delete.action")}
                    </Text>
                  </UiButton>
                </If>
              </View>
              <AppEndpointVerification
                session={session}
                appId={props.appId}
                detail={() => detail()!}
                draft={() => draft()}
                onVerified={() => loadDetail("refresh")}
              />
              <View
                testID="admin-app-consent"
                class="gap-2 rounded-xl border border-border bg-secondary/30 p-3"
              >
                <Text class="text-xs font-semibold text-foreground">
                  {t("admin.apps.consent.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.consent.help")}
                </Text>
                <UiButton
                  variant="outline"
                  size="md"
                  class="self-start"
                  testID="admin-app-revoke-consent"
                  disabled={consentBusy()}
                  onPress={() => void revokeConsent()}
                >
                  <Text class="text-xs font-medium text-destructive">
                    {t("admin.apps.consent.revoke")}
                  </Text>
                </UiButton>
                <If when={consentRevoked()}>
                  <Text testID="admin-app-consent-revoked" class="text-xs text-muted-foreground">
                    {t("admin.apps.consent.revoked")}
                  </Text>
                </If>
                <If when={consentError() !== null}>
                  <View role="alert">
                    <Text testID="admin-app-consent-error" class="text-xs text-destructive">
                      {consentError() ?? ""}
                    </Text>
                  </View>
                </If>
              </View>
              <If when={detail()!.status === "pending" && !isAdmin()}>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.waiting")}
                </Text>
              </If>
            </View>
          </If>
          <If when={actionError() !== null}>
            <View role="alert">
              <Text testID="admin-app-action-error" class="text-sm text-destructive">
                {actionError() ?? ""}
              </Text>
            </View>
          </If>
          <View testID="admin-app-scopes" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.scopes")}
            </Text>
            <If when={detail()!.manifest.scopes.length === 0}>
              <Text class="text-sm text-muted-foreground">
                {t("admin.apps.config.scopesEmpty")}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={detail()!.manifest.scopes} key={(scope) => scope}>
                {(scope) => (
                  <Text class="rounded-md border border-border bg-secondary/50 px-2 py-1 text-xs text-secondary-foreground">
                    {scope()}
                  </Text>
                )}
              </Each>
            </View>
          </View>
          <View testID="admin-app-events" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.events")}
            </Text>
            <If when={detail()!.manifest.events.length === 0}>
              <Text class="text-sm text-muted-foreground">
                {t("admin.apps.config.eventsEmpty")}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={detail()!.manifest.events} key={(event) => event}>
                {(event) => (
                  <Text class="rounded-md border border-border bg-secondary/50 px-2 py-1 text-xs text-secondary-foreground">
                    {event()}
                  </Text>
                )}
              </Each>
            </View>
          </View>
          <View testID="admin-app-config" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.title")}
            </Text>
            <AdminAppMetaRow
              label={t("admin.apps.config.connection")}
              value={
                detail()!.manifest.transport === "http"
                  ? t("admin.apps.config.http")
                  : t("admin.apps.config.websocket")
              }
            />
            <If when={detail()!.manifest.transport === "http"}>
              <AdminAppMetaRow
                label={t("admin.apps.config.requestUrl")}
                value={
                  detail()!.manifest.event_url ?? t("admin.apps.config.none")
                }
              />
            </If>
            <AdminAppMetaRow
              label={t("admin.apps.config.notificationOnly")}
              value={
                detail()!.manifest.notification_only
                  ? t("admin.apps.config.yes")
                  : t("admin.apps.config.no")
              }
            />
            <AdminAppMetaRow
              label={t("admin.apps.config.dm")}
              value={
                detail()!.manifest.dm_enabled
                  ? t("admin.apps.config.yes")
                  : t("admin.apps.config.no")
              }
            />
            <If when={detail()!.manifest.commands.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.commands")}
                value={detail()!.manifest.commands.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.shortcuts.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.shortcuts")}
                value={detail()!.manifest.shortcuts.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.message_shortcuts.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.messageShortcuts")}
                value={detail()!.manifest.message_shortcuts.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.link_domains.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.linkDomains")}
                value={detail()!.manifest.link_domains.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.functions.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.functions")}
                value={detail()!.manifest.functions.join(", ")}
              />
            </If>
            <If
              when={
                detail()!.manifest.commands.length > 0 ||
                detail()!.manifest.shortcuts.length > 0 ||
                detail()!.manifest.message_shortcuts.length > 0
              }
            >
              <AdminAppMetaRow
                label={t("admin.apps.config.commandAvailability")}
                value={
                  detail()!.manifest.command_availability === "workspace"
                    ? t("admin.apps.config.availabilityWorkspace")
                    : t("admin.apps.config.availabilityJoined")
                }
              />
            </If>
          </View>
          <View class="gap-2 rounded-xl border border-border p-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("admin.apps.config.manifest")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="admin-app-toggle-manifest"
                onPress={() => showManifest.update((value) => !value)}
              >
                <Text class="text-xs font-medium text-primary">
                  {showManifest()
                    ? t("admin.apps.config.hideManifest")
                    : t("admin.apps.config.showManifest")}
                </Text>
              </UiButton>
            </View>
            <If when={showManifest()}>
              <Text
                testID="admin-app-manifest-json"
                class="text-xs text-foreground"
                style={{ fontFamily: "monospace", lineHeight: 18 }}
              >
                {JSON.stringify(detail()!.manifest, null, 2)}
              </Text>
            </If>
          </View>
          </If>
          <If when={visibleTab() === "edit"}>
            <View testID="app-edit-panel" class="gap-3">
              <View class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.help")}
                </Text>
                <If when={editConflict()}>
                  <View role="alert" class="gap-2">
                    <Text testID="app-edit-conflict" class="text-sm text-destructive">
                      {t("admin.apps.edit.conflict")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      class="self-start"
                      testID="app-edit-reload"
                      onPress={reloadEdits}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("admin.apps.edit.reload")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
                <If when={editError() !== null}>
                  <View role="alert">
                    <Text testID="app-edit-error" class="text-sm text-destructive">
                      {editError() ?? ""}
                    </Text>
                  </View>
                </If>
                <If when={editSaved()}>
                  <Text testID="app-edit-saved" class="text-sm text-muted-foreground">
                    {t("admin.apps.edit.saved")}
                  </Text>
                </If>
              </View>
              <View testID="app-edit-basic" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.basic")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.profileHelp")}
                </Text>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.name")}
                </Text>
                <TextField
                  testID="app-edit-name"
                  accessibilityLabel={t("admin.apps.edit.name")}
                  value={draft()?.name ?? ""}
                  maxLength={80}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      name: event.value,
                    }))
                  }
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.botUsername")}
                </Text>
                <TextField
                  testID="app-edit-bot-username"
                  accessibilityLabel={t("admin.apps.edit.botUsername")}
                  value={draft()?.bot_username ?? ""}
                  maxLength={80}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      bot_username: event.value,
                    }))
                  }
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.description")}
                </Text>
                <TextField
                  testID="app-edit-description"
                  accessibilityLabel={t("admin.apps.edit.description")}
                  value={draft()?.description ?? ""}
                  multiline
                  maxLength={4000}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      description: event.value,
                    }))
                  }
                  style={{ minHeight: 72, maxHeight: 160 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.iconUrl")}
                </Text>
                <TextField
                  testID="app-edit-icon-url"
                  accessibilityLabel={t("admin.apps.edit.iconUrl")}
                  value={draft()?.icon_url ?? ""}
                  placeholder="https://"
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      icon_url: event.value,
                    }))
                  }
                />
              </View>
              <View testID="app-edit-permissions" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.permissions")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.permissionsHelp")}
                </Text>
                <Each of={APP_SCOPES} key={(scope) => scope}>
                  {(scope) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-xs font-medium text-foreground">
                          {scope()}
                        </Text>
                        <If when={scopeRequiredBy(scope()).length > 0}>
                          <Text class="text-xs text-muted-foreground">
                            {t("admin.apps.edit.requiredBy", {
                              names: scopeRequiredBy(scope()).join(", "),
                            })}
                          </Text>
                        </If>
                      </View>
                      <UiSwitch
                        testID={`app-edit-scope-${appTestIdPart(scope())}`}
                        accessibilityLabel={scope()}
                        checked={draft()?.manifest.scopes.includes(scope()) ?? false}
                        disabled={
                          saving() ||
                          editConflict() ||
                          scopeRequiredBy(scope()).length > 0
                        }
                        onChange={(checked) => toggleScope(scope(), checked)}
                        class="flex-row items-center"
                      />
                    </View>
                  )}
                </Each>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.redirectUris")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.redirectUrisHelp")}
                </Text>
                <TextField
                  testID="app-edit-redirect-uris"
                  accessibilityLabel={t("admin.apps.edit.redirectUris")}
                  value={draft()?.listText.redirect_uris ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    setListField("redirect_uris", event.value)
                  }
                  style={{ minHeight: 64, maxHeight: 140 }}
                />
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.userConnections")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.userConnectionsHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-user-connections"
                    accessibilityLabel={t("admin.apps.edit.userConnections")}
                    checked={draft()?.manifest.user_connections ?? false}
                    disabled={saving() || editConflict()}
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: withSettingScopes({
                          ...current.manifest,
                          user_connections: checked,
                        }),
                      }))
                    }
                  />
                </View>
              </View>
              <View testID="app-edit-events" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.events")}
                </Text>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.transport")}
                </Text>
                <SegmentedTabs
                  value={draft()?.manifest.transport ?? "websocket"}
                  disabled={saving() || editConflict()}
                  accessibilityLabel={t("admin.apps.edit.transport")}
                  onChange={(value) =>
                    updateDraft((current) => ({
                      ...current,
                      manifest: { ...current.manifest, transport: value },
                    }))
                  }
                  options={[
                    {
                      value: "websocket" as const,
                      testID: "app-edit-transport-websocket",
                      label: t("admin.apps.edit.websocket"),
                    },
                    {
                      value: "http" as const,
                      testID: "app-edit-transport-http",
                      label: t("admin.apps.edit.http"),
                    },
                  ]}
                />
                <If when={draft()?.manifest.transport === "http"}>
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.edit.requestUrl")}
                  </Text>
                  <TextField
                    testID="app-edit-event-url"
                    accessibilityLabel={t("admin.apps.edit.requestUrl")}
                    value={draft()?.manifest.event_url ?? ""}
                    placeholder="https://"
                    disabled={saving() || editConflict()}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          event_url: event.value,
                        },
                      }))
                    }
                  />
                </If>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.includeBotEvents")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.includeBotEventsHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-include-bot-events"
                    accessibilityLabel={t("admin.apps.edit.includeBotEvents")}
                    checked={draft()?.manifest.include_bot_events ?? false}
                    disabled={saving() || editConflict()}
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          include_bot_events: checked,
                        },
                      }))
                    }
                  />
                </View>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.eventSubscriptions", {
                    count: draft()?.manifest.events.length ?? 0,
                  })}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.eventSubscriptionsHelp")}
                </Text>
                <TextField
                  testID="app-edit-event-filter"
                  accessibilityLabel={t("admin.apps.edit.eventFilter")}
                  value={eventFilter()}
                  placeholder={t("admin.apps.edit.eventFilter")}
                  onChange={(event) => eventFilter.set(event.value)}
                />
                <If when={catalogLoading()}>
                  <Text class="text-sm text-muted-foreground">
                    {t("admin.apps.loading")}
                  </Text>
                </If>
                <If when={catalogError()}>
                  <View role="alert" class="gap-2">
                    <Text testID="app-edit-events-error" class="text-sm text-destructive">
                      {t("admin.apps.edit.eventsLoadError")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      class="self-start"
                      testID="app-edit-events-retry"
                      onPress={() => void loadCatalog()}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("common.retry")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
                <Each of={filteredEvents()} key={(event) => event.name}>
                  {(event) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-xs font-medium text-foreground">
                          {event().name}
                        </Text>
                        <If when={event().scope !== null}>
                          <Text class="text-xs text-muted-foreground">
                            {t("admin.apps.edit.needsScope", {
                              scope: event().scope ?? "",
                            })}
                          </Text>
                        </If>
                      </View>
                      <UiSwitch
                        testID={`app-edit-event-${appTestIdPart(event().name)}`}
                        accessibilityLabel={event().name}
                        checked={
                          draft()?.manifest.events.includes(event().name) ?? false
                        }
                        disabled={saving() || editConflict()}
                        onChange={(checked) =>
                          updateDraft((current) => ({
                            ...current,
                            manifest: toggleAppEvent(
                              current.manifest,
                              eventCatalog(),
                              event().name,
                              checked,
                            ),
                          }))
                        }
                        class="flex-row items-center"
                      />
                    </View>
                  )}
                </Each>
              </View>
              <View testID="app-edit-interactivity" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.homeAndInteractivity")}
                </Text>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.notificationOnly")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.notificationOnlyHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-notification-only"
                    accessibilityLabel={t("admin.apps.edit.notificationOnly")}
                    checked={draft()?.manifest.notification_only ?? false}
                    disabled={
                      saving() ||
                      editConflict() ||
                      (!(draft()?.manifest.notification_only ?? false) &&
                        (draft()?.manifest.dm_enabled ?? false))
                    }
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          notification_only: checked,
                        },
                      }))
                    }
                  />
                </View>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.dm")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {draft()?.manifest.notification_only &&
                      !draft()?.manifest.dm_enabled
                        ? t("admin.apps.edit.dmNotificationOnly")
                        : t("admin.apps.edit.dmHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-dm"
                    accessibilityLabel={t("admin.apps.edit.dm")}
                    checked={draft()?.manifest.dm_enabled ?? false}
                    disabled={
                      saving() ||
                      editConflict() ||
                      ((draft()?.manifest.notification_only ?? false) &&
                        !(draft()?.manifest.dm_enabled ?? false))
                    }
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: withSettingScopes({
                          ...current.manifest,
                          dm_enabled: checked,
                        }),
                      }))
                    }
                  />
                </View>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.commands")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.commandsHelp")}
                </Text>
                <TextField
                  testID="app-edit-commands"
                  accessibilityLabel={t("admin.apps.edit.commands")}
                  value={draft()?.listText.commands ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("commands", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.shortcuts")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.shortcutsHelp")}
                </Text>
                <TextField
                  testID="app-edit-shortcuts"
                  accessibilityLabel={t("admin.apps.edit.shortcuts")}
                  value={draft()?.listText.shortcuts ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("shortcuts", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.messageShortcuts")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.messageShortcutsHelp")}
                </Text>
                <TextField
                  testID="app-edit-message-shortcuts"
                  accessibilityLabel={t("admin.apps.edit.messageShortcuts")}
                  value={draft()?.listText.message_shortcuts ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    setListField("message_shortcuts", event.value)
                  }
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.linkDomains")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.linkDomainsHelp")}
                </Text>
                <TextField
                  testID="app-edit-link-domains"
                  accessibilityLabel={t("admin.apps.edit.linkDomains")}
                  value={draft()?.listText.link_domains ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("link_domains", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.functions")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.functionsHelp")}
                </Text>
                <TextField
                  testID="app-edit-functions"
                  accessibilityLabel={t("admin.apps.edit.functions")}
                  value={draft()?.listText.functions ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("functions", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.availability")}
                </Text>
                <SegmentedTabs
                  value={draft()?.manifest.command_availability ?? "joined"}
                  disabled={saving() || editConflict()}
                  accessibilityLabel={t("admin.apps.edit.availability")}
                  onChange={(value) =>
                    updateDraft((current) => ({
                      ...current,
                      manifest: withSettingScopes({
                        ...current.manifest,
                        command_availability: value,
                      }),
                    }))
                  }
                  options={[
                    {
                      value: "joined" as const,
                      testID: "app-edit-availability-joined",
                      label: t("admin.apps.edit.availabilityJoined"),
                    },
                    {
                      value: "workspace" as const,
                      testID: "app-edit-availability-workspace",
                      label: t("admin.apps.edit.availabilityWorkspace"),
                    },
                  ]}
                />
                <Text class="text-xs text-muted-foreground">
                  {draft()?.manifest.command_availability === "workspace"
                    ? t("admin.apps.edit.availabilityWorkspaceHelp")
                    : t("admin.apps.edit.availabilityJoinedHelp")}
                </Text>
              </View>
            </View>
          </If>
          <If when={visibleTab() === "credentials"}>
            <AppCredentialsPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
            />
          </If>
          <If when={visibleTab() === "deliveries"}>
            <AppDeliveriesPanel session={session} appId={props.appId} />
          </If>
          <If when={visibleTab() === "collaborators"}>
            <AppCollaboratorsPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
              canAdminister={() => access().canAdminister}
              onChanged={props.onChanged}
              onLeft={props.onBack}
            />
          </If>
          <If when={visibleTab() === "webhooks"}>
            <AppWebhooksPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
              onChanged={props.onChanged}
              onRefreshDetail={() => loadDetail("refresh")}
            />
          </If>
          <If when={visibleTab() === "history"}>
            <AppHistoryPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
            />
          </If>
        </If>
      </Scroll>
      <If when={detail() !== null && visibleTab() === "edit"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="md"
            testID="app-edit-save"
            disabled={
              saving() ||
              editConflict() ||
              !draftDirty() ||
              (draft()?.name.trim() ?? "") === ""
            }
            onPress={() => void saveApp()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {saving()
                ? t("admin.apps.edit.saving")
                : t("admin.apps.edit.save")}
            </Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="md"
            testID="app-edit-discard"
            disabled={saving() || !draftDirty()}
            onPress={discardEdits}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("admin.apps.edit.discard")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}

function AppEndpointVerification(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  draft: () => AppDraft | null;
  onVerified: () => Promise<void>;
}) {
  const busy = signal(false);
  const failed = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const check = () => endpointCheck(props.detail(), props.draft());
  const approvedUrl = () => {
    const current = check();
    return current.state === "ready" ? current.url : "";
  };
  const pendingUrl = () => {
    const current = check();
    return current.state === "ready" ? current.pendingUrl : null;
  };
  const verifiedAt = () =>
    props.detail().installation?.endpoint_verified_at ?? null;
  const verify = async () => {
    if (busy()) return;
    busy.set(true);
    failed.set(false);
    const result = await props.session.verifyAppEndpoint(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      failed.set(true);
      return;
    }
    await props.onVerified();
  };
  return (
    <View
      testID="admin-app-verify"
      class="gap-2 rounded-xl border border-border bg-secondary/30 p-3"
    >
      <Text class="text-xs font-semibold text-foreground">
        {t("admin.apps.verify.title")}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("admin.apps.verify.help")}
      </Text>
      <If when={check().state === "unapproved"}>
        <Text testID="admin-app-verify-unapproved" class="text-xs text-muted-foreground">
          {t("admin.apps.verify.afterApproval")}
        </Text>
      </If>
      <If when={check().state === "not-http"}>
        <Text testID="admin-app-verify-not-http" class="text-xs text-muted-foreground">
          {t("admin.apps.verify.httpOnly")}
        </Text>
      </If>
      <If when={check().state === "ready"}>
        <AdminAppMetaRow
          label={t("admin.apps.verify.approvedUrl")}
          value={approvedUrl()}
          testID="admin-app-verify-url"
        />
        <AdminAppMetaRow
          label={t("admin.apps.verify.verifiedAt")}
          value={
            verifiedAt()
              ? formatAppTime(verifiedAt())
              : t("admin.apps.verify.notVerified")
          }
          testID="admin-app-verify-verified-at"
        />
        <If when={pendingUrl() !== null}>
          <Text testID="admin-app-verify-pending" class="text-xs text-muted-foreground">
            {t("admin.apps.verify.pendingUrl", { url: pendingUrl() ?? "" })}
          </Text>
        </If>
        <UiButton
          variant="secondary"
          size="md"
          class="self-start"
          testID="admin-app-verify-button"
          disabled={busy()}
          onPress={() => void verify()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {busy()
              ? t("admin.apps.verify.working")
              : t("admin.apps.verify.action")}
          </Text>
        </UiButton>
      </If>
      <If when={failed()}>
        <View role="alert">
          <Text testID="admin-app-verify-error" class="text-xs text-destructive">
            {t("admin.apps.verify.error")}
          </Text>
        </View>
      </If>
    </View>
  );
}

function AppCollaboratorsPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  canAdminister: () => boolean;
  onChanged: () => void;
  onLeft: () => void;
}) {
  const session = props.session;
  const collaborators = signal<AppCollaborator[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const query = signal("");
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppCollaborators(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.collaborators) {
      loadError.set(true);
      return;
    }
    collaborators.set(result.collaborators);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const person = (userId: string) => appUserLabel(session, userId);
  const taken = () =>
    new Set([
      props.detail().owner_id,
      ...(collaborators() ?? []).map((entry) => entry.user_id),
    ]);
  const candidates = () =>
    collaboratorCandidates(Object.values(session.users()), taken(), query());
  const add = async (userId: string) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.addAppCollaborator(props.appId, userId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(
        appActionFailureText(result, t("admin.apps.collaborators.error")),
      );
      return;
    }
    query.set("");
    await load();
    if (!alive) return;
    props.onChanged();
  };
  const remove = async (entry: AppCollaborator) => {
    if (busy()) return;
    const self = entry.user_id === session.me()?.id;
    const leave = self && !props.canAdminister();
    const name = person(entry.user_id);
    const confirmed = await showConfirm({
      title: leave
        ? t("admin.apps.collaborators.leaveTitle")
        : t("admin.apps.collaborators.removeTitle", { name }),
      description: leave
        ? t("admin.apps.collaborators.leaveHelp")
        : t("admin.apps.collaborators.removeHelp"),
      actions: [
        {
          id: "confirm",
          label: leave
            ? t("admin.apps.collaborators.leave")
            : t("admin.apps.collaborators.remove"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.removeAppCollaborator(
      props.appId,
      entry.user_id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(
        appActionFailureText(result, t("admin.apps.collaborators.error")),
      );
      return;
    }
    if (leave) {
      props.onLeft();
      return;
    }
    await load();
    if (!alive) return;
    props.onChanged();
  };
  return (
    <View testID="app-collaborators" class="gap-3">
      <View class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.collaborators.title")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.collaborators.help")}
        </Text>
        <If when={loading() && collaborators() === null}>
          <Text testID="app-collaborators-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-collaborators-load-error" class="text-sm text-destructive">
              {t("admin.apps.collaborators.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-collaborators-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={error() !== null}>
          <View role="alert">
            <Text testID="app-collaborators-error" class="text-sm text-destructive">
              {error() ?? ""}
            </Text>
          </View>
        </If>
        <Text testID="app-collaborator-developer" class="text-sm text-foreground">
          {`${t("admin.apps.collaborators.developer")} ${person(props.detail().owner_id)}`}
        </Text>
        <If
          when={
            !loading() &&
            !loadError() &&
            collaborators() !== null &&
            collaborators()!.length === 0
          }
        >
          <Text testID="app-collaborators-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.collaborators.empty")}
          </Text>
        </If>
        <Each of={collaborators() ?? []} key={(entry) => entry.user_id}>
          {(entry) => (
            <View
              testID={`app-collaborator-${entry().user_id}`}
              class="flex-row items-center gap-2 rounded-xl border border-border p-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {person(entry().user_id)}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.collaborators.addedBy", {
                    name: person(entry().added_by),
                    time: formatAppTime(entry().created_at),
                  })}
                </Text>
              </View>
              <If
                when={
                  props.canAdminister() ||
                  entry().user_id === session.me()?.id
                }
              >
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-collaborator-action-${entry().user_id}`}
                  disabled={busy()}
                  onPress={() => void remove(entry())}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {entry().user_id === session.me()?.id &&
                    !props.canAdminister()
                      ? t("admin.apps.collaborators.leave")
                      : t("admin.apps.collaborators.remove")}
                  </Text>
                </UiButton>
              </If>
            </View>
          )}
        </Each>
      </View>
      <If when={props.canAdminister()}>
        <View testID="app-collaborators-add" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.collaborators.add")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.collaborators.addHelp")}
          </Text>
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.collaborators.search")}
          </Text>
          <TextField
            testID="app-collaborator-search"
            accessibilityLabel={t("admin.apps.collaborators.search")}
            value={query()}
            disabled={busy()}
            onChange={(event) => query.set(event.value)}
          />
          <Each of={candidates()} key={(user) => user.id}>
            {(user) => (
              <View
                testID={`app-collaborator-candidate-${user().id}`}
                class="flex-row items-center gap-2 rounded-xl border border-border p-2"
              >
                <Text class="min-w-0 flex-1 text-sm text-foreground">
                  {`${displayNameOf(user())} (@${user().user_name})`}
                </Text>
                <UiButton
                  variant="primary"
                  size="sm"
                  testID={`app-collaborator-add-${user().id}`}
                  accessibilityLabel={t("admin.apps.collaborators.addNamed", {
                    name: displayNameOf(user()),
                  })}
                  disabled={busy()}
                  onPress={() => void add(user().id)}
                >
                  <Text class="text-xs font-semibold text-primary-foreground">
                    {t("admin.apps.collaborators.add")}
                  </Text>
                </UiButton>
              </View>
            )}
          </Each>
          <If when={query().trim() !== "" && candidates().length === 0}>
            <Text testID="app-collaborator-no-match" class="text-xs text-muted-foreground">
              {t("admin.apps.collaborators.noMatch")}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function AppAuditList(props: {
  session: Session;
  entries: () => AppAuditEntry[];
  testIDPrefix: string;
}) {
  return (
    <View testID={`${props.testIDPrefix}-list`} class="gap-1.5">
      <Each of={props.entries()} key={(entry) => entry.id}>
        {(entry) => (
          <View
            testID={`${props.testIDPrefix}-${entry().id}`}
            class="flex-row flex-wrap items-center gap-x-2 rounded-xl border border-border p-2"
          >
            <Text
              class="text-xs font-medium text-foreground"
              style={{ fontFamily: "monospace" }}
            >
              {entry().action}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {appUserLabel(props.session, entry().actor_id)}
            </Text>
            <If when={entry().target_user_id !== null}>
              <Text class="text-xs text-muted-foreground">
                {`→ ${appUserLabel(props.session, entry().target_user_id ?? "")}`}
              </Text>
            </If>
            <Text class="text-xs text-muted-foreground">
              {formatAppTime(entry().created_at)}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function AppHistoryPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
}) {
  const session = props.session;
  const versions = signal<AppVersion[] | null>(null);
  const versionsLoading = signal(true);
  const versionsError = signal(false);
  const audit = signal<AppAuditEntry[] | null>(null);
  const auditLoading = signal(true);
  const auditError = signal(false);
  const posts = signal<AppAuditEntry[] | null>(null);
  const postsLoading = signal(true);
  const postsError = signal(false);
  const older = signal<AppAuditEntry[]>([]);
  const olderDone = signal(false);
  const moreLoading = signal(false);
  const moreError = signal(false);
  let alive = true;
  let versionsSeq = 0;
  let auditSeq = 0;
  let postsSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const loadVersions = async () => {
    versionsLoading.set(true);
    versionsError.set(false);
    const seq = ++versionsSeq;
    const result = await session.listAppVersions(props.appId);
    if (!alive || seq !== versionsSeq) return;
    versionsLoading.set(false);
    if (!result.ok || !result.versions) {
      versionsError.set(true);
      return;
    }
    versions.set(result.versions);
  };
  const loadAudit = async () => {
    auditLoading.set(true);
    auditError.set(false);
    const seq = ++auditSeq;
    const result = await session.listAppAudit(props.appId);
    if (!alive || seq !== auditSeq) return;
    auditLoading.set(false);
    if (!result.ok || !result.entries) {
      auditError.set(true);
      return;
    }
    audit.set(result.entries);
  };
  const loadPosts = async () => {
    postsLoading.set(true);
    postsError.set(false);
    older.set([]);
    olderDone.set(false);
    moreError.set(false);
    const seq = ++postsSeq;
    const result = await session.listAppPostAudit(props.appId);
    if (!alive || seq !== postsSeq) return;
    postsLoading.set(false);
    if (!result.ok || !result.entries) {
      postsError.set(true);
      return;
    }
    posts.set(result.entries);
    if (result.entries.length < APP_AUDIT_PAGE) olderDone.set(true);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => {
      void loadVersions();
      void loadAudit();
      void loadPosts();
    });
  });
  const versionRows = () => {
    const list = versions() ?? [];
    return list.map((version, index) => ({
      version,
      approved: props.detail().installation?.revision === version.revision,
      changes: revisionChanges(list[index + 1]?.manifest, version.manifest),
    }));
  };
  const postEntries = () => [...(posts() ?? []), ...older()];
  const canLoadMore = () =>
    !postsLoading() &&
    !olderDone() &&
    postEntries().length > 0 &&
    postEntries().length % APP_AUDIT_PAGE === 0;
  const loadMore = async () => {
    if (moreLoading()) return;
    const entries = postEntries();
    const last = entries[entries.length - 1];
    if (!last) return;
    const seq = postsSeq;
    moreLoading.set(true);
    moreError.set(false);
    const result = await session.listAppPostAudit(props.appId, {
      beforeAt: last.created_at,
      beforeId: last.id,
    });
    if (!alive || seq !== postsSeq) return;
    moreLoading.set(false);
    if (!result.ok || !result.entries) {
      moreError.set(true);
      return;
    }
    older.set([...older(), ...result.entries]);
    if (result.entries.length < APP_AUDIT_PAGE) olderDone.set(true);
  };
  return (
    <View testID="app-history" class="gap-3">
      <View testID="app-versions" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.history.versions")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.history.versionsHelp")}
        </Text>
        <If when={versionsLoading() && versions() === null}>
          <Text testID="app-versions-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={versionsError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-versions-load-error" class="text-sm text-destructive">
              {t("admin.apps.history.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-versions-retry"
              onPress={() => void loadVersions()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={versions() !== null && versions()!.length === 0}>
          <Text testID="app-versions-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.history.versionsEmpty")}
          </Text>
        </If>
        <Each of={versionRows()} key={(row) => row.version.revision}>
          {(row) => (
            <View
              testID={`app-version-${row().version.revision}`}
              class="gap-0.5 rounded-xl border border-border p-2"
            >
              <Text class="text-xs font-medium text-foreground">
                {t("admin.apps.history.revision", {
                  revision: row().version.revision,
                })}
                {row().approved ? ` · ${t("admin.apps.history.approved")}` : ""}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatAppTime(row().version.created_at)}
              </Text>
              <If when={row().changes.length > 0}>
                <Text
                  class="text-xs text-muted-foreground"
                  style={{ fontFamily: "monospace" }}
                >
                  {row().changes.join(", ")}
                </Text>
              </If>
            </View>
          )}
        </Each>
      </View>
      <View testID="app-audit" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.history.audit")}
        </Text>
        <If when={auditLoading() && audit() === null}>
          <Text testID="app-audit-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={auditError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-audit-load-error" class="text-sm text-destructive">
              {t("admin.apps.history.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-audit-retry"
              onPress={() => void loadAudit()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={audit() !== null && audit()!.length === 0}>
          <Text testID="app-audit-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.history.auditEmpty")}
          </Text>
        </If>
        <AppAuditList
          session={session}
          entries={() => audit() ?? []}
          testIDPrefix="app-audit-entry"
        />
      </View>
      <If when={postsLoading() || postsError() || postEntries().length > 0}>
        <View testID="app-post-audit" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.history.posts")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.history.postsHelp")}
          </Text>
          <If when={postsLoading() && posts() === null}>
            <Text testID="app-post-audit-loading" class="text-sm text-muted-foreground">
              {t("chat.loading")}
            </Text>
          </If>
          <If when={postsError()}>
            <View role="alert" class="gap-2">
              <Text testID="app-post-audit-load-error" class="text-sm text-destructive">
                {t("admin.apps.history.loadError")}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="app-post-audit-retry"
                onPress={() => void loadPosts()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <AppAuditList
            session={session}
            entries={postEntries}
            testIDPrefix="app-post-audit-entry"
          />
          <If when={canLoadMore() || moreError()}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-post-audit-more"
              disabled={moreLoading()}
              onPress={() => void loadMore()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {moreError()
                  ? t("admin.apps.history.retry")
                  : t("admin.apps.history.loadMore")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
    </View>
  );
}

function AppWebhooksPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  onChanged: () => void;
  onRefreshDetail: () => Promise<void>;
}) {
  const session = props.session;
  const data = signal<{ webhooks: AppWebhook[]; hidden_count: number } | null>(
    null,
  );
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const name = signal("Webhook");
  const channelId = signal("");
  const channelOpen = signal(false);
  const urlVisible = signal<Record<string, boolean>>({});
  const copyState = signal<{ id: string; ok: boolean } | null>(null);
  const appChoices = signal<AppSummary[] | null>(null);
  const appsLoading = signal(false);
  const postingOpen = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppWebhooks(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.webhooks) {
      loadError.set(true);
      return;
    }
    data.set(result.webhooks);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const readOnly = () => props.detail().system_key !== null;
  const installed = () => props.detail().status === "installed";
  const manageableChannels = () => {
    const me = session.me();
    const admin = me?.is_admin === true;
    return session
      .channels()
      .filter((channel) =>
        canManageWebhookChannel(channel, me?.id ?? null, admin),
      );
  };
  const selectedChannel = () =>
    manageableChannels().find((channel) => channel.id === channelId()) ?? null;
  const hookUrl = (hook: AppWebhook) => session.resolveUrl(hook.path);
  const toggleUrl = (id: string) => {
    urlVisible.update((map) => ({ ...map, [id]: !map[id] }));
    if (copyState()?.id === id) copyState.set(null);
  };
  const copyUrl = async (hook: AppWebhook) => {
    try {
      const result = await Clipboard.writeText(hookUrl(hook));
      if (!alive) return;
      copyState.set({ id: hook.id, ok: result !== "failed" });
    } catch {
      if (!alive) return;
      copyState.set({ id: hook.id, ok: false });
    }
  };
  const loadPostingApps = async () => {
    if (appsLoading() || appChoices() !== null) return;
    appsLoading.set(true);
    const result = await session.listApps();
    if (!alive) return;
    appsLoading.set(false);
    if (!result.ok || !result.apps) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    appChoices.set(webhookApps(result.apps));
  };
  const togglePosting = (hookId: string) => {
    if (postingOpen() === hookId) {
      postingOpen.set(null);
      return;
    }
    postingOpen.set(hookId);
    if (appChoices() === null) void loadPostingApps();
  };
  const createWebhook = async () => {
    const cleanName = name().trim();
    const targetChannel = channelId();
    if (
      busy() ||
      readOnly() ||
      cleanName === "" ||
      targetChannel === "" ||
      !installed()
    ) {
      return;
    }
    busy.set(true);
    error.set(null);
    const result = await session.createChannelWebhook(
      targetChannel,
      cleanName,
      props.appId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    name.set("Webhook");
    channelOpen.set(false);
    await load();
    if (!alive) return;
    props.onChanged();
  };
  const rotateWebhook = async (hook: AppWebhook) => {
    if (busy() || readOnly()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.webhooks.rotate"),
      description: t("admin.apps.webhooks.rotateConfirm"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.webhooks.confirm"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.rotateChannelWebhook(
      hook.channel_id,
      hook.id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.webhook) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    const updated = result.webhook;
    urlVisible.update((map) => ({ ...map, [hook.id]: false }));
    copyState.set(null);
    data.update((current) =>
      current
        ? {
            ...current,
            webhooks: current.webhooks.map((item) =>
              item.id === hook.id ? { ...item, ...updated } : item,
            ),
          }
        : current,
    );
  };
  const deleteWebhook = async (hook: AppWebhook) => {
    if (busy() || readOnly()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.webhooks.delete"),
      description: t("admin.apps.webhooks.deleteConfirm"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.webhooks.confirm"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.deleteChannelWebhook(
      hook.channel_id,
      hook.id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    data.update((current) =>
      current
        ? {
            ...current,
            webhooks: current.webhooks.filter((item) => item.id !== hook.id),
          }
        : current,
    );
    if (postingOpen() === hook.id) postingOpen.set(null);
    props.onChanged();
    await props.onRefreshDetail();
  };
  const associateApp = async (hook: AppWebhook, appId: string) => {
    if (busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.setChannelWebhookApp(
      hook.channel_id,
      hook.id,
      appId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    postingOpen.set(null);
    await load();
    if (!alive) return;
    props.onChanged();
  };
  return (
    <View testID="app-webhooks" class="gap-3">
      <View testID="app-webhook-create" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.webhooks.create")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.webhooks.createHelp")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.webhooks.instructions")}
        </Text>
        <If when={installed()}>
          <If when={readOnly()}>
            <Text class="text-xs text-muted-foreground">
              {t("admin.apps.standard")}
            </Text>
          </If>
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.webhooks.name")}
          </Text>
          <TextField
            testID="app-webhook-name"
            accessibilityLabel={t("admin.apps.webhooks.name")}
            value={name()}
            maxLength={80}
            disabled={busy() || readOnly()}
            onChange={(event) => name.set(event.value)}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.webhooks.channel")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="self-start"
            testID="app-webhook-channel-toggle"
            disabled={busy() || readOnly()}
            onPress={() => channelOpen.update((value) => !value)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {selectedChannel()
                ? `#${selectedChannel()!.channel_name}`
                : t("admin.apps.webhooks.chooseChannel")}
            </Text>
          </UiButton>
          <If when={channelOpen()}>
            <View testID="app-webhook-channel-options" class="flex-row flex-wrap gap-1.5">
              <Each of={manageableChannels()} key={(channel) => channel.id}>
                {(channel) => (
                  <UiButton
                    variant={
                      channelId() === channel().id ? "primary" : "secondary"
                    }
                    size="sm"
                    testID={`app-webhook-channel-option-${channel().id}`}
                    disabled={busy() || readOnly()}
                    onPress={() => {
                      channelId.set(channel().id);
                      channelOpen.set(false);
                    }}
                  >
                    <Text
                      class={
                        channelId() === channel().id
                          ? "text-xs font-semibold text-primary-foreground"
                          : "text-xs font-medium text-secondary-foreground"
                      }
                    >
                      {`#${channel().channel_name}`}
                    </Text>
                  </UiButton>
                )}
              </Each>
            </View>
          </If>
          <If when={manageableChannels().length === 0}>
            <Text testID="app-webhook-no-channels" class="text-xs text-muted-foreground">
              {t("admin.apps.webhooks.noChannels")}
            </Text>
          </If>
          <UiButton
            variant="primary"
            size="md"
            class="self-start"
            testID="app-webhook-create-submit"
            disabled={
              busy() ||
              readOnly() ||
              name().trim() === "" ||
              channelId() === ""
            }
            onPress={() => void createWebhook()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("admin.apps.webhooks.create")}
            </Text>
          </UiButton>
        </If>
        <If when={!installed()}>
          <Text testID="app-webhook-needs-install" class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.needsInstall")}
          </Text>
        </If>
      </View>
      <View testID="app-webhook-list" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.webhooks.list")}
        </Text>
        <If when={loading() && data() === null}>
          <Text testID="app-webhooks-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-webhooks-load-error" class="text-sm text-destructive">
              {t("admin.apps.webhooks.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-webhooks-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={error() !== null}>
          <View role="alert">
            <Text testID="app-webhooks-error" class="text-sm text-destructive">
              {error() ?? ""}
            </Text>
          </View>
        </If>
        <If when={data() !== null && data()!.webhooks.length === 0}>
          <Text testID="app-webhooks-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.webhooks.empty")}
          </Text>
        </If>
        <Each of={data()?.webhooks ?? []} key={(hook) => hook.id}>
          {(hook) => (
            <View
              testID={`app-webhook-${hook().id}`}
              class="gap-2 rounded-xl border border-border p-3"
            >
              <Text class="text-sm font-semibold text-foreground">
                {hook().name}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {`#${hook().channel_name}`}
              </Text>
              <View class="gap-1">
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="self-start"
                  testID={`app-webhook-posting-toggle-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => togglePosting(hook().id)}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("admin.apps.webhooks.changePostingApp")}
                  </Text>
                </UiButton>
                <If when={postingOpen() === hook().id}>
                  <If when={appsLoading()}>
                    <Text class="text-xs text-muted-foreground">
                      {t("chat.loading")}
                    </Text>
                  </If>
                  <View
                    testID={`app-webhook-posting-options-${hook().id}`}
                    class="flex-row flex-wrap gap-1.5"
                  >
                    <Each of={appChoices() ?? []} key={(app) => app.id}>
                      {(app) => (
                        <UiButton
                          variant={
                            app().bot_user_id === hook().bot_user_id
                              ? "primary"
                              : "secondary"
                          }
                          size="sm"
                          testID={`app-webhook-posting-option-${hook().id}-${app().id}`}
                          disabled={busy() || readOnly()}
                          onPress={() => void associateApp(hook(), app().id)}
                        >
                          <Text
                            class={
                              app().bot_user_id === hook().bot_user_id
                                ? "text-xs font-semibold text-primary-foreground"
                                : "text-xs font-medium text-secondary-foreground"
                            }
                          >
                            {app().name}
                          </Text>
                        </UiButton>
                      )}
                    </Each>
                  </View>
                  <If when={appChoices() !== null && appChoices()!.length === 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.webhooks.choosePostingApp")}
                    </Text>
                  </If>
                </If>
              </View>
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.webhooks.url")}
                </Text>
                <Text
                  testID={`app-webhook-url-value-${hook().id}`}
                  class="text-xs text-foreground"
                  style={{ fontFamily: "monospace", lineHeight: 18 }}
                >
                  {urlVisible()[hook().id]
                    ? hookUrl(hook())
                    : "••••••••••••••••"}
                </Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID={`app-webhook-url-toggle-${hook().id}`}
                    accessibilityLabel={
                      urlVisible()[hook().id]
                        ? t("admin.apps.webhooks.hideUrl")
                        : t("admin.apps.webhooks.showUrl")
                    }
                    onPress={() => toggleUrl(hook().id)}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {urlVisible()[hook().id]
                        ? t("admin.apps.webhooks.hideUrl")
                        : t("admin.apps.webhooks.showUrl")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="outline"
                    size="sm"
                    testID={`app-webhook-url-copy-${hook().id}`}
                    accessibilityLabel={t("admin.apps.webhooks.copyLabel")}
                    onPress={() => void copyUrl(hook())}
                  >
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.webhooks.copy")}
                    </Text>
                  </UiButton>
                </View>
                <If when={copyState()?.id === hook().id}>
                  <Text
                    testID={`app-webhook-copy-status-${hook().id}`}
                    class={
                      copyState()?.ok
                        ? "text-xs text-muted-foreground"
                        : "text-xs text-destructive"
                    }
                  >
                    {copyState()?.ok
                      ? t("admin.apps.webhooks.copied")
                      : t("admin.apps.webhooks.copyError")}
                  </Text>
                </If>
              </View>
              <View class="flex-row flex-wrap gap-2">
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-webhook-rotate-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => void rotateWebhook(hook())}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.webhooks.rotate")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-webhook-delete-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => void deleteWebhook(hook())}
                >
                  <Text class="text-xs font-medium text-destructive">
                    {t("admin.apps.webhooks.delete")}
                  </Text>
                </UiButton>
              </View>
            </View>
          )}
        </Each>
        <If when={data() !== null && data()!.hidden_count > 0}>
          <Text testID="app-webhook-hidden" class="text-xs text-muted-foreground">
            {t(
              data()!.hidden_count === 1
                ? "admin.apps.webhooks.hiddenOne"
                : "admin.apps.webhooks.hidden",
              { count: data()!.hidden_count },
            )}
          </Text>
        </If>
      </View>
    </View>
  );
}

function AppCredentialsPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
}) {
  const session = props.session;
  const credentials = signal<AppCredential[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  const token = signal<string | null>(null);
  const tokenCopied = signal(false);
  const secret = signal<string | null>(null);
  const secretCopied = signal(false);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppCredentials(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.credentials) {
      loadError.set(true);
      return;
    }
    credentials.set(result.credentials);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const installed = () =>
    props.detail().status === "installed" &&
    props.detail().installation?.active === true;
  const http = () => props.detail().installation?.transport === "http";
  const issueToken = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    tokenCopied.set(false);
    const result = await session.issueAppToken(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.token) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    token.set(result.token);
    void load();
  };
  const copyToken = async () => {
    const value = token();
    if (!value) return;
    try {
      const result = await Clipboard.writeText(value);
      if (result !== "failed") tokenCopied.set(true);
    } catch {
      // Leave the token visible to copy manually.
    }
  };
  const copySecret = async () => {
    const value = secret();
    if (!value) return;
    try {
      const result = await Clipboard.writeText(value);
      if (result !== "failed") secretCopied.set(true);
    } catch {
      // Leave the secret visible to copy manually.
    }
  };
  const showSecret = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    secretCopied.set(false);
    const result = await session.fetchAppSigningSecret(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.secret) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    secret.set(result.secret);
  };
  const rotateSecret = async () => {
    if (busy()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.credentials.rotateSecret"),
      description: t("admin.apps.credentials.rotateHelp"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.credentials.rotateSecret"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    busy.set(true);
    actionError.set(null);
    secretCopied.set(false);
    const result = await session.rotateAppSigningSecret(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.secret) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    secret.set(result.secret);
  };
  const revokeCredential = async (credentialId: string) => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.revokeAppCredential(
      props.appId,
      credentialId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    await load();
  };
  const credentialStateText = (record: AppCredential) => {
    const state = appCredentialState(record);
    if (state === "refreshable") {
      return t("admin.apps.credentials.state.refreshable", {
        time: formatAppTime(record.refresh_expires_at),
      });
    }
    const base = t(`admin.apps.credentials.state.${state}`);
    return state === "active" && record.expires_at
      ? `${base} · ${t("admin.apps.credentials.expires", {
          time: formatAppTime(record.expires_at),
        })}`
      : base;
  };
  return (
    <View testID="app-credentials" class="gap-3">
      <View class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.botToken")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.credentials.botTokenHelp")}
        </Text>
        <If when={installed() && !props.detail().manifest.notification_only}>
          <UiButton
            variant="secondary"
            size="md"
            class="self-start"
            testID="app-issue-token"
            disabled={busy()}
            onPress={() => void issueToken()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("admin.apps.credentials.issueToken")}
            </Text>
          </UiButton>
        </If>
        <If when={!(installed() && !props.detail().manifest.notification_only)}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.needsInstall")}
          </Text>
        </If>
        <If when={token() !== null}>
          <View class="gap-2 rounded-xl bg-secondary p-3">
            <Text class="text-xs text-destructive">
              {t("admin.apps.credentials.tokenOnce")}
            </Text>
            <Text
              testID="app-token-value"
              class="text-xs text-foreground"
              style={{ fontFamily: "monospace", lineHeight: 18 }}
            >
              {token() ?? ""}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-token-copy"
              onPress={() => void copyToken()}
            >
              <Text class="text-xs font-medium text-foreground">
                {tokenCopied()
                  ? t("admin.apps.credentials.copied")
                  : t("admin.apps.credentials.copy")}
              </Text>
            </UiButton>
          </View>
        </If>
      </View>
      <View testID="app-signing-secret" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.signingSecret")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.credentials.signingSecretHelp")}
        </Text>
        <If when={installed() && http()}>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="secondary"
              size="md"
              testID="app-show-secret"
              disabled={busy()}
              onPress={() => void showSecret()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("admin.apps.credentials.showSecret")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="md"
              testID="app-rotate-secret"
              disabled={busy()}
              onPress={() => void rotateSecret()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("admin.apps.credentials.rotateSecret")}
              </Text>
            </UiButton>
          </View>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.credentials.secretAudited")}
          </Text>
          <If when={secret() !== null}>
            <View class="gap-2 rounded-xl bg-secondary p-3">
              <Text
                testID="app-secret-value"
                class="text-xs text-foreground"
                style={{ fontFamily: "monospace", lineHeight: 18 }}
              >
                {secret() ?? ""}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="app-secret-copy"
                onPress={() => void copySecret()}
              >
                <Text class="text-xs font-medium text-foreground">
                  {secretCopied()
                    ? t("admin.apps.credentials.copied")
                    : t("admin.apps.credentials.copy")}
                </Text>
              </UiButton>
            </View>
          </If>
        </If>
        <If when={!(installed() && http())}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.secretHttpOnly")}
          </Text>
        </If>
      </View>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="app-credentials-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <View testID="app-credential-list" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.issued")}
        </Text>
        <If when={loading() && credentials() === null}>
          <Text class="text-sm text-muted-foreground">{t("chat.loading")}</Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-credentials-load-error" class="text-sm text-destructive">
              {t("admin.apps.credentials.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-credentials-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={credentials() !== null && credentials()!.length === 0}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.none")}
          </Text>
        </If>
        <Each of={credentials() ?? []} key={(credential) => credential.id}>
          {(credential) => (
            <View
              testID={`app-credential-${credential().id}`}
              class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  class="text-xs font-medium text-foreground"
                  style={{ fontFamily: "monospace" }}
                >
                  {credential().id.slice(0, 8)}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {credential().user_id
                    ? t("admin.apps.credentials.userToken")
                    : t("admin.apps.credentials.botType")}{" "}
                  · {credential().scopes.join(", ")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {credentialStateText(credential())}
                </Text>
              </View>
              <If
                when={
                  appCredentialState(credential()) === "active" ||
                  appCredentialState(credential()) === "refreshable"
                }
              >
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-credential-revoke-${credential().id}`}
                  disabled={busy()}
                  onPress={() => void revokeCredential(credential().id)}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.credentials.revoke")}
                  </Text>
                </UiButton>
              </If>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function AppDeliveriesPanel(props: { session: Session; appId: string }) {
  const session = props.session;
  const deliveries = signal<AppDelivery[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppDeliveries(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.deliveries) {
      loadError.set(true);
      return;
    }
    deliveries.set(result.deliveries);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const retry = async (deliveryId: string) => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.retryAppDelivery(props.appId, deliveryId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.deliveries.error")),
      );
      return;
    }
    await load();
  };
  return (
    <View testID="app-deliveries" class="gap-3">
      <View class="flex-row items-start justify-between gap-2">
        <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
          {t("admin.apps.deliveries.help")}
        </Text>
        <UiButton
          variant="secondary"
          size="sm"
          testID="app-deliveries-refresh"
          disabled={loading()}
          onPress={() => void load()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.apps.refresh")}
          </Text>
        </UiButton>
      </View>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="app-deliveries-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={loading() && deliveries() === null}>
        <Text testID="app-deliveries-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="app-deliveries-load-error" class="text-sm text-destructive">
            {t("admin.apps.deliveries.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="app-deliveries-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={deliveries() !== null && deliveries()!.length === 0}>
        <Text testID="app-deliveries-empty" class="text-sm text-muted-foreground">
          {t("admin.apps.deliveries.none")}
        </Text>
      </If>
      <Each of={deliveries() ?? []} key={(delivery) => delivery.id}>
        {(delivery) => (
          <View
            testID={`app-delivery-${delivery().id}`}
            class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text
                class="text-xs font-medium text-foreground"
                style={{ fontFamily: "monospace" }}
              >
                {delivery().type}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatAppTime(delivery().created_at)} ·{" "}
                {t("admin.apps.deliveries.attempts", {
                  count: delivery().attempts,
                })}{" "}
                ·{" "}
                {t(
                  delivery().acked_at
                    ? "admin.apps.deliveries.delivered"
                    : "admin.apps.deliveries.pending",
                )}
              </Text>
              <If
                when={
                  delivery().acked_at === null &&
                  delivery().last_error !== null
                }
              >
                <Text class="text-xs text-destructive">
                  {delivery().last_error ?? ""}
                </Text>
              </If>
            </View>
            <If when={delivery().acked_at === null}>
              <UiButton
                variant="outline"
                size="sm"
                testID={`app-delivery-retry-${delivery().id}`}
                disabled={busy()}
                onPress={() => void retry(delivery().id)}
              >
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.deliveries.retry")}
                </Text>
              </UiButton>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

function slackImportFailure(result: AdminActionResult): string {
  if (result.status === 403) return t("admin.slackImport.forbidden");
  if (result.status && result.error) return result.error;
  return t("admin.slackImport.failed");
}

function slackJobTitle(job: SlackImport): string {
  return isSlackExport(job)
    ? job.file_name
    : t("admin.slackImport.runTitle", { name: job.file_name });
}

function slackImportedToLabel(
  target: NonNullable<SlackChannelSummary["existing_channel"]>,
): string {
  const date = target.imported_at
    ? parseTimestamp(target.imported_at)?.toLocaleDateString(locale() || undefined)
    : null;
  if (target.import_kind && date) {
    return t(
      target.import_kind === "created"
        ? "admin.slackImport.importedToCreated"
        : "admin.slackImport.importedToExisting",
      { name: target.name, date },
    );
  }
  return t("admin.slackImport.importedTo", { name: target.name });
}

function SlackFileSummary(props: {
  session: Session;
  job: () => SlackImport;
  onChange: (job: SlackImport) => void;
  onError: (result: AdminActionResult) => void;
}) {
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const fetchFiles = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await props.session.fetchSlackImportFiles(props.job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onChange(result.job);
    else props.onError(result);
  };
  return (
    <View class="w-full gap-2 text-sm">
      <If when={props.job().pending_files > 0}>
        <Text class="text-xs text-muted-foreground">
          {t("admin.slackImport.pendingFiles", {
            count: props.job().pending_files,
          })}
        </Text>
      </If>
      <If when={props.job().failed_files > 0}>
        <Text class="text-xs text-destructive">
          {t("admin.slackImport.failedFiles", {
            count: props.job().failed_files,
          })}
        </Text>
      </If>
      <UiButton
        variant="outline"
        size="sm"
        class="self-start"
        testID={`slack-fetch-files-${props.job().id}`}
        disabled={pending()}
        accessibilityLabel={t("admin.slackImport.fetchFilesFor", {
          name: props.job().file_name,
        })}
        onPress={() => void fetchFiles()}
      >
        <Text class="text-xs font-medium text-foreground">
          {t("admin.slackImport.fetchFiles")}
        </Text>
      </UiButton>
    </View>
  );
}

function SlackMappingForm(props: {
  session: Session;
  jobId: () => string;
  channels: () => SlackChannelSummary[];
  summary: () => string;
  onStarted: (job: SlackImport) => void;
  onError: (result: AdminActionResult) => void;
}) {
  const mappings = signal<SlackChannelMapping[]>(
    defaultMappings(props.channels()),
  );
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const targets = () => {
    return props
      .session.channels()
      .filter((channel) => !channel.is_dm && channel.deleted_at === null)
      .slice()
      .sort((a, b) => a.channel_name.localeCompare(b.channel_name))
      .map((channel) => ({
        id: channel.id,
        channel_name: channel.channel_name,
        is_private: channel.is_private,
      }));
  };
  const mappingAt = (index: number): SlackChannelMapping => {
    const existing = mappings()[index];
    if (existing) return existing;
    const channel = props.channels()[index];
    return channel
      ? { slack_channel_id: channel.slack_channel_id, action: "skip" }
      : { slack_channel_id: "", action: "skip" };
  };
  const update = (index: number, mapping: SlackChannelMapping) => {
    mappings.update((list) =>
      list.map((item, i) => (i === index ? mapping : item)),
    );
  };
  const selectedCount = () =>
    mappings().filter((mapping) => mapping.action !== "skip").length;
  const creating = () =>
    mappings().filter(
      (mapping): mapping is Extract<SlackChannelMapping, { action: "create" }> =>
        mapping.action === "create",
    );
  const allArchive = () => {
    const list = creating();
    return list.length > 0 && list.every((mapping) => mapping.archive === true);
  };
  const submit = async () => {
    if (pending()) return;
    const list = mappings();
    if (list.filter((mapping) => mapping.action !== "skip").length === 0) return;
    pending.set(true);
    const result = await props.session.startSlackImport(props.jobId(), list);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) {
      mappings.set(defaultMappings(props.channels()));
      props.onStarted(result.job);
      return;
    }
    props.onError(result);
  };
  return (
    <View class="gap-2">
      <Text class="text-sm text-muted-foreground">{props.summary()}</Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <UiButton
          variant="outline"
          size="sm"
          testID="slack-bulk-create"
          disabled={pending()}
          onPress={() =>
            mappings.set(
              applyBulkAction(props.channels(), mappings(), "create"),
            )
          }
        >
          <Text class="text-xs font-medium text-foreground">
            {t("admin.slackImport.bulkCreate")}
          </Text>
        </UiButton>
        <UiButton
          variant="outline"
          size="sm"
          testID="slack-bulk-skip"
          disabled={pending()}
          onPress={() =>
            mappings.set(applyBulkAction(props.channels(), mappings(), "skip"))
          }
        >
          <Text class="text-xs font-medium text-foreground">
            {t("admin.slackImport.bulkSkip")}
          </Text>
        </UiButton>
      </View>
      <View class="flex-row items-center gap-2">
        <UiSwitch
          testID="slack-bulk-archive"
          accessibilityLabel={t("admin.slackImport.bulkArchive")}
          checked={allArchive()}
          disabled={pending() || creating().length === 0}
          onChange={(checked) =>
            mappings.set(applyBulkArchive(mappings(), checked))
          }
          class="flex-row items-center"
        />
        <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
          {t("admin.slackImport.bulkArchive")}
        </Text>
      </View>
      <Each
        of={props.channels()}
        key={(channel) => channel.slack_channel_id}
      >
        {(channel, index) => (
          <View
            testID={`slack-channel-${channel().slack_channel_id}`}
            class="gap-2 rounded-xl border border-border p-3"
          >
            <Text class="text-sm font-medium text-foreground">
              #{channel().name}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("admin.slackImport.channelStats", {
                messages: channel().message_count,
                members: channel().members,
              })}
            </Text>
            <If when={channel().is_private}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.slackImport.private")}
              </Text>
            </If>
            <If when={channel().existing_channel !== null}>
              <Text class="text-xs text-muted-foreground">
                {slackImportedToLabel(channel().existing_channel!)}
              </Text>
            </If>
            <If when={channel().existing_hidden}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.slackImport.importedToHidden")}
              </Text>
            </If>
            <If when={channel().deleted_channel !== null}>
              <Text class="text-xs text-destructive">
                {t("admin.slackImport.deletedTarget", {
                  name: channel().deleted_channel ?? "",
                })}
              </Text>
            </If>
            <View>
              <SegmentedTabs
                value={mappingAt(index()).action}
                stretch={false}
                onChange={(value) =>
                  update(
                    index(),
                    mappingFor(
                      channel(),
                      value,
                      targetChoices(channel(), targets()),
                    ),
                  )
                }
                accessibilityLabel={t("admin.slackImport.actionFor", { name: channel().name })}
                options={[
                  {
                    value: "create" as const,
                    testID: `slack-action-${channel().slack_channel_id}-create`,
                    label: t("admin.slackImport.actionCreate"),
                    disabled:
                      pending() ||
                      channel().existing_channel !== null ||
                      channel().existing_hidden ||
                      channel().deleted_channel !== null,
                  },
                  {
                    value: "existing" as const,
                    testID: `slack-action-${channel().slack_channel_id}-existing`,
                    label: t("admin.slackImport.actionExisting"),
                    disabled:
                      pending() ||
                      targetChoices(channel(), targets()).length === 0 ||
                      channel().deleted_channel !== null,
                  },
                  {
                    value: "skip" as const,
                    testID: `slack-action-${channel().slack_channel_id}-skip`,
                    label: t("admin.slackImport.actionSkip"),
                    disabled: pending(),
                  },
                ]}
              />
            </View>
            <If when={mappingAt(index()).action === "create"}>
              <TextField
                testID={`slack-channel-name-${channel().slack_channel_id}`}
                accessibilityLabel={t("admin.slackImport.channelName", {
                  name: channel().name,
                })}
                value={
                  mappingAt(index()).action === "create"
                    ? (mappingAt(index()) as Extract<
                        SlackChannelMapping,
                        { action: "create" }
                      >).name
                    : ""
                }
                disabled={pending()}
                onChange={(event) => {
                  const current = mappingAt(index());
                  if (current.action !== "create") return;
                  update(index(), { ...current, name: event.value });
                }}
              />
              <View class="flex-row items-center gap-2">
                <UiSwitch
                  testID={`slack-archive-${channel().slack_channel_id}`}
                  accessibilityLabel={t("admin.slackImport.archiveFor", {
                    name: channel().name,
                  })}
                  checked={
                    mappingAt(index()).action === "create" &&
                    (mappingAt(index()) as Extract<
                      SlackChannelMapping,
                      { action: "create" }
                    >).archive === true
                  }
                  disabled={pending()}
                  onChange={(checked) => {
                    const current = mappingAt(index());
                    if (current.action !== "create") return;
                    update(index(), { ...current, archive: checked });
                  }}
                />
                <Text class="text-xs text-muted-foreground">
                  {t("admin.slackImport.archive")}
                </Text>
              </View>
            </If>
            <If when={mappingAt(index()).action === "existing"}>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each
                  of={targetChoices(channel(), targets())}
                  key={(choice) => choice.id}
                >
                  {(choice) => (
                    <UiButton
                      variant={
                        mappingAt(index()).action === "existing" &&
                        (mappingAt(index()) as Extract<
                          SlackChannelMapping,
                          { action: "existing" }
                        >).channel_id === choice().id
                          ? "primary"
                          : "secondary"
                      }
                      size="sm"
                      testID={`slack-target-${channel().slack_channel_id}-${choice().id}`}
                      disabled={
                        pending() ||
                        channel().existing_channel !== null ||
                        channel().existing_hidden
                      }
                      onPress={() => {
                        const current = mappingAt(index());
                        if (current.action !== "existing") return;
                        update(index(), {
                          ...current,
                          channel_id: choice().id,
                        });
                      }}
                    >
                      <Text
                        class={
                          mappingAt(index()).action === "existing" &&
                          (mappingAt(index()) as Extract<
                            SlackChannelMapping,
                            { action: "existing" }
                          >).channel_id === choice().id
                            ? "text-xs font-semibold text-primary-foreground"
                            : "text-xs font-medium text-secondary-foreground"
                        }
                      >
                        #{choice().channel_name}
                      </Text>
                    </UiButton>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </Each>
      <UiButton
        variant="primary"
        size="md"
        class="self-start"
        testID="slack-start"
        disabled={pending() || selectedCount() === 0}
        onPress={() => void submit()}
      >
        <Text class="text-sm font-semibold text-primary-foreground">
          {t("admin.slackImport.start", { count: selectedCount() })}
        </Text>
      </UiButton>
    </View>
  );
}

function SlackImportCard(props: {
  session: Session;
  job: () => SlackImport;
  onReplace: (job: SlackImport) => void;
  onReload: () => void;
  onError: (result: AdminActionResult) => void;
}) {
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const job = () => props.job();
  const cancellableExport = () =>
    isSlackExport(job()) &&
    ["uploading", "ready", "failed"].includes(job().status);
  const cancelExport = async () => {
    if (pending()) return;
    const confirmed = await showConfirm({
      title: t("admin.slackImport.cancelTitle"),
      description: t("admin.slackImport.cancelDescription"),
      actions: [
        {
          id: "cancel",
          label: t("admin.slackImport.cancel"),
          role: "destructive",
        },
        { id: "keep", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "cancel") return;
    pending.set(true);
    const result = await props.session.cancelSlackImport(job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onReplace(result.job);
    else props.onError(result);
  };
  const dismissRun = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await props.session.cancelSlackImport(job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onReplace(result.job);
    else props.onError(result);
  };
  return (
    <View
      testID={`slack-import-${job().id}`}
      class="gap-2 rounded-xl border border-border p-3"
    >
      <Text class="text-sm font-semibold text-foreground">
        {slackJobTitle(job())}
      </Text>
      <Text
        testID={`slack-import-status-${job().id}`}
        class="text-xs text-muted-foreground"
      >
        {t(`admin.slackImport.status.${job().status}`)}
      </Text>
      <If
        when={
          isSlackExport(job()) &&
          job().status === "ready" &&
          job().analysis !== null
        }
      >
        <SlackMappingForm
          session={props.session}
          jobId={() => job().id}
          channels={() => job().analysis?.channels ?? []}
          summary={() =>
            t("admin.slackImport.summary", {
              channels: job().analysis?.channels.length ?? 0,
              users: job().analysis?.user_count ?? 0,
            })
          }
          onStarted={(started) => {
            props.onReplace(started);
            props.onReload();
          }}
          onError={props.onError}
        />
      </If>
      <If when={job().status === "importing"}>
        <Text class="text-sm text-muted-foreground">
          {t("admin.slackImport.progressMessages", {
            done: job().processed_messages,
            total: job().total_messages,
          })}
        </Text>
      </If>
      <If when={job().status === "fetching_files"}>
        <Text class="text-sm text-muted-foreground">
          {t("admin.slackImport.progressFiles", {
            done: job().processed_files,
            total: job().total_files,
          })}
        </Text>
      </If>
      <If when={job().status === "completed"}>
        <Text class="text-sm text-foreground">
          {t("admin.slackImport.completed", {
            count: job().processed_messages,
          })}
        </Text>
      </If>
      <If when={job().status === "failed" && job().error !== null}>
        <View role="alert">
          <Text
            testID={`slack-import-error-${job().id}`}
            class="text-sm text-destructive"
          >
            {job().error ?? ""}
          </Text>
        </View>
      </If>
      <If when={job().status === "completed" && retryableFiles(job()) > 0}>
        <SlackFileSummary
          session={props.session}
          job={() => job()}
          onChange={props.onReplace}
          onError={props.onError}
        />
      </If>
      <If when={cancellableExport()}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID={`slack-cancel-${job().id}`}
          disabled={pending()}
          onPress={() => void cancelExport()}
        >
          <Text class="text-xs font-medium text-destructive">
            {t("admin.slackImport.cancel")}
          </Text>
        </UiButton>
      </If>
      <If when={!isSlackExport(job()) && job().status === "failed"}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID={`slack-dismiss-${job().id}`}
          disabled={pending()}
          onPress={() => void dismissRun()}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("admin.slackImport.dismiss")}
          </Text>
        </UiButton>
      </If>
    </View>
  );
}

function AdminSlackImportPanel(props: { session: Session }) {
  const session = props.session;
  const imports = signal<SlackImport[] | null>(null);
  const loadError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const uploading = signal(false);
  const uploadProgress = signal<number | null>(null);
  let alive = true;
  let errorSnapshot: string | null = null;
  let uploadController: AbortController | null = null;
  let uploadJobId: string | null = null;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
    uploadController?.abort();
    uploadController = null;
  });
  const load = async () => {
    const seq = ++loadSeq;
    const result = await session.listSlackImports();
    if (!alive || seq !== loadSeq) return;
    if (!result.ok || !result.imports) {
      loadError.set(slackImportFailure(result));
      return;
    }
    loadError.set(null);
    const value = result.imports;
    imports.set(value);
    const snapshot = slackImportsSnapshot(value);
    if (errorSnapshot === "") errorSnapshot = snapshot;
    else if (errorSnapshot !== null && errorSnapshot !== snapshot) {
      errorSnapshot = null;
      actionError.set(null);
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  effect(() => {
    const list = imports();
    const running =
      list?.some((job) => SLACK_IMPORT_RUNNING.includes(job.status)) ?? false;
    if (!running) return;
    const timer = setInterval(() => {
      if (alive && lifecycle() !== "background") void load();
    }, 2000);
    return () => clearInterval(timer);
  });
  const replaceJob = (job: SlackImport) => {
    if (
      job.status === "cancelled" &&
      uploadController !== null &&
      uploadJobId === job.id
    ) {
      uploadController.abort();
      uploadController = null;
      uploadJobId = null;
      uploading.set(false);
      uploadProgress.set(null);
    }
    imports.update((list) => [
      job,
      ...(list ?? []).filter((item) => item.id !== job.id),
    ]);
  };
  const fail = (result: AdminActionResult) => {
    actionError.set(slackImportFailure(result));
    errorSnapshot = "";
    void load();
  };
  const uploadFile = async (file: File) => {
    if (uploading()) return;
    actionError.set(null);
    errorSnapshot = null;
    uploading.set(true);
    uploadProgress.set(null);
    const controller = new AbortController();
    uploadController = controller;
    uploadJobId = null;
    const result = await session.uploadSlackImport(file, {
      signal: controller.signal,
      onCreated: (job) => {
        if (!alive || uploadController !== controller) return;
        uploadJobId = job.id;
        replaceJob(job);
      },
      onProgress: (ratio) => {
        if (alive && uploadController === controller) uploadProgress.set(ratio);
      },
    });
    if (!alive) return;
    if (uploadController === controller) {
      uploadController = null;
      uploadJobId = null;
    }
    uploading.set(false);
    uploadProgress.set(null);
    if (!result.ok || !result.job) {
      if (!controller.signal.aborted) {
        actionError.set(slackImportFailure(result));
        errorSnapshot = "";
      }
      void load();
      return;
    }
    replaceJob(result.job);
  };
  const chooseFile = async () => {
    if (uploading() || busy()) return;
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        limit: 1,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
    } catch (error) {
      if (alive) {
        actionError.set(
          error instanceof Error && error.message
            ? error.message
            : t("admin.slackImport.failed"),
        );
      }
      return;
    }
    if (!alive || picked.length === 0) return;
    const entry = picked[0];
    if (entry.status !== "read" || !entry.file || entry.size <= 0) {
      actionError.set(t("admin.slackImport.invalidFile"));
      return;
    }
    await uploadFile(entry.file);
  };
  const cardList = () => splitSlackImports(imports() ?? []);
  const cards = () => cardList().cards;
  const history = () => cardList().history;
  const busy = () =>
    cards().some(
      (job) =>
        isSlackExport(job) &&
        (job.status === "uploading" || job.status === "analyzing"),
    );
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.slackImport.description")}
      </Text>
      <UiButton
        variant="secondary"
        size="md"
        class="self-start"
        testID="slack-choose-file"
        disabled={uploading() || busy()}
        onPress={() => void chooseFile()}
      >
        <Text class="text-sm font-medium text-secondary-foreground">
          {t("admin.slackImport.chooseFile")}
        </Text>
      </UiButton>
      <If when={uploading()}>
        <Text testID="slack-uploading" class="text-sm text-muted-foreground">
          {uploadProgress() === null
            ? t("admin.slackImport.uploading")
            : `${t("admin.slackImport.uploading")} ${Math.round((uploadProgress() ?? 0) * 100)}%`}
        </Text>
      </If>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="slack-action-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={loadError() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="slack-load-error" class="text-sm text-destructive">
            {loadError() ?? ""}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="slack-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={imports() === null && loadError() === null}>
        <Text testID="slack-loading" class="text-sm text-muted-foreground">
          {t("admin.slackImport.loading")}
        </Text>
      </If>
      <Each of={cards()} key={(job) => job.id}>
        {(job) => (
          <SlackImportCard
            session={props.session}
            job={() => job()}
            onReplace={replaceJob}
            onReload={() => void load()}
            onError={fail}
          />
        )}
      </Each>
      <If when={history().length > 0}>
        <View class="gap-2">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.slackImport.history")}
          </Text>
          <Each of={history()} key={(job) => job.id}>
            {(job) => (
              <View
                testID={`slack-history-${job().id}`}
                class="gap-1 rounded-xl border border-border p-3"
              >
                <Text class="text-sm text-foreground">
                  {slackJobTitle(job())}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t(`admin.slackImport.status.${job().status}`)} ·{" "}
                  {formatTimestamp(job().created_at)}
                </Text>
                <If when={retryableFiles(job()) > 0}>
                  <SlackFileSummary
                    session={props.session}
                    job={() => job()}
                    onChange={replaceJob}
                    onError={fail}
                  />
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}

function SettingsSheet(props: { session: Session; open: Signal<boolean> }) {
  const session = props.session;
  const selectedLocale = signal<string | null>(null);
  const view = signal<"main" | "keywords" | "emojis" | "admin" | "apps" | "sip">("main");
  const apubProfile = signal<ApubProfile | null>(null);
  const apubName = signal("");
  const apubSummary = signal("");
  const apubProfileLoading = signal(false);
  const apubProfileSaving = signal(false);
  const apubProfileSaved = signal(false);
  const apubProfileError = signal<string | null>(null);
  const e2eeBusy = signal(false);
  const e2eeError = signal<string | null>(null);
  const e2eeRecoveryKey = signal<string | null>(null);
  const e2eeRecoveryInput = signal("");
  const e2eeCopied = signal(false);
  const e2eeResetMode = signal(false);
  const e2eeDevices = signal<E2eeDevice[] | null>(null);
  const e2eeDevicesError = signal<string | null>(null);
  const e2eeDevicesLoading = signal(false);
  const e2eeRenamingId = signal<string | null>(null);
  const e2eeRenameValue = signal("");
  const e2eeSlots = signal<E2eeKeySlot[] | null>(null);
  const e2eeSlotsError = signal<string | null>(null);
  const e2eeSlotsLoading = signal(false);
  const slotRegenOpen = signal(false);
  const slotRegenInput = signal("");
  const slotNewKey = signal<string | null>(null);
  const slotNewKeyId = signal<string | null>(null);
  const slotNewSlot = signal<Row | null>(null);
  const slotNewCopied = signal(false);
  const verifyError = signal<string | null>(null);
  const revScope = signal<RevocationScope>("full");
  const revRecoveryKey = signal("");
  const revSelected = signal<string[]>([]);
  const revStarted = signal(false);
  const revNewKey = signal<string | null>(null);
  const revBusy = signal(false);
  const revError = signal<string | null>(null);
  const revSuccess = signal<string | null>(null);
  const revCopied = signal(false);
  const revAuthzChecked = signal(false);
  const resetSelected = signal<string[]>([]);
  const resetDevicesChecked = signal(false);
  const deviceNotificationBusy = signal(false);
  const deviceNotificationError = signal<string | null>(null);
  const authzUrls = () => {
    const current = session.auth();
    if (!current || current.mode !== "oidc") return null;
    try {
      const origin = new URL(current.issuer).origin;
      return {
        security: `${origin}/settings/security`,
        services: `${origin}/settings/services`,
      };
    } catch {
      return null;
    }
  };

  const startEncryptionSetup = async () => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    e2eeCopied.set(false);
    const result = await session.prepareEncryptionSetup();
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey) {
      e2eeRecoveryKey.set(result.recoveryKey);
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const confirmEncryptionSetup = async () => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    const result = await session.completeEncryptionSetup();
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRecoveryKey.set(null);
      e2eeRecoveryInput.set("");
      e2eeCopied.set(false);
      e2eeResetMode.set(false);
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const startEncryptionReset = async () => {
    if (e2eeBusy()) return;
    const confirmed = await showConfirm({
      title: t("e2ee.reset.confirmTitle"),
      description: t("e2ee.reset.confirmDescription"),
      actions: [
        { id: "reset", label: t("e2ee.reset.start"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "reset") return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    e2eeCopied.set(false);
    for (const deviceId of resetSelected()) {
      const removed = await session.deleteEncryptionDevice(deviceId);
      if (!removed.ok) {
        e2eeBusy.set(false);
        e2eeError.set(removed.error ?? t("common.error"));
        await refreshEncryptionDevices();
        return;
      }
    }
    const result = await session.beginEncryptionReset();
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey) {
      e2eeResetMode.set(true);
      e2eeRecoveryKey.set(result.recoveryKey);
      resetSelected.set([]);
      resetDevicesChecked.set(false);
      await refreshEncryptionDevices();
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const refreshEncryptionDevices = async () => {
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    if (e2eeDevicesLoading()) return;
    e2eeDevicesLoading.set(true);
    e2eeDevicesError.set(null);
    const result = await session.listEncryptionDevices();
    e2eeDevicesLoading.set(false);
    if (result.ok && result.devices) {
      e2eeDevices.set(result.devices);
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const renameEncryptionDevice = async (deviceId: string) => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    const result = await session.renameEncryptionDevice(deviceId, e2eeRenameValue());
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRenamingId.set(null);
      e2eeRenameValue.set("");
      await refreshEncryptionDevices();
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const deleteEncryptionDevice = async (device: E2eeDevice) => {
    if (e2eeBusy() || device.current) return;
    const confirmed = await showConfirm({
      title: t("e2ee.devices.deleteConfirmTitle"),
      description: t("e2ee.devices.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("e2ee.devices.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "delete") return;
    e2eeBusy.set(true);
    const result = await session.deleteEncryptionDevice(device.device_id);
    e2eeBusy.set(false);
    if (result.ok) {
      await refreshEncryptionDevices();
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const refreshEncryptionSlots = async () => {
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    if (e2eeSlotsLoading()) return;
    e2eeSlotsLoading.set(true);
    const result = await session.listEncryptionKeySlots();
    e2eeSlotsLoading.set(false);
    if (result.ok && result.slots) {
      e2eeSlots.set(result.slots);
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const openRecoverySlotForm = () => {
    slotRegenOpen.set(true);
    slotRegenInput.set("");
    slotNewKey.set(null);
    slotNewKeyId.set(null);
    slotNewSlot.set(null);
    slotNewCopied.set(false);
    e2eeSlotsError.set(null);
  };
  const cancelRecoverySlotRegen = () => {
    slotRegenOpen.set(false);
    slotRegenInput.set("");
    slotNewKey.set(null);
    slotNewKeyId.set(null);
    slotNewSlot.set(null);
    slotNewCopied.set(false);
    e2eeSlotsError.set(null);
  };
  const prepareRecoverySlot = async () => {
    if (e2eeBusy()) return;
    const key = slotRegenInput().trim();
    if (!key) {
      e2eeSlotsError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.prepareEncryptionRecoverySlot(key);
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey && result.keyId && result.slot) {
      slotNewKey.set(result.recoveryKey);
      slotNewKeyId.set(result.keyId);
      slotNewSlot.set(result.slot);
      slotRegenInput.set("");
      slotNewCopied.set(false);
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const saveRecoverySlot = async () => {
    if (e2eeBusy()) return;
    const keyId = slotNewKeyId();
    const slot = slotNewSlot();
    if (!keyId || !slot) return;
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.saveEncryptionRecoverySlot(keyId, slot);
    e2eeBusy.set(false);
    if (result.ok) {
      slotRegenOpen.set(false);
      slotRegenInput.set("");
      slotNewKey.set(null);
      slotNewKeyId.set(null);
      slotNewSlot.set(null);
      slotNewCopied.set(false);
      await refreshEncryptionSlots();
    } else if (result.code === "E2EE_SSSS_CONFLICT") {
      slotRegenOpen.set(false);
      slotRegenInput.set("");
      slotNewKey.set(null);
      slotNewKeyId.set(null);
      slotNewSlot.set(null);
      await refreshEncryptionSlots();
      e2eeSlotsError.set(result.error ?? t("e2ee.errors.ssssConflict"));
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const copyNewRecoveryKey = async () => {
    const key = slotNewKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") slotNewCopied.set(true);
    } catch (error) {
      e2eeSlotsError.set(error instanceof Error ? error.message : String(error));
    }
  };
  const deleteEncryptionSlot = async (slot: E2eeKeySlot) => {
    if (e2eeBusy()) return;
    if ((e2eeSlots() ?? []).length <= 1) {
      e2eeSlotsError.set(t("e2ee.errors.lastSlot"));
      return;
    }
    const confirmed = await showConfirm({
      title:
        slot.kind === "recovery"
          ? t("e2ee.slots.removeRecoveryTitle")
          : t("e2ee.slots.removePasskeyTitle"),
      description:
        slot.kind === "recovery"
          ? t("e2ee.slots.removeRecoveryDescription")
          : t("e2ee.slots.removePasskeyDescription"),
      actions: [
        { id: "remove", label: t("e2ee.slots.removeConfirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "remove") return;
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.deleteEncryptionKeySlot(slot.id);
    e2eeBusy.set(false);
    if (!result.ok) {
      e2eeSlotsError.set(result.error ?? t("common.error"));
      return;
    }
    await refreshEncryptionSlots();
  };
  const verifyPeers = () => {
    const currentMe = session.me();
    if (!currentMe) return [];
    const encryptedChannels = new Set(
      session
        .channels()
        .filter((channel) => session.isChannelEncrypted(channel))
        .map((channel) => channel.id),
    );
    const ids = new Set<string>();
    for (const key of Object.keys(session.memberships())) {
      const separator = key.indexOf(":");
      if (separator < 0) continue;
      const channelId = key.slice(0, separator);
      const userId = key.slice(separator + 1);
      if (encryptedChannels.has(channelId) && userId !== currentMe.id) {
        ids.add(userId);
      }
    }
    return [...ids]
      .map((id) => session.users()[id])
      .filter((user): user is NonNullable<typeof user> => user !== undefined)
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const startVerification = async (userId: string) => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    verifyError.set(null);
    const result = await session.requestEncryptionVerification(userId);
    e2eeBusy.set(false);
    if (!result.ok) verifyError.set(result.error ?? t("common.error"));
  };
  const revNotes = () =>
    Object.entries(session.e2eeRevocationStatus()?.notes ?? {}).map(
      ([user, notes]) => `${user}: ${notes.join(", ")}`,
    );
  const toggleRevDevice = (deviceId: string) => {
    revSelected.update((list) =>
      list.includes(deviceId) ? list.filter((id) => id !== deviceId) : [...list, deviceId],
    );
  };
  const startRevocation = async () => {
    if (revBusy()) return;
    const key = revRecoveryKey().trim();
    if (!key) {
      revError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    revBusy.set(true);
    revError.set(null);
    revSuccess.set(null);
    const result = await session.startEncryptionRevocation(revScope(), key, revSelected());
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(true);
    revNewKey.set(result.recoveryKey ?? null);
    revRecoveryKey.set("");
    revCopied.set(false);
  };
  const resumeEncryptionRevocation = async () => {
    if (revBusy()) return;
    const key = revRecoveryKey().trim();
    if (!key) {
      revError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    revBusy.set(true);
    revError.set(null);
    revSuccess.set(null);
    const result = await session.resumeEncryptionRevocation(key);
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(true);
    revNewKey.set(null);
    revRecoveryKey.set("");
    revCopied.set(false);
  };
  const confirmRevocation = async () => {
    if (revBusy()) return;
    revBusy.set(true);
    revError.set(null);
    const result = await session.continueEncryptionRevocation();
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      void session.refreshRevocationStatus();
      return;
    }
    revStarted.set(false);
    revNewKey.set(null);
    revSelected.set([]);
    revAuthzChecked.set(false);
    revSuccess.set(t("e2ee.revocation.success"));
    await refreshEncryptionDevices();
  };
  const discardRevocation = async () => {
    if (revBusy()) return;
    const confirmed = await showConfirm({
      title: t("e2ee.revocation.discard"),
      description: t("e2ee.revocation.pendingDescription"),
      actions: [
        { id: "discard", label: t("e2ee.revocation.discard"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "discard") return;
    revBusy.set(true);
    const result = await session.abandonEncryptionRevocation();
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(false);
    revNewKey.set(null);
    revSelected.set([]);
    revAuthzChecked.set(false);
    revError.set(null);
  };
  const signOut = async () => {
    if (
      session.e2eeRevocationStatus() !== null ||
      session.e2eeRevocationIntent() !== null ||
      revStarted()
    ) {
      const confirmed = await showConfirm({
        title: t("e2ee.revocation.logoutTitle"),
        description: t("e2ee.revocation.logoutDescription"),
        actions: [
          { id: "logout", label: t("e2ee.revocation.logoutConfirm"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
      });
      if (confirmed.action !== "logout") return;
    }
    props.open.set(false);
    await session.logout();
  };
  const copyRevocationKey = async () => {
    const key = revNewKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") revCopied.set(true);
    } catch (error) {
      revError.set(error instanceof Error ? error.message : String(error));
    }
  };
  effect(() => {
    if (!props.open()) return;
    void Promise.resolve().then(() => session.refreshRevocationStatus());
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    void Promise.resolve().then(() => {
      void refreshEncryptionDevices();
      void refreshEncryptionSlots();
    });
  });
  const unlockEncryption = async () => {
    if (e2eeBusy()) return;
    const key = e2eeRecoveryInput().trim();
    if (!key) {
      e2eeError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    e2eeBusy.set(true);
    e2eeError.set(null);
    const result = await session.unlockEncryption(key);
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRecoveryInput.set("");
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const copyRecoveryKey = async () => {
    const key = e2eeRecoveryKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") e2eeCopied.set(true);
    } catch (error) {
      e2eeError.set(error instanceof Error ? error.message : String(error));
    }
  };
  effect(() => {
    void Storage.getItem(LOCALE_KEY).then((value) => {
      if (value) selectedLocale.set(value);
    });
  });
  const chooseLocale = (tag: string | null) => {
    setLocale(tag);
    selectedLocale.set(tag);
    if (tag) void Storage.setItem(LOCALE_KEY, tag);
    else void Storage.removeItem(LOCALE_KEY);
  };
  const apubNameError = () => {
    const value = apubName().trim();
    if (Array.from(value).length > 100) {
      return t("apub.profileEdit.displayNameTooLong");
    }
    if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) {
      return t("apub.profileEdit.displayNameControl");
    }
    return null;
  };
  const apubSummaryError = () =>
    Array.from(apubSummary()).length > 1000 ? t("apub.profileEdit.bioTooLong") : null;
  const loadApubProfile = async () => {
    if (apubProfileLoading()) return;
    apubProfileLoading.set(true);
    apubProfileError.set(null);
    const result = await session.fetchApubProfile();
    apubProfileLoading.set(false);
    if (result.ok && result.profile) {
      apubProfile.set(result.profile);
      apubName.set(result.profile.display_name);
      apubSummary.set(result.profile.summary);
      apubProfileSaved.set(false);
    } else {
      apubProfileError.set(t("apub.profileEdit.loadError"));
    }
  };
  const saveApubProfile = async () => {
    if (apubProfileSaving()) return;
    if (apubNameError() !== null || apubSummaryError() !== null) return;
    apubProfileSaving.set(true);
    apubProfileError.set(null);
    apubProfileSaved.set(false);
    const result = await session.updateApubProfile(
      apubName().trim(),
      apubSummary(),
    );
    apubProfileSaving.set(false);
    if (!result.ok || !result.profile) {
      apubProfileError.set(result.error ?? t("apub.profileEdit.saveError"));
      return;
    }
    apubProfile.set(result.profile);
    apubName.set(result.profile.display_name);
    apubSummary.set(result.profile.summary);
    apubProfileSaved.set(true);
  };
  const resetApubProfile = () => {
    const current = apubProfile();
    if (!current) return;
    apubName.set(current.display_name);
    apubSummary.set(current.summary);
    apubProfileError.set(null);
    apubProfileSaved.set(false);
  };
  effect(() => {
    if (!props.open()) return;
    void Promise.resolve().then(() => {
      void loadApubProfile();
      void session.refreshNotificationPermission();
    });
  });
  const deviceNotificationsOn = () =>
    session.deviceNotificationsEnabled() &&
    session.notificationPermission() === "granted";
  const deviceNotificationsDescription = () => {
    const permission = session.notificationPermission();
    if (permission === "unavailable") return t("notifications.device.unavailable");
    if (permission === "denied") return t("notifications.device.blocked");
    if (permission === "default") return t("notifications.device.permissionNeeded");
    return session.deviceNotificationsEnabled()
      ? t("notifications.device.onDescription")
      : t("notifications.device.offDescription");
  };
  const toggleDeviceNotifications = async (enabled: boolean) => {
    if (deviceNotificationBusy()) return;
    deviceNotificationBusy.set(true);
    deviceNotificationError.set(null);
    const result = await session.setDeviceNotificationsEnabled(enabled);
    deviceNotificationBusy.set(false);
    if (!result.ok) {
      deviceNotificationError.set(
        result.error ?? t("notifications.device.error"),
      );
    }
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => {
        if (!open && view() !== "main") {
          view.set("main");
          return;
        }
        if (!open) view.set("main");
        props.open.set(open);
      }}
      onClose={() => view.set("main")}
      accessibilityLabel={t("settings.title")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <If when={view() === "main"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(560) }} contentClass="gap-4">
        <SheetHeader
          title={t("settings.title")}
          onClose={() => props.open.set(false)}
          closeLabel={t("settings.close")}
          closeTestID="settings-close"
        />
        <View class="gap-1 rounded-xl bg-secondary p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.account")}
          </Text>
          <Text class="text-base font-semibold text-secondary-foreground">
            {session.me() ? displayNameOf(session.me()!) : ""}
          </Text>
          <Text class="text-sm text-muted-foreground">
            {session.me() ? `@${session.me()!.user_name}` : ""}
          </Text>
        </View>
        <View testID="apub-profile-settings" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("apub.profileEdit.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("apub.profileEdit.description")}
          </Text>
          <If when={apubProfileLoading() && apubProfile() === null}>
            <Text testID="apub-profile-loading" class="text-sm text-muted-foreground">
              {t("apub.profileEdit.loading")}
            </Text>
          </If>
          <If
            when={
              apubProfile() === null &&
              !apubProfileLoading() &&
              apubProfileError() !== null
            }
          >
            <View class="gap-2">
              <Text testID="apub-profile-load-error" class="text-xs text-destructive">
                {apubProfileError() ?? ""}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="apub-profile-reload"
                onPress={() => void loadApubProfile()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={apubProfile() !== null}>
            <View testID="apub-profile-form" class="gap-2">
              <Text class="text-xs font-medium text-foreground">
                {t("apub.profileEdit.displayName")}
              </Text>
              <TextField
                testID="apub-profile-display-name"
                value={apubName()}
                placeholder={apubProfile()?.default_display_name ?? ""}
                disabled={apubProfileSaving()}
                onChange={(event) => {
                  apubName.set(event.value);
                  apubProfileSaved.set(false);
                  apubProfileError.set(null);
                }}
              />
              <Text class="text-xs text-muted-foreground">
                {t("apub.profileEdit.displayNameHint")}
              </Text>
              <If when={apubNameError() !== null}>
                <Text
                  testID="apub-profile-display-name-error"
                  class="text-xs text-destructive"
                >
                  {apubNameError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("apub.profileEdit.bio")}
              </Text>
              <TextField
                testID="apub-profile-summary"
                value={apubSummary()}
                multiline
                disabled={apubProfileSaving()}
                onChange={(event) => {
                  apubSummary.set(event.value);
                  apubProfileSaved.set(false);
                  apubProfileError.set(null);
                }}
                style={{ minHeight: 96, maxHeight: 220 }}
              />
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <Text class="text-xs text-muted-foreground">
                  {t("apub.profileEdit.bioHint")}
                </Text>
                <If when={apubSummaryError() !== null}>
                  <Text
                    testID="apub-profile-summary-error"
                    class="text-xs text-destructive"
                  >
                    {apubSummaryError() ?? ""}
                  </Text>
                </If>
              </View>
              <If when={apubProfileError() !== null}>
                <Text testID="apub-profile-save-error" class="text-xs text-destructive">
                  {apubProfileError() ?? ""}
                </Text>
              </If>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  variant="primary"
                  size="md"
                  testID="apub-profile-save"
                  disabled={
                    apubProfileSaving() ||
                    apubNameError() !== null ||
                    apubSummaryError() !== null
                  }
                  onPress={() => void saveApubProfile()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {apubProfileSaving()
                      ? t("apub.profileEdit.saving")
                      : t("apub.profileEdit.save")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="md"
                  testID="apub-profile-cancel"
                  disabled={apubProfileSaving()}
                  onPress={resetApubProfile}
                >
                  <Text class="text-xs font-medium text-muted-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
                <If when={apubProfileSaved()}>
                  <Text
                    testID="apub-profile-saved"
                    class="text-xs font-medium text-primary"
                  >
                    {t("apub.profileEdit.saved")}
                  </Text>
                </If>
              </View>
            </View>
          </If>
        </View>
        <View class="gap-1 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.server")}
          </Text>
          <Text class="text-sm text-foreground">{session.auth()?.apiBaseUrl ?? ""}</Text>
          <Text class="text-xs text-muted-foreground">
            {session.auth()?.mode === "dev"
              ? t("settings.connectionDev")
              : t("settings.connection")}
          </Text>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("e2ee.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("e2ee.description")}</Text>
          <If when={session.e2eeStatus() === "unavailable"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.unavailable")}</Text>
          </If>
          <If when={session.e2eeStatus() === "loading"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.loading")}</Text>
          </If>
          <If when={session.e2eeStatus() === "error"}>
            <View class="gap-2">
              <Text class="text-sm font-medium text-destructive">
                {t("e2ee.notReadyTitle")}
              </Text>
              <If when={(session.e2eeError() ?? "") !== ""}>
                <Text class="text-xs text-destructive">{session.e2eeError() ?? ""}</Text>
              </If>
              <UiButton
                variant="secondary"
                size="md"
                testID="e2ee-retry"
                onPress={() => void session.refreshEncryptionStatus()}
              >
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={session.e2eeStatus() === "needs_setup"}>
            <If when={e2eeRecoveryKey() !== null}>
              <View class="gap-2 rounded-xl bg-secondary p-3">
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("e2ee.recoveryKeyTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.recoveryKeyDescription")}
                </Text>
                <View testID="e2ee-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                  <Text
                    class="text-base text-card-foreground"
                    style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                  >
                    {e2eeRecoveryKey() ?? ""}
                  </Text>
                </View>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="e2ee-copy-recovery"
                    onPress={() => void copyRecoveryKey()}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {e2eeCopied()
                        ? t("e2ee.recoveryKeyCopied")
                        : t("e2ee.recoveryKeyCopy")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-confirm-recovery"
                    disabled={e2eeBusy()}
                    onPress={() => void confirmEncryptionSetup()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {e2eeBusy()
                        ? t("e2ee.recoveryKeySaving")
                        : t("e2ee.recoveryKeyConfirm")}
                    </Text>
                  </UiButton>
                </View>
              </View>
            </If>
            <If when={e2eeRecoveryKey() === null}>
              <View class="gap-2">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.setupTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.setupDescription")}
                </Text>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="e2ee-setup"
                  disabled={e2eeBusy()}
                  onPress={() => void startEncryptionSetup()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {e2eeBusy() ? t("e2ee.setupPreparing") : t("e2ee.setupStart")}
                  </Text>
                </UiButton>
              </View>
            </If>
          </If>
          <If when={session.e2eeStatus() === "locked"}>
            <If when={!(e2eeResetMode() && e2eeRecoveryKey() !== null)}>
              <View class="gap-2">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.lockedTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.lockedDescription")}
                </Text>
                <TextField
                  testID="e2ee-recovery-input"
                  value={e2eeRecoveryInput()}
                  placeholder={t("e2ee.recoveryKeyPlaceholder")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={(event) => e2eeRecoveryInput.set(event.value)}
                />
                <UiButton
                  variant="primary"
                  size="md"
                  testID="e2ee-unlock"
                  disabled={e2eeBusy() || e2eeRecoveryInput().trim() === ""}
                  onPress={() => void unlockEncryption()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {e2eeBusy() ? t("e2ee.unlocking") : t("e2ee.unlock")}
                  </Text>
                </UiButton>
                <View class="gap-2 border-t border-border pt-3">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.reset.title")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.reset.description")}
                  </Text>
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.reset.devicesTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.reset.devicesDescription")}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={(e2eeDevices() ?? []).filter(
                        (device) =>
                          !device.current &&
                          device.device_id !== (session.e2eeDeviceId() ?? ""),
                      )}
                      key={(device) => device.device_id}
                    >
                      {(device) => (
                        <CheckboxField
                          inline
                          testID={`e2ee-reset-device-${device().device_id}`}
                          label={
                            device().display_name ||
                            device().device_id.slice(0, 8)
                          }
                          checked={resetSelected().includes(
                            device().device_id,
                          )}
                          onChange={(checked) =>
                            resetSelected.update((list) =>
                              checked
                                ? list.includes(device().device_id)
                                  ? list
                                  : [...list, device().device_id]
                                : list.filter(
                                    (id) => id !== device().device_id,
                                  ),
                            )
                          }
                        />
                      )}
                    </Each>
                  </View>
                  <CheckboxField
                    inline
                    testID="e2ee-reset-devices-confirm"
                    label={t("e2ee.reset.devicesConfirm")}
                    checked={resetDevicesChecked()}
                    onChange={(checked) => resetDevicesChecked.set(checked)}
                    class="self-start"
                  />
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-reset"
                    disabled={e2eeBusy() || !resetDevicesChecked()}
                    onPress={() => void startEncryptionReset()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.reset.start")}
                    </Text>
                  </UiButton>
                </View>
              </View>
            </If>
            <If when={e2eeResetMode() && e2eeRecoveryKey() !== null}>
              <View class="gap-2 rounded-xl bg-secondary p-3">
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("e2ee.reset.recoveryTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.recoveryKeyDescription")}
                </Text>
                <View testID="e2ee-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                  <Text
                    class="text-base text-card-foreground"
                    style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                  >
                    {e2eeRecoveryKey() ?? ""}
                  </Text>
                </View>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="e2ee-copy-recovery"
                    onPress={() => void copyRecoveryKey()}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {e2eeCopied()
                        ? t("e2ee.recoveryKeyCopied")
                        : t("e2ee.recoveryKeyCopy")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-confirm-recovery"
                    disabled={e2eeBusy()}
                    onPress={() => void confirmEncryptionSetup()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {e2eeBusy() ? t("e2ee.recoveryKeySaving") : t("e2ee.reset.save")}
                    </Text>
                  </UiButton>
                </View>
                <If when={authzUrls() !== null}>
                  <AuthzSteps urls={authzUrls} after={false} />
                  <AuthzSteps urls={authzUrls} after />
                </If>
              </View>
            </If>
          </If>
          <If when={session.e2eeStatus() === "unlocked"}>
            <View class="gap-1">
              <Text class="text-sm font-semibold text-foreground">
                {t("e2ee.unlockedTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("e2ee.unlockedDescription")}
              </Text>
              <If when={(session.e2eeDeviceId() ?? "") !== ""}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.device", {
                    id: (session.e2eeDeviceId() ?? "").slice(0, 8),
                  })}
                </Text>
              </If>
            </View>
            <View testID="e2ee-slots-section" class="gap-2 border-t border-border pt-3">
              <View class="gap-0.5">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.slots.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.description")}
                </Text>
              </View>
              <If when={e2eeSlotsError() !== null}>
                <Text testID="e2ee-slots-error" class="text-xs text-destructive">
                  {e2eeSlotsError() ?? ""}
                </Text>
              </If>
              <If when={e2eeSlotsLoading() && e2eeSlots() === null}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.loading")}
                </Text>
              </If>
              <If when={e2eeSlots() !== null && (e2eeSlots() ?? []).length === 0}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.empty")}
                </Text>
              </If>
              <If when={(e2eeSlots() ?? []).length > 0}>
                <View class="gap-2">
                  <Each of={e2eeSlots() ?? []} key={(slot) => slot.id}>
                    {(slot) => (
                      <View
                        testID={`e2ee-slot-${slot().id}`}
                        class="gap-1.5 rounded-xl border border-border bg-background p-2.5"
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-sm font-medium text-foreground">
                              {slot().kind === "recovery"
                                ? t("e2ee.slots.recovery")
                                : slot().label || t("e2ee.slots.passkey")}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {[
                                slot().created_at
                                  ? t("e2ee.slots.created", {
                                      date: formatTimestamp(slot().created_at ?? ""),
                                    })
                                  : "",
                                slot().last_used_at
                                  ? t("e2ee.slots.lastUsed", {
                                      date: formatTimestamp(slot().last_used_at ?? ""),
                                    })
                                  : t("e2ee.slots.neverUsed"),
                              ]
                                .filter((line) => line !== "")
                                .join(" · ")}
                            </Text>
                          </View>
                          <UiButton
                            variant="ghost"
                            size="sm"
                            testID={`e2ee-slot-delete-${slot().id}`}
                            accessibilityLabel={t("e2ee.slots.remove", {
                              name:
                                slot().kind === "recovery"
                                  ? t("e2ee.slots.recovery")
                                  : slot().label || t("e2ee.slots.passkey"),
                            })}
                            disabled={e2eeBusy() || (e2eeSlots() ?? []).length <= 1}
                            onPress={() => void deleteEncryptionSlot(slot())}
                          >
                            <Text class="text-xs font-medium text-destructive">
                              {t("e2ee.slots.removeConfirm")}
                            </Text>
                          </UiButton>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <If
                when={
                  (e2eeSlots() ?? []).some((slot) => slot.kind === "recovery") &&
                  slotNewKey() === null
                }
              >
                <If when={!slotRegenOpen()}>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-regenerate-recovery"
                    disabled={e2eeBusy()}
                    onPress={openRecoverySlotForm}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.slots.regenerate")}
                    </Text>
                  </UiButton>
                </If>
                <If when={slotRegenOpen()}>
                  <View class="gap-2 rounded-xl border border-border bg-background p-3">
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.slots.inputLabel")}
                    </Text>
                    <TextField
                      testID="e2ee-regenerate-recovery-input"
                      value={slotRegenInput()}
                      placeholder={t("e2ee.recoveryKeyPlaceholder")}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={(event) => slotRegenInput.set(event.value)}
                    />
                    <View class="flex-row flex-wrap items-center gap-2">
                      <UiButton
                        variant="primary"
                        size="md"
                        testID="e2ee-regenerate-recovery-start"
                        disabled={e2eeBusy() || slotRegenInput().trim() === ""}
                        onPress={() => void prepareRecoverySlot()}
                      >
                        <Text class="text-sm font-semibold text-primary-foreground">
                          {e2eeBusy()
                            ? t("e2ee.recoveryKeySaving")
                            : t("e2ee.slots.createNew")}
                        </Text>
                      </UiButton>
                      <UiButton
                        variant="ghost"
                        size="md"
                        disabled={e2eeBusy()}
                        onPress={cancelRecoverySlotRegen}
                      >
                        <Text class="text-xs font-medium text-muted-foreground">
                          {t("e2ee.slots.cancel")}
                        </Text>
                      </UiButton>
                    </View>
                  </View>
                </If>
              </If>
              <If when={slotNewKey() !== null}>
                <View class="gap-2 rounded-xl bg-secondary p-3">
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("e2ee.slots.newTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.slots.newDescription")}
                  </Text>
                  <View testID="e2ee-new-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                    <Text
                      class="text-base text-card-foreground"
                      style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                    >
                      {slotNewKey() ?? ""}
                    </Text>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <UiButton
                      variant="ghost"
                      size="md"
                      testID="e2ee-copy-new-recovery"
                      onPress={() => void copyNewRecoveryKey()}
                    >
                      <Text class="text-xs font-medium text-primary">
                        {slotNewCopied()
                          ? t("e2ee.recoveryKeyCopied")
                          : t("e2ee.recoveryKeyCopy")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="e2ee-save-new-recovery"
                      disabled={e2eeBusy()}
                      onPress={() => void saveRecoverySlot()}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {e2eeBusy() ? t("e2ee.recoveryKeySaving") : t("e2ee.slots.save")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="md"
                      disabled={e2eeBusy()}
                      onPress={cancelRecoverySlotRegen}
                    >
                      <Text class="text-xs font-medium text-muted-foreground">
                        {t("e2ee.slots.cancel")}
                      </Text>
                    </UiButton>
                  </View>
                </View>
              </If>
            </View>
            <View testID="e2ee-verify-section" class="gap-2 border-t border-border pt-3">
              <View class="gap-0.5">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.verification.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.verification.description")}
                </Text>
              </View>
              <If when={verifyError() !== null}>
                <Text testID="e2ee-verify-error" class="text-xs text-destructive">
                  {verifyError() ?? ""}
                </Text>
              </If>
              <If when={verifyPeers().length === 0}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.verification.empty")}
                </Text>
              </If>
              <Each of={verifyPeers()} key={(user) => user.id}>
                {(user) => (
                  <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-background p-2.5">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground line-clamp-1">
                        {displayNameOf(user())}
                      </Text>
                      <Text class="text-xs text-muted-foreground">@{user().user_name}</Text>
                    </View>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      testID={`e2ee-verify-${user().id}`}
                      disabled={e2eeBusy()}
                      onPress={() => void startVerification(user().id)}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("e2ee.sas.start")}
                      </Text>
                    </UiButton>
                  </View>
                )}
              </Each>
            </View>
            <View class="gap-2 border-t border-border pt-3">
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.devices.title")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.devices.description")}
                  </Text>
                </View>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="e2ee-devices-refresh"
                  onPress={() => void refreshEncryptionDevices()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("e2ee.devices.refresh")}
                  </Text>
                </UiButton>
              </View>
              <If when={e2eeDevicesError() !== null}>
                <Text class="text-xs text-destructive">{e2eeDevicesError() ?? ""}</Text>
              </If>
              <If when={e2eeDevicesLoading() && e2eeDevices() === null}>
                <Text class="text-xs text-muted-foreground">{t("e2ee.devices.loading")}</Text>
              </If>
              <If when={e2eeDevices() !== null && (e2eeDevices() ?? []).length === 0}>
                <Text class="text-xs text-muted-foreground">{t("e2ee.devices.empty")}</Text>
              </If>
              <If when={e2eeDevices() !== null && (e2eeDevices() ?? []).length > 0}>
                <View class="gap-2">
                  <Each of={e2eeDevices() ?? []} key={(device) => device.device_id}>
                    {(device) => (
                      <View
                        testID={`e2ee-device-${device().device_id}`}
                        class="gap-1.5 rounded-xl border border-border bg-background p-2.5"
                      >
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Text class="text-sm font-medium text-foreground">
                            {device().display_name || device().device_id.slice(0, 8)}
                          </Text>
                          <If when={device().current}>
                            <Text class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                              {t("e2ee.devices.current")}
                            </Text>
                          </If>
                          <If when={!device().signed}>
                            <Text class="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                              {t("e2ee.devices.unsigned")}
                            </Text>
                          </If>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {device().device_id}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {t("e2ee.devices.created")}: {formatTimestamp(device().created_at)}
                        </Text>
                        <If when={device().last_seen_at !== null}>
                          <Text class="text-xs text-muted-foreground">
                            {t("e2ee.devices.lastSeen")}: {formatTimestamp(device().last_seen_at ?? "")}
                          </Text>
                        </If>
                        <If when={e2eeRenamingId() === device().device_id}>
                          <View class="gap-1.5">
                            <TextField
                              testID={`e2ee-device-name-${device().device_id}`}
                              value={e2eeRenameValue()}
                              placeholder={t("e2ee.devices.namePlaceholder")}
                              onChange={(event) => e2eeRenameValue.set(event.value)}
                            />
                            <View class="flex-row flex-wrap gap-1.5">
                              <UiButton
                                variant="primary"
                                size="sm"
                                testID={`e2ee-device-save-${device().device_id}`}
                                disabled={e2eeBusy() || e2eeRenameValue().trim() === ""}
                                onPress={() => void renameEncryptionDevice(device().device_id)}
                              >
                                <Text class="text-xs font-medium text-primary-foreground">
                                  {t("e2ee.devices.saveName")}
                                </Text>
                              </UiButton>
                              <UiButton
                                variant="ghost"
                                size="sm"
                                onPress={() => {
                                  e2eeRenamingId.set(null);
                                  e2eeRenameValue.set("");
                                }}
                              >
                                <Text class="text-xs text-muted-foreground">
                                  {t("common.cancel")}
                                </Text>
                              </UiButton>
                            </View>
                          </View>
                        </If>
                        <If when={e2eeRenamingId() !== device().device_id}>
                          <View class="flex-row flex-wrap gap-1.5 pt-0.5">
                            <UiButton
                              variant="secondary"
                              size="sm"
                              testID={`e2ee-device-rename-${device().device_id}`}
                              onPress={() => {
                                e2eeRenamingId.set(device().device_id);
                                e2eeRenameValue.set(device().display_name ?? "");
                              }}
                            >
                              <Text class="text-xs font-medium text-secondary-foreground">
                                {t("e2ee.devices.rename")}
                              </Text>
                            </UiButton>
                            <If when={!device().current}>
                              <UiButton
                                variant="ghost"
                                size="sm"
                                testID={`e2ee-device-delete-${device().device_id}`}
                                disabled={e2eeBusy()}
                                onPress={() => void deleteEncryptionDevice(device())}
                              >
                                <Text class="text-xs font-medium text-destructive">
                                  {t("e2ee.devices.delete")}
                                </Text>
                              </UiButton>
                            </If>
                          </View>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
            <View testID="e2ee-revocation-section" class="gap-2 border-t border-border pt-3">
              <Text class="text-sm font-semibold text-foreground">
                {t("e2ee.revocation.title")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("e2ee.revocation.description")}
              </Text>
              <If when={revSuccess() !== null}>
                <Text testID="e2ee-revocation-success" class="text-xs font-medium text-primary">
                  {revSuccess() ?? ""}
                </Text>
              </If>
              <If when={revSuccess() !== null && authzUrls() !== null}>
                <AuthzSteps urls={authzUrls} after />
              </If>
              <If when={revError() !== null}>
                <Text testID="e2ee-revocation-error" class="text-xs text-destructive">
                  {revError() ?? ""}
                </Text>
              </If>
              <If when={revStarted() && session.e2eeRevocationStatus() !== null}>
                <View testID="e2ee-revocation-summary" class="gap-2 rounded-xl border border-border bg-background p-3">
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.scope")}:{" "}
                    {session.e2eeRevocationStatus()?.scope === "full"
                      ? t("e2ee.revocation.scopeFull")
                      : t("e2ee.revocation.scopeDeviceOnly")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.stage")}: {session.e2eeRevocationStatus()?.stage ?? ""}
                  </Text>
                  <If when={(session.e2eeRevocationStatus()?.deleted_devices.length ?? 0) > 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.deletedDevices")}:{" "}
                      {(session.e2eeRevocationStatus()?.deleted_devices ?? []).length}
                    </Text>
                  </If>
                  <If when={revNotes().length > 0}>
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.revocation.notesTitle")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.notesHint")}
                    </Text>
                    <Each of={revNotes()} key={(line) => line}>
                      {(line) => (
                        <Text class="text-xs text-muted-foreground">{line()}</Text>
                      )}
                    </Each>
                  </If>
                  <If when={(session.e2eeRevocationStatus()?.versions_without_key.length ?? 0) > 0}>
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.revocation.versionsWithoutKey")}
                    </Text>
                    <Each
                      of={session.e2eeRevocationStatus()?.versions_without_key ?? []}
                      key={(version) => version}
                    >
                      {(version) => (
                        <Text class="text-xs text-muted-foreground">{version()}</Text>
                      )}
                    </Each>
                  </If>
                  <If when={(session.e2eeRevocationStatus()?.dropped_sessions ?? 0) > 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.droppedSessions", {
                        count: session.e2eeRevocationStatus()?.dropped_sessions ?? 0,
                      })}
                    </Text>
                  </If>
                  <If when={revNewKey() !== null}>
                    <View class="gap-1.5 rounded-lg bg-secondary p-2.5">
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("e2ee.revocation.newRecoveryTitle")}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {t("e2ee.revocation.newRecoveryDescription")}
                      </Text>
                      <View testID="e2ee-revocation-new-key" class="rounded-lg bg-card px-3 py-2.5">
                        <Text
                          class="text-base text-card-foreground"
                          style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                        >
                          {revNewKey() ?? ""}
                        </Text>
                      </View>
                      <UiButton
                        variant="ghost"
                        size="md"
                        class="self-start"
                        testID="e2ee-revocation-copy-key"
                        onPress={() => void copyRevocationKey()}
                      >
                        <Text class="text-xs font-medium text-primary">
                          {revCopied()
                            ? t("e2ee.revocation.copied")
                            : t("e2ee.revocation.copy")}
                        </Text>
                      </UiButton>
                    </View>
                  </If>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-revocation-confirm"
                    disabled={revBusy()}
                    onPress={() => void confirmRevocation()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {revBusy()
                        ? t("e2ee.revocation.confirm")
                        : revNewKey() !== null
                          ? t("e2ee.revocation.confirmWithKey")
                          : t("e2ee.revocation.confirm")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={!revStarted() && session.e2eeRevocationStatus() !== null}>
                <View testID="e2ee-revocation-pending" class="gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.revocation.pendingTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.pendingDescription")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.scope")}:{" "}
                    {session.e2eeRevocationStatus()?.scope === "full"
                      ? t("e2ee.revocation.scopeFull")
                      : t("e2ee.revocation.scopeDeviceOnly")}
                    {" · "}
                    {session.e2eeRevocationStatus()?.stage ?? ""}
                  </Text>
                  <If when={revNotes().length > 0}>
                    <Each of={revNotes()} key={(line) => line}>
                      {(line) => (
                        <Text class="text-xs text-muted-foreground">{line()}</Text>
                      )}
                    </Each>
                  </If>
                  <TextField
                    testID="e2ee-revocation-resume-key"
                    value={revRecoveryKey()}
                    placeholder={t("e2ee.revocation.resumeRecoveryPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={(event) => revRecoveryKey.set(event.value)}
                  />
                  <View class="flex-row flex-wrap gap-2">
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="e2ee-revocation-resume"
                      disabled={revBusy() || revRecoveryKey().trim() === ""}
                      onPress={() => void resumeEncryptionRevocation()}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {t("e2ee.revocation.resume")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="md"
                      testID="e2ee-revocation-discard"
                      disabled={revBusy()}
                      onPress={() => void discardRevocation()}
                    >
                      <Text class="text-sm font-medium text-destructive">
                        {t("e2ee.revocation.discard")}
                      </Text>
                    </UiButton>
                  </View>
                </View>
              </If>
              <If when={!revStarted() && session.e2eeRevocationStatus() === null}>
                <View class="gap-2">
                  <If when={authzUrls() !== null}>
                    <AuthzSteps urls={authzUrls} after={false} />
                    <CheckboxField
                      inline
                      testID="e2ee-revocation-authz-confirm"
                      label={t("e2ee.authz.acknowledge")}
                      checked={revAuthzChecked()}
                      onChange={(checked) => revAuthzChecked.set(checked)}
                      class="self-start"
                    />
                  </If>
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.revocation.scopeTitle")}
                  </Text>
                  <SegmentedTabs
                    value={revScope()}
                    onChange={(value) => revScope.set(value)}
                    accessibilityLabel={t("e2ee.revocation.scopeTitle")}
                    options={[
                      {
                        value: "full" as const,
                        testID: "e2ee-revocation-scope-full",
                        label: t("e2ee.revocation.scopeFull"),
                      },
                      {
                        value: "device_only" as const,
                        testID: "e2ee-revocation-scope-device",
                        label: t("e2ee.revocation.scopeDeviceOnly"),
                      },
                    ]}
                  />
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.revocation.devicesTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.devicesHint")}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={(e2eeDevices() ?? []).filter((device) => !device.current)}
                      key={(device) => device.device_id}
                    >
                      {(device) => (
                        <CheckboxField
                          inline
                          testID={`e2ee-revocation-device-${device().device_id}`}
                          label={
                            device().display_name ||
                            device().device_id.slice(0, 8)
                          }
                          checked={revSelected().includes(device().device_id)}
                          onChange={() => toggleRevDevice(device().device_id)}
                        />
                      )}
                    </Each>
                  </View>
                  <TextField
                    testID="e2ee-revocation-recovery-key"
                    value={revRecoveryKey()}
                    placeholder={t("e2ee.revocation.recoveryPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={(event) => revRecoveryKey.set(event.value)}
                  />
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-revocation-start"
                    disabled={
                      revBusy() ||
                      revRecoveryKey().trim() === "" ||
                      (authzUrls() !== null && !revAuthzChecked())
                    }
                    onPress={() => void startRevocation()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.revocation.start")}
                    </Text>
                  </UiButton>
                </View>
              </If>
            </View>
          </If>
          <If when={e2eeError() !== null}>
            <Text class="text-xs text-destructive">{e2eeError() ?? ""}</Text>
          </If>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.language")}
          </Text>
          <SegmentedTabs
            value={selectedLocale() ?? ""}
            onChange={(value) => chooseLocale(value === "" ? null : value)}
            accessibilityLabel={t("settings.language")}
            options={[
              { value: "", label: t("settings.followSystem") },
              ...availableLocales().map((tag) => ({
                value: tag,
                label: languageName(tag),
              })),
            ]}
          />
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("notifications.title")}
          </Text>
          <View
            testID="device-notifications-settings"
            class="gap-1.5 rounded-xl bg-secondary/50 p-3"
          >
            <View class="flex-row items-start justify-between gap-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {t("notifications.device.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {deviceNotificationsDescription()}
                </Text>
              </View>
              <UiSwitch
                testID="device-notifications-toggle"
                checked={deviceNotificationsOn()}
                disabled={
                  session.notificationPermission() === "unavailable" ||
                  session.notificationPermission() === "denied" ||
                  deviceNotificationBusy()
                }
                onChange={(checked) => {
                  void toggleDeviceNotifications(checked);
                }}
                accessibilityLabel={t("notifications.device.title")}
              />
            </View>
            <If when={deviceNotificationError() !== null}>
              <Text
                testID="device-notifications-error"
                class="text-xs text-destructive"
              >
                {deviceNotificationError() ?? ""}
              </Text>
            </If>
          </View>
          <If when={isWeb}>
            <WebPushSettings session={session} active={() => props.open()} />
          </If>
          <If when={session.nativePushState().supported}>
            <NativePushSettings session={session} active={() => props.open()} />
          </If>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            onPress={() => view.set("keywords")}
            testID="settings-keywords"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("notifications.keywordsTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("notifications.keywordsShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("call.settingsTitle")}
          </Text>
          <View
            testID="call-sounds-settings"
            class="gap-1.5 rounded-xl bg-secondary/50 p-3"
          >
            <View class="flex-row items-start justify-between gap-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {t("call.soundsLabel")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("call.soundsDescription")}
                </Text>
              </View>
              <UiSwitch
                testID="call-sounds-toggle"
                checked={session.callSoundsEnabled()}
                onChange={(checked) => {
                  void session.setCallSoundsEnabled(checked);
                }}
                accessibilityLabel={t("call.soundsLabel")}
              />
            </View>
          </View>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("customEmoji.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            onPress={() => view.set("emojis")}
            testID="settings-emojis"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("customEmoji.manageTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("customEmoji.manageShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.labs")}
          </Text>
          <SwitchRow
            testID="labs-translation"
            label={t("settings.translation")}
            description={t("settings.translationHint")}
            checked={session.translationEnabled()}
            onChange={(checked) => session.setTranslationEnabled(checked)}
          />
        </View>
        <View testID="settings-sip-section" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("sip.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            testID="settings-sip"
            onPress={() => view.set("sip")}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("sip.open")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("sip.settingsShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View testID="settings-apps-section" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            testID="settings-apps"
            onPress={() => view.set("apps")}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("admin.apps.open")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.openShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <If when={session.me()?.is_admin === true}>
          <View testID="settings-admin-section" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.title")}
            </Text>
            <UiButton
              variant="secondary"
              size="md"
              class="justify-between gap-3"
              onPress={() => view.set("admin")}
              testID="settings-admin"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("admin.open")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.openShort")}
                </Text>
              </View>
              <Text class="text-sm text-muted-foreground">›</Text>
            </UiButton>
          </View>
        </If>
        <UiButton
          variant="danger"
          size="lg"
          onPress={() => void signOut()}
        >
          <Text class="font-semibold text-primary-foreground">{t("settings.signOut")}</Text>
        </UiButton>
        </Scroll>
      </If>
      <If when={view() === "keywords"}>
        <NotificationKeywordsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "emojis"}>
        <EmojiSettingsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "admin"}>
        <AdminSettingsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "apps"}>
        <AppsSettingsScreen
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "sip"}>
        <SipSettingsScreen
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
    </Sheet>
  );
}

function SignedInApp(props: { session: Session; settingsOpen: Signal<boolean> }) {
  const session = props.session;
  const pane = signal<Pane>("channels");
  const homeOpenRequest = signal<{
    kind: "post" | "profile";
    id: string;
    nonce: number;
  } | null>(null);
  let homeOpenSeq = 0;
  const openHomePost = (postId: string) => {
    homeOpenRequest.set({ kind: "post", id: postId, nonce: ++homeOpenSeq });
    pane.set("home");
  };
  const openHomeProfile = (actorId: string) => {
    homeOpenRequest.set({ kind: "profile", id: actorId, nonce: ++homeOpenSeq });
    pane.set("home");
  };
  effect(() => {
    const off = BackHandler.on("press", () => {
      if (pane() === "home") return false;
      if (pane() !== "channels") {
        pane.set("channels");
        return true;
      }
      if (session.threadRootId() !== null) {
        session.closeThread();
        return true;
      }
      if (session.activeChannelId() !== null) {
        session.selectChannel(null);
        return true;
      }
      return false;
    });
    return off;
  });
  effect(() => {
    if (lifecycle() === "background") return;
    void Promise.resolve().then(() => {
      session.refreshApubNotifications();
      session.refreshNotificationPermission();
      session.refreshDndUntil();
    });
  });
  effect(() => {
    session.setDeviceNotificationFocus(
      pane() === "channels" && lifecycle() === "active"
        ? session.activeChannelId()
        : null,
    );
  });
  effect(() => {
    session.notificationPermission();
    session.syncNotificationBadge(unreadNotificationsTotal(session));
  });
  let handledLinkNonce = -1;
  let scheduledLinkNonce = -1;
  let linkClearTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const request = session.channelLinkRequest();
    if (!request) return;
    if (pane() !== "channels") pane.set("channels");
    const info = session.channelLinkInfo({
      channelId: request.channelId,
      messageId: request.messageId,
      threadId: null,
    });
    if (
      !request.threadId &&
      request.messageId &&
      info.status === "message" &&
      handledLinkNonce !== request.nonce
    ) {
      handledLinkNonce = request.nonce;
      if (info.message.parentId && session.threadRootId() !== info.message.parentId) {
        session.openThread(info.message.parentId);
      }
    }
    if (info.status === "loading") return;
    if (scheduledLinkNonce === request.nonce) return;
    scheduledLinkNonce = request.nonce;
    if (linkClearTimer !== null) clearTimeout(linkClearTimer);
    const nonce = request.nonce;
    linkClearTimer = setTimeout(() => {
      linkClearTimer = null;
      session.consumeChannelLink(nonce);
    }, 3000);
  });
  const wide = () => windowSize().width >= 720;
  const showSidebar = () => wide() || session.activeChannelId() === null;
  const showConversation = () =>
    (wide() || session.activeChannelId() !== null) &&
    (wide() || session.threadRootId() === null);
  const showThread = () =>
    session.threadRootId() !== null && (wide() || session.activeChannelId() !== null);
  const backVisible = () =>
    pane() !== "channels" || (!wide() && session.activeChannelId() !== null);
  return (
    <View class="flex-1 bg-background">
      <TopBar
        session={session}
        settingsOpen={props.settingsOpen}
        pane={pane}
        backVisible={backVisible}
      />
      <NoticeBanner session={session} />
      <CallBar session={session} />
      <If when={pane() === "notifications"}>
        <NotificationsPane
          session={session}
          close={() => pane.set("channels")}
          onOpenPost={openHomePost}
          onOpenActor={openHomeProfile}
        />
      </If>
      <If when={pane() === "search"}>
        <SearchPane session={session} close={() => pane.set("channels")} />
      </If>
      <If when={pane() === "home"}>
        <HomePane
          session={session}
          openRequest={homeOpenRequest}
          onOpenSettings={() => props.settingsOpen.set(true)}
          onBack={() => pane.set("channels")}
        />
      </If>
      <If when={pane() === "channels"}>
        <View class="flex-1 flex-row">
          <If when={showSidebar()}>
            <View style={{ width: wide() ? 288 : "100%" }}>
              <ChannelSidebar session={session} />
            </View>
          </If>
          <If when={showConversation()}>
            <Conversation
              session={session}
              onOpenSettings={() => props.settingsOpen.set(true)}
            />
          </If>
          <If when={showThread()}>
            <View style={{ width: wide() ? 360 : "100%" }}>
              <ThreadPane
                session={session}
                onOpenSettings={() => props.settingsOpen.set(true)}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function RtcMediaHost(props: { session: Session }) {
  const web = signal<WebViewRef | null>(null);
  effect(() => {
    const node = web();
    if (!node) return;
    const detach = props.session.attachRtcWebView((data) => {
      try {
        node.postMessage(data);
      } catch {
        // The web view is gone during teardown.
      }
    });
    return () => detach();
  });
  return (
    <View
      testID="rtc-media-host"
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: 1,
        height: 1,
        opacity: 0.01,
        pointerEvents: "none",
      }}
    >
      <WebView
        ref={(node) => web.set(node)}
        html={RTC_PAGE_HTML}
        baseUrl="https://localhost/"
        scrollable={false}
        javaScriptEnabled
        style={{ width: 1, height: 1 }}
        onMessage={(event) => props.session.handleRtcPageMessage(event.data)}
        onError={() => props.session.rtcPageFailed()}
      />
    </View>
  );
}

function CallMediaHost(props: { session: Session }) {
  const web = signal<WebViewRef | null>(null);
  const active = () => props.session.callState().videoActive;
  const panelWidth = () => (windowSize().width >= 720 ? 320 : 220);
  const panelHeight = () => (windowSize().width >= 720 ? 200 : 150);
  effect(() => {
    const node = web();
    if (!node) return;
    const detach = props.session.attachCallMediaWebView((data) => {
      try {
        node.postMessage(data);
      } catch {
        // The web view is gone during teardown.
      }
    });
    return () => detach();
  });
  return (
    <View
      testID="call-media-host"
      style={
        active()
          ? {
              position: "absolute",
              right: 12,
              top: 120,
              width: panelWidth(),
              height: panelHeight(),
              zIndex: 40,
              borderRadius: 12,
              overflow: "hidden",
              backgroundColor: "#000000",
            }
          : {
              position: "absolute",
              left: 0,
              top: 0,
              width: 1,
              height: 1,
              opacity: 0.01,
              pointerEvents: "none",
            }
      }
    >
      <WebView
        ref={(node) => web.set(node)}
        html={MESH_CALL_PAGE_HTML}
        baseUrl="https://localhost/"
        scrollable={false}
        javaScriptEnabled
        style={
          active()
            ? { width: panelWidth(), height: panelHeight() }
            : { width: 1, height: 1 }
        }
        onMessage={(event) => props.session.handleCallMediaMessage(event.data)}
        onError={() => props.session.callMediaPageFailed()}
      />
    </View>
  );
}

export function App() {
  const session = createSession();
  const settingsOpen = signal(false);

  effect(() => {
    void Storage.getItem(LOCALE_KEY).then((value) => {
      if (value) setLocale(value);
    });
    session.boot();
    return () => session.dispose();
  });

  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)] pb-[env(keyboard-inset-height)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <If when={session.phase() === "booting"}>
        <BootingScreen />
      </If>
      <If when={session.phase() === "login"}>
        <LoginScreen session={session} />
      </If>
      <If when={session.phase() === "connecting"}>
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-base text-muted-foreground">{t("login.connecting")}</Text>
        </View>
      </If>
      <If when={session.phase() === "failed"}>
        <FailedScreen session={session} />
      </If>
      <If when={session.phase() === "ready"}>
        <SignedInApp session={session} settingsOpen={settingsOpen} />
        <IncomingCallPrompt session={session} />
        <SettingsSheet session={session} open={settingsOpen} />
        <PlainAttachmentViewer session={session} />
        <EncryptedAttachmentViewer session={session} />
        <SasVerificationSheet session={session} />
        <If when={session.rtcMediaAvailable()}>
          <RtcMediaHost session={session} />
          <CallMediaHost session={session} />
        </If>
      </If>
      <ConfirmDialogHost />
    </View>
  );
}
