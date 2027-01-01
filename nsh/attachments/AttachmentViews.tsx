import { AudioPlayer, computed, effect, lifecycle, linkedSignal, signal, Text, untracked, View, Scroll, Image, Video, WebView } from "nsh";
import { Button, Sheet, Slider } from "nsh/base";
import { sheetPopupClass, sheetScrollMaxHeight, UiButton } from "../ui/controls";
import { isTerminal } from "../src/capabilities";
import { blurhashDataUrl } from "../src/blurhash";
import { t } from "nsh/i18n";
import { type EncryptedAttachmentLoadCode, type Session } from "../src/session";
import { MAX_PDF_PREVIEW_BYTES, MAX_TEXT_PREVIEW_BYTES, bytesToBase64, isImagePreviewType, isTextPreviewType, mediaPreviewKind, receivedAttachmentView } from "../src/attachments";
import { formatBytes, type AttachmentDisplay, type EncryptedAttachmentInfo, type Message } from "../src/types";

export function attachmentPreviewHeight(
  attachment: { width?: number | null; height?: number | null },
  width: number,
  min: number,
  max: number,
): number {
  const sourceWidth = attachment.width && attachment.width > 0 ? attachment.width : 4;
  const sourceHeight = attachment.height && attachment.height > 0 ? attachment.height : 3;
  return Math.round(Math.max(min, Math.min(max, (width * sourceHeight) / sourceWidth)));
}

export function attachmentImageHeight(attachment: { width?: number | null; height?: number | null }): number {
  return attachmentPreviewHeight(attachment, 260, 80, 360);
}

export function attachmentFailureLabel(code: EncryptedAttachmentLoadCode | null): string {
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

export function formatMediaTime(seconds: number): string {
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

export function pdfPreviewHtml(bytes: Uint8Array): string {
  const encoded = bytesToBase64(bytes);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;background:#525659}embed,iframe{display:block;width:100%;height:100%;border:0}</style></head><body><embed type="application/pdf" src="data:application/pdf;base64,${encoded}"></body></html>`;
}

export function plainAttachmentFailureLabel(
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

export function AttachmentVideoPlayer(props: {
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

export let activeAudioPause: (() => void) | null = null;

export function AttachmentAudioPlayer(props: {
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

export function PdfDocumentView(props: {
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

export function PlainAttachmentViewer(props: { session: Session }) {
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

export function EncryptedFileCard(props: {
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

export function EncryptedAttachmentItem(props: {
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

export function EncryptedMessageAttachments(props: {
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

export function EncryptedAttachmentViewer(props: { session: Session }) {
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

export function AttachmentView(props: {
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
