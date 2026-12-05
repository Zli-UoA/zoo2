import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon, LoaderCircleIcon, LockKeyholeIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import type { KitchenCatalog } from "../../../lib/emoji/kitchen";
import type { AttachmentRow } from "../../../lib/electric/types";
import type { ReactionGroup } from "../../../lib/emoji/reactions";
import { groupReactions } from "../../../lib/emoji/reactions";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { newMessageAnnouncement, type FeedMessage } from "./messageFormat";
import { useMessageJumpRequest, useMessageTargetFlash } from "./messageTarget";
import { useMessageItems, type MessageItem } from "./messageGrouping";
import { MessageRow } from "./MessageRow";
import {
  isPlaintextBeforeEncryption,
  useEncryptedChannel,
} from "../../../lib/e2ee/messageDecryption";
import { parseUtcTimestamp } from "../../../lib/timestamps";
import { useMessageReadState } from "./useMessageReadState";
import {
  buildChannelScrollKey,
  classifyScrollChange,
  computeInitialScrollPlan,
  findVisibleMessageAnchor,
  getAnchorScrollDelta,
  getChannelMeasurementCache,
  getChannelMeasurementCacheGeneration,
  isNearBottom,
  recordLastViewportRect,
  resolveScrollBehavior,
  saveChannelMeasurementCache,
  snapshot,
  type ScrollAnchor,
} from "./messageScroll";
import {
  decideUnreadLoad,
  isUnreadCovered,
  resolveUnreadBoundaryId,
} from "./messageUnreadBoundary";
import { useLoadingTimeout } from "./useLoadingTimeout";
import { useMediaQuery } from "../../layout/useMediaQuery";

const ESTIMATED_ROW_HEIGHT = 64;
const DEFAULT_VIEWPORT_HEIGHT = 600;
const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];
/** 上端からこの距離まで来たら、過去のメッセージを読み足す。 */
const LOAD_OLDER_THRESHOLD = 64;
/** 初回位置合わせが非同期レイアウト計測で収束するまでの待機フレーム上限。 */
const MAX_SETTLE_FRAMES = 5;
/** バックグラウンドタブ等で rAF が止まった場合のフォールバック表示時間。 */
const SETTLE_FALLBACK_TIMEOUT_MS = 300;

/**
 * 直前の一覧との差分から、末尾側に新しく現れた範囲の開始位置を求める。
 * 消えた末尾の手前に残っている行を境にするので、件数上限で古い行が外れた追加や、
 * 末尾の削除と追加が同じ更新で届いた場合も、新着だけを切り出せる。
 */
function findAppendedFrom(previousIds: readonly string[], ids: readonly string[]): number {
  const indexById = new Map(ids.map((id, index) => [id, index]));
  for (let index = previousIds.length - 1; index >= 0; index -= 1) {
    const currentIndex = indexById.get(previousIds[index]!);
    if (currentIndex !== undefined) return currentIndex + 1;
  }
  return ids.length;
}

type DeferredScroll =
  | { kind: "bottom" }
  | {
      kind: "own-bottom";
      ownIds: string[];
      /** 自分の新着が消えたときに戻す、非表示前の読書位置。 */
      fallbackAnchor: ScrollAnchor | null;
    }
  | { kind: "anchor"; anchor: ScrollAnchor };

interface MessageListProps {
  targetMessageId?: string;
  /**
   * ノート表示中に受理された、同じ対象メッセージへの再表示。最初の復帰コミットで
   * 末尾追従より優先し、非表示中の新着を通知できるようにする。拒否・保存中は渡さない。
   */
  revealJumpMessageId?: string;
  channelId?: string;
  messages: FeedMessage[];
  isLoading: boolean;
  /** 初回ネットワーク同期が未完了か。控えを表示中は未読位置への移動と既読更新を保留する。 */
  isInitialSyncLoading?: boolean;
  isSyncing?: boolean;
  isWritePending?: boolean;
  /** 画面に表示されているか。非表示中は既読の書き込みと古いメッセージの自動補填を行わない。 */
  isActive?: boolean;
  isError: boolean;
  currentUserId: string | null;
  /** 操作権限を伴わない閲覧者 ID。読み取り専用表示でメンションと自分のリアクションを判定する。 */
  viewerId?: string | null;
  canModerate?: boolean;
  editingId: string | null;
  editingText: string;
  onEditingTextChange: (value: string) => void;
  onStartEdit: (id: string, content: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (overrideText?: string) => void;
  onRequestDelete: (id: string) => void;
  reactions: Map<string, ReactionGroup[]>;
  kitchenCatalog: KitchenCatalog | null;
  canReact: boolean;
  onReaction: (messageId: string, emoji: string) => void;
  onPickReaction: (messageId: string) => void;
  attachments?: Map<string, AttachmentRow[]>;
  onOpenThread?: (messageId: string) => void;
  onForward?: (message: FeedMessage, attachments: AttachmentRow[]) => void;
  /** 送信できる状態か。false なら空状態で「最初のメッセージ」を促さない。 */
  canCompose?: boolean;
  /** オフラインか。スケルトンの代わりに保存済みがない旨を出す。 */
  isOffline?: boolean;
  /** 未読区切りを明示する（読み取り専用画面では既読 API を使わずに渡す）。 */
  unreadBoundaryId?: string | null;
  /** 境界時刻。読み足した後に未読の先頭へ戻る判定に使う。 */
  unreadBoundaryAt?: number | null;
  /** 上端付近で過去のメッセージを読み足す。 */
  onLoadOlder?: () => void;
  /** 端末より古いメッセージが、まだあるか (ページ単位で取る)。 */
  hasOlder?: boolean;
  /** 古いページを取っている最中か。 */
  isLoadingOlder?: boolean;
  /** 取得失敗・停止時の再試行。 */
  onRetry?: () => void;
}

function MessageSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-4" aria-hidden="true">
      {SKELETON_ROWS.map((row) => (
        <div key={row} className="flex gap-3">
          <Skeleton className="size-9 shrink-0 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-4 w-full max-w-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

function MessageState({
  title,
  description,
  destructive = false,
  action,
}: {
  title: string;
  description?: string;
  destructive?: boolean;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <p className={destructive ? "text-sm font-medium text-destructive" : "text-sm font-medium"}>
        {title}
      </p>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      {action}
    </div>
  );
}

interface MessageScrollViewportProps {
  channelId?: string;
  targetMessageId?: string;
  revealJumpMessageId?: string;
  messages: FeedMessage[];
  items: MessageItem[];
  isActive: boolean;
  firstUnreadId: string | null;
  lastRead: number | null;
  readStatePending: boolean;
  markRead: () => void;
  firstEncryptedIndex: number;
  currentUserId: string | null;
  viewerId?: string | null;
  canModerate: boolean;
  editingId: string | null;
  editingText: string;
  onEditingTextChange: (value: string) => void;
  onStartEdit: (id: string, content: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (overrideText?: string) => void;
  onRequestDelete: (id: string) => void;
  reactions: Map<string, ReactionGroup[]>;
  kitchenCatalog: KitchenCatalog | null;
  canReact: boolean;
  onReaction: (messageId: string, emoji: string) => void;
  onPickReaction: (messageId: string) => void;
  attachments?: Map<string, AttachmentRow[]>;
  onOpenThread?: (messageId: string) => void;
  onForward?: (message: FeedMessage, attachments: AttachmentRow[]) => void;
  loadOlder: () => void;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  unreadPagesRef: RefObject<number>;
  onLiveAnnouncementChange: (text: string) => void;
}

/**
 * メッセージ一覧。日付区切りと連投グルーピングを描き、`@tanstack/react-virtual`
 * で可視行のみ DOM 化する。新規受信は atBottom のときだけ追従し、古いページの
 * 追加ではスクロール位置を補正して維持する。最下部にいないときの新着は
 * 「新着メッセージ」ボタンに加えて `aria-live` でも読み上げる。
 */
export function MessageList({
  targetMessageId,
  revealJumpMessageId,
  channelId,
  messages,
  isLoading,
  isInitialSyncLoading = false,
  isSyncing = false,
  isWritePending = false,
  isError,
  currentUserId,
  viewerId,
  canModerate = false,
  editingId,
  editingText,
  onEditingTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  reactions,
  kitchenCatalog,
  canReact,
  onReaction,
  onPickReaction,
  attachments,
  onOpenThread,
  onForward,
  canCompose = true,
  isOffline = false,
  isActive = true,
  unreadBoundaryId,
  unreadBoundaryAt,
  onLoadOlder,
  hasOlder = true,
  isLoadingOlder = false,
  onRetry,
}: MessageListProps) {
  const { t } = useTranslation();
  const encryptedChannel = useEncryptedChannel();
  const {
    firstUnreadId,
    lastRead,
    markRead,
    isLoading: readStateLoading,
    isError: readStateError,
  } = useMessageReadState(
    channelId,
    currentUserId,
    messages,
    isInitialSyncLoading || isLoading || isError,
    isWritePending,
    isActive,
  );
  // 古いページを取っている最中や、古いメッセージがないときは、要求しない (同じ要求を重ねない)。
  const loadOlder = useCallback(() => {
    if (hasOlder && !isLoadingOlder) onLoadOlder?.();
  }, [hasOlder, isLoadingOlder, onLoadOlder]);
  // 読み取り専用画面では既読 API の代わりに渡された境界を使う。
  // 既読位置の取得に失敗しても保存済みのメッセージは残し、区切りだけを出さない。
  const boundaryId = resolveUnreadBoundaryId(
    unreadBoundaryId,
    firstUnreadId,
    readStateLoading,
    readStateError,
  );
  const items = useMessageItems(messages, boundaryId);
  const readBoundary = unreadBoundaryAt ?? lastRead;
  // 控えを先に出している間は、未読位置への移動と既読更新を両方保留する。
  const readStatePending =
    unreadBoundaryId === undefined &&
    Boolean(channelId && currentUserId) &&
    (isInitialSyncLoading ||
      isLoading ||
      isError ||
      readStateLoading ||
      readStateError ||
      lastRead === null);
  // 暗号化チャンネルで、読み込んだうちで最初の暗号化したメッセージ（#367）。ここに「ここから暗号化されています」の
  // 区切りを出す。これより後ろの暗号文のない行は、正しいサーバーが作れないので警告の印を付ける。
  const firstEncryptedIndex = useMemo(
    () =>
      encryptedChannel ? items.findIndex((item) => !isPlaintextBeforeEncryption(item.message)) : -1,
    [encryptedChannel, items],
  );
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  // 既読位置が、最初に読み込んだ範囲より古いとき、読み足しが終わるまで未読の先頭へ移動するのを待つ。
  const unreadPagesRef = useRef(0);

  // 既読位置が、いま読み込んでいる範囲より古いときは、既読位置を含むまで読み足す (未読の区切りを置くため)。
  // 未読が多すぎるときのために、読み足す回数には上限がある。
  useEffect(() => {
    if (!isActive || readBoundary === null || readBoundary <= 0 || messages.length === 0) return;
    const decision = decideUnreadLoad({
      readBoundary,
      oldestCreatedAt: parseUtcTimestamp(messages[0]!.created_at).getTime(),
      hasOlder,
      isLoadingOlder,
      canLoadOlder: Boolean(onLoadOlder),
      loadedPages: unreadPagesRef.current,
    });
    if (decision === "load") {
      unreadPagesRef.current += 1;
      onLoadOlder?.();
    } else if (decision === "too-old") {
      // 上限までに、既読位置まで届かなかった。未読の先頭は、読み込んでいない範囲にある。
      toast.info(t("threads.unreadTooOld"), { id: "unread-too-old" });
    }
  }, [isActive, readBoundary, messages, hasOlder, isLoadingOlder, onLoadOlder, t]);

  const stalled = useLoadingTimeout(
    (isLoading || readStateLoading) && messages.length === 0 && !isOffline,
  );
  const showOffline = isOffline && items.length === 0;
  const showSkeleton =
    (isLoading || readStateLoading) && items.length === 0 && !isOffline && !stalled;
  const showError = !showOffline && (isError || readStateError || stalled) && items.length === 0;
  const showEmpty =
    !showSkeleton && !showOffline && !isError && !readStateError && !stalled && items.length === 0;

  return (
    <div className="relative min-h-0 flex-1">
      {!showSkeleton && !showOffline && !showError && !showEmpty ? (
        <div
          role="status"
          data-testid="loading-older-status"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-6 items-center justify-center text-xs text-muted-foreground"
        >
          {isLoadingOlder ? (
            <>
              <LoaderCircleIcon
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span className="sr-only">{t("messages.loadingOlder")}</span>
            </>
          ) : isSyncing ? (
            <span className="rounded-full border bg-background px-2 py-0.5">
              {t("offline.syncing")}
            </span>
          ) : null}
        </div>
      ) : null}
      {showSkeleton ? (
        <MessageSkeleton />
      ) : showOffline ? (
        <MessageState
          title={t("offline.emptyTitle")}
          description={t("offline.emptyDescription")}
          action={
            onRetry ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("offline.retry")}
              </Button>
            ) : null
          }
        />
      ) : showError ? (
        <MessageState
          destructive
          title={t("messages.loadError")}
          description={t("messages.retryHelp")}
          action={
            onRetry ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("offline.retry")}
              </Button>
            ) : null
          }
        />
      ) : showEmpty ? (
        <MessageState
          title={t("messages.empty")}
          description={canCompose ? t("messages.first") : undefined}
        />
      ) : (
        <MessageScrollViewport
          key={channelId ?? ""}
          channelId={channelId}
          targetMessageId={targetMessageId}
          revealJumpMessageId={revealJumpMessageId}
          messages={messages}
          items={items}
          isActive={isActive}
          firstUnreadId={boundaryId}
          lastRead={readBoundary}
          readStatePending={readStatePending}
          markRead={markRead}
          firstEncryptedIndex={firstEncryptedIndex}
          currentUserId={currentUserId}
          viewerId={viewerId}
          canModerate={canModerate}
          editingId={editingId}
          editingText={editingText}
          onEditingTextChange={onEditingTextChange}
          onStartEdit={onStartEdit}
          onCancelEdit={onCancelEdit}
          onSaveEdit={onSaveEdit}
          onRequestDelete={onRequestDelete}
          reactions={reactions}
          kitchenCatalog={kitchenCatalog}
          canReact={canReact}
          onReaction={onReaction}
          onPickReaction={onPickReaction}
          attachments={attachments}
          onOpenThread={onOpenThread}
          onForward={onForward}
          loadOlder={loadOlder}
          hasOlder={hasOlder}
          isLoadingOlder={isLoadingOlder}
          unreadPagesRef={unreadPagesRef}
          onLiveAnnouncementChange={setLiveAnnouncement}
        />
      )}

      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </p>
    </div>
  );
}

/**
 * 非空のメッセージ一覧を受け取ってマウントされる仮想スクロール本体。
 * 初回描画から末尾・未読境界・対象メッセージ付近のオフセットを推定して配置し、
 * 上端から末尾への視認できるスクロール遷移を起こさない。
 */
function MessageScrollViewport({
  channelId,
  targetMessageId,
  revealJumpMessageId,
  messages,
  items,
  isActive,
  firstUnreadId,
  lastRead,
  readStatePending,
  markRead,
  firstEncryptedIndex,
  currentUserId,
  viewerId,
  canModerate,
  editingId,
  editingText,
  onEditingTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  reactions,
  kitchenCatalog,
  canReact,
  onReaction,
  onPickReaction,
  attachments,
  onOpenThread,
  onForward,
  loadOlder,
  hasOlder,
  isLoadingOlder,
  unreadPagesRef,
  onLiveAnnouncementChange,
}: MessageScrollViewportProps) {
  const { t } = useTranslation();
  const reactionUserId = currentUserId ?? viewerId ?? null;
  const [cacheKey] = useState(() =>
    channelId ? buildChannelScrollKey(channelId, currentUserId) : null,
  );
  const [initialPlan] = useState(() => {
    const cached = cacheKey ? getChannelMeasurementCache(cacheKey) : undefined;
    const targetIndex = targetMessageId
      ? items.findIndex((item) => item.message.id === targetMessageId)
      : -1;
    const unreadIndex =
      targetIndex < 0 && firstUnreadId
        ? items.findIndex((item) => item.message.id === firstUnreadId)
        : -1;
    return computeInitialScrollPlan({
      itemIds: items.map((item) => item.message.id),
      cached,
      defaultRowHeight: ESTIMATED_ROW_HEIGHT,
      defaultViewportHeight: DEFAULT_VIEWPORT_HEIGHT,
      targetIndex,
      unreadIndex,
    });
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hasInitialTargetInItems = Boolean(
    targetMessageId && items.some((item) => item.message.id === targetMessageId),
  );
  const hasInitialUnreadInItems = Boolean(
    !hasInitialTargetInItems &&
    firstUnreadId &&
    items.some((item) => item.message.id === firstUnreadId),
  );
  const atBottomRef = useRef(!hasInitialTargetInItems && !hasInitialUnreadInItems);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const settlingRef = useRef(true);
  const settledOnceRef = useRef(false);
  const latestMetricsRef = useRef({ width: 0, height: 0 });
  // 高さ0で隠れていた領域が再び見えるたびに増やす。isActive が変わらない復帰でも、
  // 可視寸法を前提にする効果（対象行の移動など）をやり直すため。
  const activeZeroHeightRef = useRef(false);
  const [viewportEpoch, setViewportEpoch] = useState(0);
  const activeEstimateRef = useRef<{
    sizes: ReadonlyMap<string, number> | undefined;
    rowHeight: number;
  }>({
    sizes: initialPlan.cachedSizes,
    rowHeight: initialPlan.estimatedRowHeight,
  });
  const measuredWidthRef = useRef<number | null>(initialPlan.cachedWidth ?? null);
  const widthInvalidatedRef = useRef(false);
  const measuredKeysForWidthRef = useRef<Set<string>>(
    new Set(initialPlan.cachedSizes ? initialPlan.cachedSizes.keys() : []),
  );
  const cacheGenerationRef = useRef(getChannelMeasurementCacheGeneration());

  const invalidateWidthGeneration = useCallback((nextWidth: number, resetEstimates: boolean) => {
    if (resetEstimates) {
      activeEstimateRef.current = { sizes: undefined, rowHeight: ESTIMATED_ROW_HEIGHT };
    }
    widthInvalidatedRef.current = true;
    measuredWidthRef.current = nextWidth;
    measuredKeysForWidthRef.current.clear();
  }, []);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const id = items[index]?.message.id;
      return (
        (id ? activeEstimateRef.current.sizes?.get(id) : undefined) ??
        activeEstimateRef.current.rowHeight
      );
    },
    measureElement: (el, entry, instance) => {
      const index = instance.indexFromElement(el);
      const key = instance.options.getItemKey(index);
      const containerWidth = scrollRef.current?.clientWidth ?? 0;
      // ノート表示などで隠れている間は行の実寸が0になる。その値を覚えると、
      // 表示に戻った直後の未読位置計算まで0基準になるため、推定値のまま次の実測を待つ。
      if (!isActive && (scrollRef.current?.clientHeight ?? 0) === 0) {
        const cachedSize = instance.itemSizeCache.get(key);
        if (cachedSize !== undefined && cachedSize > 0) {
          return cachedSize;
        }
        return activeEstimateRef.current.rowHeight;
      }
      if (containerWidth > 0) {
        if (measuredWidthRef.current === null) {
          measuredWidthRef.current = containerWidth;
        } else if (Math.abs(containerWidth - measuredWidthRef.current) > 2) {
          invalidateWidthGeneration(containerWidth, false);
        }
      }
      const box = entry?.borderBoxSize?.[0];
      if (box) {
        if (typeof key === "string") {
          measuredKeysForWidthRef.current.add(key);
        }
        return Math.round(box.blockSize);
      }
      if (!entry) {
        const cachedSize = instance.itemSizeCache.get(key);
        if (
          cachedSize !== undefined &&
          (typeof key !== "string" || measuredKeysForWidthRef.current.has(key))
        ) {
          return cachedSize;
        }
      }
      const measured = (el as HTMLElement).offsetHeight;
      if (typeof key === "string" && measured > 0) {
        measuredKeysForWidthRef.current.add(key);
      }
      return measured;
    },
    overscan: 8,
    initialOffset: initialPlan.initialOffset,
    initialRect: initialPlan.initialRect,
    initialMeasurementsCache: widthInvalidatedRef.current
      ? undefined
      : initialPlan.initialMeasurementsCache,
    // Commit measured row sizes outside ResizeObserver delivery: anchoring can scroll
    // and synchronously render a different virtual range during that delivery.
    useAnimationFrameWithResizeObserver: true,
    getItemKey: (index) => items[index]?.message.id ?? index,
    // URLカードや画像の遅延読込で行が伸びても、最下部付近なら末尾を維持する。
    // 編集中は入力欄の高さが変わるため、編集中の位置を保つ。
    anchorTo: atBottomRef.current && editingId === null ? "end" : "start",
    scrollEndThreshold: 48,
  });

  useLayoutEffect(() => {
    if (editingId !== null) atBottomRef.current = false;
  }, [editingId]);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const previousIdsRef = useRef<string[]>([]);
  // 表示中（と初回の一覧）に現れた ID。楽観削除のロールバックなどで直前の一覧に
  // 一時的に無かった行を、新着として通知しないために使う。非表示中に初めて届いた
  // 行は、いったん消えて戻っても新着のままにする。
  const seenIdsRef = useRef(new Set<string>());
  // 直前の窓の最新時刻。共通 ID のない置換が、過去履歴ではなく新しい窓かを判定する。
  const previousNewestAtRef = useRef<number | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  // メッセージ一覧を隠している間は、表示後に適用するスクロール先だけを記録する。
  const deferredScrollRef = useRef<DeferredScroll | null>(null);
  // 履歴追加後のアンカー復元が収束する前に隠れた場合、復帰時に再開する位置。
  const activeRestoreAnchorRef = useRef<ScrollAnchor | null>(null);
  const stopAnchorRestoreRef = useRef<(() => void) | null>(null);
  // 非表示中に届いた他者の新着 ID。スクロール予約とは独立して保持し、復帰時に
  // 現在の一覧に残る行から通知を組み立てる（削除・編集を反映するため本文は持たない）。
  const hiddenArrivalIdsRef = useRef(new Set<string>());
  // 非表示中に保持した ID を、別チャンネルの復帰通知へ持ち越さないためのスコープ。
  const hiddenArrivalScopeRef = useRef(channelId);
  // 自分の投稿に伴う末尾追従のフレームが確定する前に取り消されたとき、
  // 同じ追加範囲で抑止していた他者の新着 ID を通知・復帰通知へ戻す。
  const pendingFollowOtherIdsRef = useRef(new Set<string>());
  const pendingFollowOwnIdsRef = useRef<string[]>([]);
  // 末尾追従が確定する前に自分の投稿が消えた場合に戻す、予約前の読書位置。
  // 候補 ID と同じ追従トランザクションとして保持し、取り消し時に一緒に消す。
  const pendingFollowAnchorRef = useRef<ScrollAnchor | null>(null);
  // 追従フレームが後から開始するアンカー復元。次の更新では止めて、同じ行から再開する。
  const deferredAnchorRestoreStopRef = useRef<(() => void) | null>(null);
  const restoringAnchorRef = useRef(false);
  const captureScrollAnchor = useCallback(() => {
    const element = scrollRef.current;
    if (!element || restoringAnchorRef.current || settlingRef.current) return;
    const anchor = findVisibleMessageAnchor(element);
    if (anchor) scrollAnchorRef.current = anchor;
  }, []);

  const alignIndexSync = useCallback(
    (index: number, align: "start" | "center") => {
      const element = scrollRef.current;
      if (!element || index < 0) return null;
      const offset =
        typeof virtualizer.getOffsetForIndex === "function"
          ? virtualizer.getOffsetForIndex(index, align)
          : undefined;
      if (!offset) {
        virtualizer.scrollToIndex(index, { align });
        return null;
      }
      const clamped = Math.max(
        0,
        Math.min(offset[0], Math.max(0, element.scrollHeight - element.clientHeight)),
      );
      if (Math.abs(element.scrollTop - clamped) > 1.5) {
        element.scrollTop = clamped;
      }
      return clamped;
    },
    [virtualizer],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      atBottomRef.current = true;
      setHasNewBelow(false);
      if (items.length === 0) {
        return;
      }
      const resolved = resolveScrollBehavior(behavior, prefersReducedMotion);
      const element = scrollRef.current;
      if (resolved === "auto" && element) {
        const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
        if (Math.abs(element.scrollTop - maxTop) > 0.5) {
          element.scrollTop = maxTop;
        }
        return;
      }
      // 行の実測高さに追従して最下部へ合わせる（smooth スクロール時）。
      virtualizer.scrollToIndex(items.length - 1, {
        align: "end",
        behavior: resolved,
      });
    },
    [items.length, virtualizer, prefersReducedMotion],
  );

  const totalSize = virtualizer.getTotalSize();

  const pendingUnreadJumpRef = useRef(false);
  const unreadJumpFrameRef = useRef<number | null>(null);
  const bottomFollowFrameRef = useRef<number | null>(null);
  const scrolledTarget = useRef<string | undefined>(undefined);
  const initialUnreadResolvedRef = useRef(!readStatePending);
  const userInteractedRef = useRef(false);
  const realignWhileSettlingRef = useRef<(() => void) | null>(null);

  const cancelUnreadJump = useCallback(() => {
    if (unreadJumpFrameRef.current !== null) {
      cancelAnimationFrame(unreadJumpFrameRef.current);
      unreadJumpFrameRef.current = null;
    }
  }, []);

  useEffect(() => cancelUnreadJump, [cancelUnreadJump]);

  const cancelBottomFollow = useCallback(() => {
    pendingFollowOwnIdsRef.current = [];
    pendingFollowAnchorRef.current = null;
    if (bottomFollowFrameRef.current !== null) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
      bottomFollowFrameRef.current = null;
    }
  }, []);

  useEffect(() => cancelBottomFollow, [cancelBottomFollow]);

  /**
   * 記録した行とビューポート上端からの距離へ戻す。返り値は後続の更新で
   * 復元だけを止める関数（読書位置の引き継ぎ元は残す）。
   */
  const startAnchorRestore = useCallback(
    (anchor: ScrollAnchor, anchorItems: readonly MessageItem[]): (() => void) | null => {
      const element = scrollRef.current;
      if (!element) return null;
      const index = anchorItems.findIndex((item) => item.message.id === anchor.id);
      // アンカーが押し出された (index < 0) 場合は、消えた行の実測高さが取れないので
      // scrollTop を推測で動かさない。描画後の captureScrollAnchor() が次の位置を記録する。
      if (index < 0) return null;
      restoringAnchorRef.current = true;
      activeRestoreAnchorRef.current = anchor;
      let frame = 0;
      let stopped = false;
      let stableFrames = 0;
      const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      const stop = (clearActive = true) => {
        if (stopped) return;
        stopped = true;
        if (clearActive) activeRestoreAnchorRef.current = null;
        restoringAnchorRef.current = false;
        stopAnchorRestoreRef.current = null;
        cancelAnimationFrame(frame);
        for (const event of events) element.removeEventListener(event, interrupt);
      };
      const interrupt = () => stop();
      stopAnchorRestoreRef.current = () => stop();
      for (const event of events) element.addEventListener(event, interrupt, { passive: true });
      const restore = () => {
        if (stopped) return;
        if (!element.isConnected) {
          stop();
          return;
        }
        // 予約後・実行前に非表示や高さ0へ変わることがある。そのまま位置を書き込むと
        // スクロールが動かず stop() がアンカーを消費するため、ここではアンカーを残して
        // フレームだけを止め、可視寸法が戻ったときの viewportEpoch で再開する。
        if (!latestMountDepsRef.current.isActive || element.clientHeight === 0) {
          stop(false);
          return;
        }
        if (pendingUnreadJumpRef.current || unreadJumpFrameRef.current !== null) {
          stop();
          return;
        }
        const row = Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]")).find(
          (entry) => entry.dataset.messageId === anchor.id,
        );
        if (row) {
          const delta = getAnchorScrollDelta(
            row.getBoundingClientRect().top,
            element.getBoundingClientRect().top,
            anchor.offset,
          );
          if (Math.abs(delta) > 1) {
            stableFrames = 0;
            const previousTop = element.scrollTop;
            virtualizer.scrollToOffset(previousTop + delta);
            // A short list or viewport resize can make the requested offset unreachable.
            if (Math.abs(element.scrollTop - previousTop) < 0.5) {
              stop();
              captureScrollAnchor();
              return;
            }
          } else stableFrames++;
        } else {
          // Mount the anchor's new virtual range first, then correct its measured position.
          stableFrames = 0;
          const offset =
            typeof virtualizer.getOffsetForIndex === "function"
              ? virtualizer.getOffsetForIndex(index, "start")
              : undefined;
          if (offset)
            virtualizer.scrollToOffset(
              offset[0] + parseFloat(getComputedStyle(element).paddingTop) - anchor.offset,
            );
        }
        // ResizeObserver and React can commit new measurements on a later frame.
        if (stableFrames < 2) frame = requestAnimationFrame(restore);
        else {
          stop();
          captureScrollAnchor();
        }
      };
      restore();
      return () => stop(false);
    },
    [captureScrollAnchor, virtualizer],
  );

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    // 高さ0の非表示ビューポートを末尾とみなして既読を進めない。表示に戻ったときの
    // update effect / ResizeObserver が、可視寸法で改めて判定する。
    if (!isActive || !element || element.clientHeight === 0 || settlingRef.current) {
      return;
    }
    captureScrollAnchor();
    const near = isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight);
    atBottomRef.current = near && editingId === null;
    if (near) {
      setHasNewBelow(false);
      if (
        !readStatePending &&
        !pendingUnreadJumpRef.current &&
        unreadJumpFrameRef.current === null
      ) {
        markRead();
      }
    }
    if (element.scrollTop <= LOAD_OLDER_THRESHOLD && messages.length > 0) {
      loadOlder();
    }
  }, [
    isActive,
    captureScrollAnchor,
    editingId,
    markRead,
    readStatePending,
    messages.length,
    loadOlder,
  ]);

  const oldestCreatedAt = messages[0] ? parseUtcTimestamp(messages[0].created_at).getTime() : NaN;
  const unreadCovered = isUnreadCovered({
    lastRead,
    oldestCreatedAt,
    hasOlder,
    loadedPages: unreadPagesRef.current,
  });

  const latestMountDepsRef = useRef({
    items,
    isActive,
    editingId,
    currentUserId,
    targetMessageId,
    firstUnreadId,
    unreadCovered,
    readStatePending,
    markRead,
    scrollToBottom,
    alignIndexSync,
    captureScrollAnchor,
    onLiveAnnouncementChange,
    t,
    initialPlan,
  });
  useLayoutEffect(() => {
    latestMountDepsRef.current = {
      items,
      isActive,
      editingId,
      currentUserId,
      targetMessageId,
      firstUnreadId,
      unreadCovered,
      readStatePending,
      markRead,
      scrollToBottom,
      alignIndexSync,
      captureScrollAnchor,
      onLiveAnnouncementChange,
      t,
      initialPlan,
    };
  });

  // isActive が true のまま高さ0で描画された場合も、あとで高さが戻ったときに
  // 可視寸法を前提とする効果をやり直せるよう記録しておく。
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    activeZeroHeightRef.current = isActive && element.clientHeight === 0;
  }, [isActive]);

  const scheduleUnreadJump = useCallback(
    (index: number) => {
      cancelUnreadJump();
      stopAnchorRestoreRef.current?.();
      activeRestoreAnchorRef.current = null;
      pendingUnreadJumpRef.current = false;
      atBottomRef.current = false;
      alignIndexSync(index, "start");
      unreadJumpFrameRef.current = requestAnimationFrame(() => {
        unreadJumpFrameRef.current = null;
        const deps = latestMountDepsRef.current;
        const activeTargetIndex = deps.targetMessageId
          ? deps.items.findIndex((item) => item.message.id === deps.targetMessageId)
          : -1;
        if (
          activeTargetIndex >= 0 ||
          (deps.targetMessageId && scrolledTarget.current === deps.targetMessageId)
        ) {
          pendingUnreadJumpRef.current = false;
          return;
        }
        const el = scrollRef.current;
        if (!deps.isActive || !el || el.clientHeight === 0) {
          // 非表示中に完了させず、表示に戻ったときの効果でやり直す。
          pendingUnreadJumpRef.current = true;
          atBottomRef.current = false;
          return;
        }
        if (!deps.firstUnreadId) return;
        const idx = deps.items.findIndex((item) => item.message.id === deps.firstUnreadId);
        if (idx < 0) return;
        atBottomRef.current = false;
        virtualizer.scrollToIndex(idx, { align: "start" });
        alignIndexSync(idx, "start");
        if (
          el.clientHeight > 0 &&
          deps.isActive &&
          !settlingRef.current &&
          !pendingUnreadJumpRef.current
        ) {
          const near = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
          atBottomRef.current = near && deps.editingId === null;
          if (near && !deps.readStatePending) {
            setHasNewBelow(false);
            deps.markRead();
          }
        }
      });
    },
    [alignIndexSync, cancelUnreadJump, virtualizer],
  );

  useEffect(() => {
    if (!readStatePending) return;
    const element = scrollRef.current;
    if (!element) return;
    const markInteracted = () => {
      userInteractedRef.current = true;
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const ev of events) element.addEventListener(ev, markInteracted, { passive: true });
    return () => {
      for (const ev of events) element.removeEventListener(ev, markInteracted);
    };
  }, [readStatePending]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width <= 0 || height <= 0) {
        // 表示中 (isActive) のまま高さだけ失った場合に、回復時の再実行を予約する。
        // 非表示への切替は isActive の効果が扱うので、ここでは予約しない。
        activeZeroHeightRef.current = latestMountDepsRef.current.isActive;
        return;
      }
      const wasActiveZeroHeight = activeZeroHeightRef.current;
      activeZeroHeightRef.current = false;
      latestMetricsRef.current = { width, height };
      recordLastViewportRect(width, height);
      if (measuredWidthRef.current === null) {
        measuredWidthRef.current = width;
      } else if (Math.abs(width - measuredWidthRef.current) > 2) {
        invalidateWidthGeneration(width, false);
      }
      if (wasActiveZeroHeight) setViewportEpoch((epoch) => epoch + 1);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [invalidateWidthGeneration]);

  // 初回マウント時、描画前に目的位置（末尾 / 未読境界 / 対象メッセージ）へ同期配置し、
  // 未計測行の ResizeObserver 確定が終わるまで（キャッシュ命中時は即時完了）表示を整える。
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;

    latestMetricsRef.current = {
      width: element.clientWidth,
      height: element.clientHeight,
    };
    recordLastViewportRect(element.clientWidth, element.clientHeight);
    if (
      latestMountDepsRef.current.initialPlan.cachedWidth !== undefined &&
      element.clientWidth > 0 &&
      Math.abs(element.clientWidth - latestMountDepsRef.current.initialPlan.cachedWidth) > 2
    ) {
      invalidateWidthGeneration(element.clientWidth, true);
      virtualizer.measure();
      if (typeof virtualizer.measureElement === "function") {
        for (const row of element.querySelectorAll<HTMLElement>("[data-index]")) {
          virtualizer.measureElement(row);
        }
      }
    } else if (measuredWidthRef.current === null && element.clientWidth > 0) {
      measuredWidthRef.current = element.clientWidth;
    }

    const finishSettling = () => {
      if (settledOnceRef.current) return;
      settledOnceRef.current = true;
      settlingRef.current = false;
      realignWhileSettlingRef.current = null;
      const deps = latestMountDepsRef.current;
      deps.captureScrollAnchor();
      const el = scrollRef.current;
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        latestMetricsRef.current = { width: el.clientWidth, height: el.clientHeight };
      }
      if (
        el &&
        el.clientHeight > 0 &&
        !pendingUnreadJumpRef.current &&
        unreadJumpFrameRef.current === null
      ) {
        const near = isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
        atBottomRef.current = near && deps.editingId === null;
        if (near && !deps.readStatePending) {
          setHasNewBelow(false);
          deps.markRead();
        }
      }
    };

    const alignTargetNow = () => {
      const deps = latestMountDepsRef.current;
      const el = scrollRef.current;
      // 隠れている間に未読の保留を消費しない。表示に戻ったときの未読 effect がやり直す。
      const canAlign = deps.isActive && !!el && el.clientHeight > 0;
      if (deps.targetMessageId) {
        const idx = deps.items.findIndex((item) => item.message.id === deps.targetMessageId);
        if (idx >= 0) {
          atBottomRef.current = false;
          pendingUnreadJumpRef.current = false;
          cancelUnreadJump();
          return {
            mode: "target" as const,
            targetId: deps.targetMessageId,
            // 非表示中は位置を確定せず、表示に戻ったときの対象行の効果に任せる。
            expectedTop: canAlign ? deps.alignIndexSync(idx, "center") : null,
          };
        }
      }
      if (deps.firstUnreadId) {
        const idx = deps.items.findIndex((item) => item.message.id === deps.firstUnreadId);
        if (idx >= 0) {
          atBottomRef.current = false;
          if (canAlign) {
            pendingUnreadJumpRef.current = !deps.unreadCovered;
          } else {
            // 隠れている間は位置を確定せず、表示に戻ってから未読移動をやり直す。
            pendingUnreadJumpRef.current = true;
          }
          return {
            mode: "unread" as const,
            targetId: deps.firstUnreadId,
            expectedTop: canAlign ? deps.alignIndexSync(idx, "start") : null,
          };
        }
      }
      atBottomRef.current = true;
      if (canAlign) {
        deps.scrollToBottom("auto");
      }
      return { mode: "bottom" as const, targetId: null as string | null, expectedTop: null };
    };

    const isConverged = (state: ReturnType<typeof alignTargetNow>): boolean => {
      if (element.clientHeight === 0) {
        return true;
      }
      const expectedTotal = virtualizer.getTotalSize();
      const listEl = listRef.current;
      if (listEl && Math.abs(listEl.offsetHeight - expectedTotal) > 2) {
        return false;
      }
      if (element.scrollHeight <= element.clientHeight + 1) {
        return true;
      }
      if (state.mode === "bottom") {
        const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
        if (Math.abs(element.scrollTop - maxTop) > 2) {
          return false;
        }
      } else if (
        state.expectedTop !== null &&
        Math.abs(element.scrollTop - state.expectedTop) > 2
      ) {
        return false;
      }
      const virtualByIndex = new Map<number, number>();
      for (const row of virtualizer.getVirtualItems()) {
        virtualByIndex.set(row.index, row.size);
      }
      const rendered = element.querySelectorAll<HTMLElement>("[data-index]");
      if (rendered.length === 0) return false;
      for (const row of rendered) {
        const idx = Number(row.dataset.index);
        const size = virtualByIndex.get(idx);
        const rectHeight = row.getBoundingClientRect().height;
        if (size === undefined || Math.abs(rectHeight - size) > 1.5) {
          return false;
        }
      }
      if (state.targetId) {
        const targetRow = Array.from(
          element.querySelectorAll<HTMLElement>("[data-message-id]"),
        ).find((entry) => entry.dataset.messageId === state.targetId);
        if (!targetRow) return false;
        const sr = element.getBoundingClientRect();
        const tr = targetRow.getBoundingClientRect();
        if (tr.bottom <= sr.top + 1 || tr.top >= sr.bottom - 1) {
          return false;
        }
      }
      return true;
    };

    const initialState = alignTargetNow();
    if (isConverged(initialState)) {
      finishSettling();
      return;
    }

    let frame = 0;
    let frames = 0;
    let stopped = false;
    const cancelEvents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      clearTimeout(fallbackTimer);
      for (const ev of cancelEvents) element.removeEventListener(ev, stop);
      finishSettling();
    };
    realignWhileSettlingRef.current = () => {
      if (!settlingRef.current || stopped) return;
      const state = alignTargetNow();
      if (isConverged(state)) {
        stop();
      }
    };
    for (const ev of cancelEvents) element.addEventListener(ev, stop, { passive: true });
    const fallbackTimer = setTimeout(stop, SETTLE_FALLBACK_TIMEOUT_MS);

    const step = () => {
      if (stopped) return;
      frames += 1;
      const beforeTop = element.scrollTop;
      const state = alignTargetNow();
      const scrolledThisFrame = Math.abs(element.scrollTop - beforeTop) > 2;
      if ((!scrolledThisFrame && isConverged(state)) || frames >= MAX_SETTLE_FRAMES) {
        stop();
        return;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);

    return () => {
      stopped = true;
      realignWhileSettlingRef.current = null;
      cancelAnimationFrame(frame);
      clearTimeout(fallbackTimer);
      for (const ev of cancelEvents) element.removeEventListener(ev, stop);
    };
  }, [virtualizer, invalidateWidthGeneration, cancelUnreadJump]);

  useLayoutEffect(() => {
    if (readStatePending) return;
    // ノート表示などで隠れている間は、未読位置の確定も既読更新もしない。
    // 高さ0のまま初期未読を確定すると、表示に戻ったときに移動し直せなくなる。
    const element = scrollRef.current;
    if (!isActive || !element || element.clientHeight === 0) return;

    if (!initialUnreadResolvedRef.current) {
      initialUnreadResolvedRef.current = true;
      if (userInteractedRef.current) return;
      const hasTarget = Boolean(
        targetMessageId && items.some((item) => item.message.id === targetMessageId),
      );
      if (hasTarget || (targetMessageId && scrolledTarget.current === targetMessageId)) {
        return;
      }
      if (!unreadCovered) {
        atBottomRef.current = false;
        pendingUnreadJumpRef.current = true;
        stopAnchorRestoreRef.current?.();
        activeRestoreAnchorRef.current = null;
        if (firstUnreadId) {
          const idx = items.findIndex((item) => item.message.id === firstUnreadId);
          if (idx >= 0) {
            alignIndexSync(idx, "start");
          }
        }
        return;
      }
      if (!firstUnreadId) return;
      const index = items.findIndex((item) => item.message.id === firstUnreadId);
      if (index >= 0) {
        scheduleUnreadJump(index);
      }
      return;
    }

    // 非表示中に完了できなかった未読ジャンプを、表示に戻ったここで一度だけ再開する。
    if (!pendingUnreadJumpRef.current || !unreadCovered || isLoadingOlder) return;
    const hasTarget = Boolean(
      targetMessageId && items.some((item) => item.message.id === targetMessageId),
    );
    if (hasTarget || (targetMessageId && scrolledTarget.current === targetMessageId)) {
      pendingUnreadJumpRef.current = false;
      return;
    }
    if (!firstUnreadId) return;
    const index = items.findIndex((item) => item.message.id === firstUnreadId);
    if (index < 0) return;
    pendingUnreadJumpRef.current = false;
    scheduleUnreadJump(index);
  }, [
    isActive,
    viewportEpoch,
    isLoadingOlder,
    readStatePending,
    firstUnreadId,
    unreadCovered,
    targetMessageId,
    items,
    alignIndexSync,
    scheduleUnreadJump,
  ]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    if (element.clientWidth > 0 && element.clientHeight > 0) {
      latestMetricsRef.current = { width: element.clientWidth, height: element.clientHeight };
    }
    // スコープが変わったら、前のチャンネルで保持した ID を通知へ持ち越さない。
    // 同じチャンネルの非表示中は、一覧から一時的に消えた ID も復帰まで保持する。
    if (hiddenArrivalScopeRef.current !== channelId) {
      hiddenArrivalIdsRef.current = new Set();
      hiddenArrivalScopeRef.current = channelId;
    }
    const ids = items.map((item) => item.message.id);
    const next = snapshot(ids);
    const nextIds = new Set(ids);
    const previousIds = previousIdsRef.current;
    const previous = snapshot(previousIds);
    const appendedFrom = findAppendedFrom(previousIds, ids);
    // 50 件の窓が丸ごと入れ替わることもある。共通 ID がない場合でも、新しい窓の
    // 最も古い行が前の窓の最新行より後なら、新着で押し出されたものとして扱う。
    // 過去履歴の読み足しや、同じ時間帯の別窓（同期のやり直しなど）は新着にしない。
    const currentOldestAt = items[0]
      ? parseUtcTimestamp(items[0].message.created_at).getTime()
      : Number.NaN;
    const allNewWindow =
      previousIds.length > 0 &&
      ids.length > 0 &&
      appendedFrom === ids.length &&
      Number.isFinite(currentOldestAt) &&
      previousNewestAtRef.current !== null &&
      currentOldestAt > previousNewestAtRef.current;
    const appendStart = allNewWindow ? 0 : appendedFrom;
    const hasAppendedRange = appendStart < items.length;
    // 直前の一覧に無いだけでは新着と決めない。以前に表示した行の復帰
    // （楽観削除のロールバックなど）を除き、同じ時刻の本物の新着は残す。
    const newArrivalIds = new Set<string>();
    for (let index = appendStart; index < items.length; index += 1) {
      const id = items[index]!.message.id;
      if (!seenIdsRef.current.has(id)) newArrivalIds.add(id);
    }
    const classifiedChange = classifyScrollChange(previous, next, nextIds);
    // 末尾だけの入れ替えを追加として扱い、履歴範囲が切り替わった場合の位置合わせは維持する。
    const change = classifiedChange === "none" && hasAppendedRange ? "append" : classifiedChange;

    const hasTargetInItems = Boolean(
      targetMessageId && items.some((item) => item.message.id === targetMessageId),
    );
    // ノート表示中の同じリンクの受理は、復帰コミットの時点でまだ requestMessageJump が
    // 届いていない。このコミットで末尾追従へ O を消費させず、リンク先への移動を待つ。
    const revealJumpPending =
      !!revealJumpMessageId && revealJumpMessageId === targetMessageId && hasTargetInItems;
    const hidden = !isActive || element.clientHeight === 0;
    const targetJumpPending =
      hasTargetInItems &&
      (change === "replace" || scrolledTarget.current !== targetMessageId || revealJumpPending);
    // 未読移動を予約済みなら、履歴と新着が同時に届いてもスクロール位置を上書きしない。
    const unreadJumpPending = pendingUnreadJumpRef.current || unreadJumpFrameRef.current !== null;
    // リンク先に移動する間は、行高補正による末尾追従も止める。
    if (!hidden && targetJumpPending) atBottomRef.current = false;

    // 件数の上限で、新着の分だけ最古の行が外れたとき (先頭が変わる append)。最下部にいなければ、
    // 読んでいる行の位置を保つ。
    const lastItem = items[items.length - 1];
    const appended = change === "append" ? lastItem : undefined;
    // 履歴範囲の置換でも、共有する行より後ろに増えた行があれば末尾追従の候補にする。
    // 位置復元の分類 (replace) はそのまま残し、リンク先と未読の移動を先に評価する。
    const tailAppend = change === "replace" && hasAppendedRange ? lastItem : appended;
    // 自分の送信は、上にスクロールしていても最下部へ追従する。同じ append に
    // 自分の投稿と他者の投稿がまとめて届いても、末尾だけでなく追加範囲全体を見る。
    // リンク先があるときはそちらを優先し、未読ジャンプを保留している間も追従しない。
    const ownAppendedIds =
      tailAppend !== undefined
        ? items
            .slice(appendStart)
            .filter(
              ({ message }) => message.user_id === currentUserId && newArrivalIds.has(message.id),
            )
            .map(({ message }) => message.id)
        : [];
    const followAppend =
      tailAppend !== undefined &&
      !unreadJumpPending &&
      !targetJumpPending &&
      (atBottomRef.current || ownAppendedIds.length > 0);
    // 末尾追従のフレームが確定するまでは、他者の新着通知も同じ予約が所有する。
    // 確定前に個別通知すると、取り消し時に古い候補で新しい通知を上書きしてしまう。
    const followFramePending = bottomFollowFrameRef.current !== null;
    if (followFramePending && !followAppend) {
      for (let index = appendStart; index < items.length; index += 1) {
        const { message } = items[index]!;
        if (message.user_id !== currentUserId && newArrivalIds.has(message.id)) {
          pendingFollowOtherIdsRef.current.add(message.id);
        }
      }
    }
    const slid = appended !== undefined && previous.firstId !== next.firstId && !followAppend;
    let stopRestoring: (() => void) | undefined;
    const preserveReadingOnReplace =
      change === "replace" &&
      !atBottomRef.current &&
      initialUnreadResolvedRef.current &&
      !hasTargetInItems;
    const shouldPreserveAnchor =
      !unreadJumpPending && (change === "prepend" || slid || preserveReadingOnReplace);
    // 非表示へ切り替わる直前まで続いていたアンカー復元は、依存変更の後片付けで
    // 止まっても位置を失わない。表示に戻ったときに同じ行へ復帰する。
    const interruptedAnchor = activeRestoreAnchorRef.current;
    activeRestoreAnchorRef.current = null;
    // ノート表示などで隠れている間は、行の実寸もスクロール位置も取れない。
    // ここでアンカー復元を始めると空の DOM のまま rAF を繰り返し、復帰時の
    // 再試行も失うため、読んでいた行と位置だけを保持して表示後に復元する。
    let deferredScroll = deferredScrollRef.current;
    // 復帰と同じ描画で新しい自分の投稿が届いても、非表示中に保留した自分の投稿 ID を
    // 引き継ぐ。フレーム実行前に新しい投稿だけが消えても、残った投稿へ追従する。
    let deferredOwnIdsForFollow: string[] = [];
    // 追従候補と一緒に、非表示前の読書位置も引き継ぐ。全件消えた場合はここへ戻す。
    let deferredOwnFallbackAnchor: ScrollAnchor | null = null;
    if (hidden && deferredScroll?.kind === "own-bottom") {
      // 自分の新着が消えたら、その追随は取り消して非表示前の読書位置へ戻す。
      const remaining = deferredScroll.ownIds.filter((id) => nextIds.has(id));
      if (remaining.length === 0) {
        deferredScrollRef.current = deferredScroll.fallbackAnchor
          ? { kind: "anchor", anchor: deferredScroll.fallbackAnchor }
          : null;
      } else if (remaining.length !== deferredScroll.ownIds.length) {
        deferredScrollRef.current = { ...deferredScroll, ownIds: remaining };
      }
      deferredScroll = deferredScrollRef.current;
    }
    let resumeBottom =
      !hidden && deferredScroll?.kind === "bottom" && !targetJumpPending && !unreadJumpPending;
    let resumeAnchor: ScrollAnchor | null = null;
    if (!hidden && !targetJumpPending && !unreadJumpPending && !followAppend) {
      if (deferredScroll?.kind === "own-bottom") {
        if (deferredScroll.ownIds.some((id) => nextIds.has(id))) {
          resumeBottom = true;
        } else {
          resumeAnchor = deferredScroll.fallbackAnchor;
        }
      } else if (deferredScroll?.kind === "anchor") {
        resumeAnchor = deferredScroll.anchor;
      }
    }
    // 非表示中の新着 ID は、いったん一覧から消えても復帰まで保持する。楽観削除の
    // ロールバックで戻る行を、末尾の追加範囲に入らないという理由で取りこぼさない。
    // 本文は持たず、復帰時の items と照合して現在の行だけを通知する（削除された
    // ままなら現在の items にないため通知しない）。
    let hiddenArrivals: Set<string> | null = null;
    if (hidden) {
      for (const { message } of items.slice(appendStart)) {
        if (message.user_id !== currentUserId && newArrivalIds.has(message.id)) {
          hiddenArrivalIdsRef.current.add(message.id);
        }
      }
      if (followFramePending) {
        // 確定前のフレームが通知の所有権を持つ。復帰時に最新の候補を選べるよう移す。
        for (const id of hiddenArrivalIdsRef.current) {
          pendingFollowOtherIdsRef.current.add(id);
        }
      }
      if (followAppend) {
        // 保留中の追従フレームがあれば、その候補と読書位置をこの非表示予約へ引き継ぐ。
        const previousFollowAnchor = pendingFollowAnchorRef.current;
        const previousFollowOwnIds = pendingFollowOwnIdsRef.current;
        for (const id of pendingFollowOtherIdsRef.current) {
          if (nextIds.has(id)) hiddenArrivalIdsRef.current.add(id);
        }
        pendingFollowOtherIdsRef.current.clear();
        cancelBottomFollow();
        if (atBottomRef.current || deferredScroll?.kind === "bottom") {
          // 最下部での新着は、復帰時に末尾へ追従する。
          deferredScrollRef.current = { kind: "bottom" };
        } else {
          // 自分の投稿は、その投稿が残っている間だけ末尾へ追従する。
          const previousOwnIds = [
            ...new Set([
              ...(deferredScroll?.kind === "own-bottom" ? deferredScroll.ownIds : []),
              ...previousFollowOwnIds,
              ...ownAppendedIds,
            ]),
          ];
          const fallbackAnchor =
            previousFollowAnchor ??
            (deferredScroll?.kind === "anchor" ? deferredScroll.anchor : null) ??
            (deferredScroll?.kind === "own-bottom" ? deferredScroll.fallbackAnchor : null) ??
            interruptedAnchor ??
            scrollAnchorRef.current;
          deferredScrollRef.current = {
            kind: "own-bottom",
            ownIds: previousOwnIds,
            fallbackAnchor,
          };
        }
      } else if (deferredScroll === null && (shouldPreserveAnchor || interruptedAnchor !== null)) {
        const anchor = interruptedAnchor ?? scrollAnchorRef.current;
        if (anchor) deferredScrollRef.current = { kind: "anchor", anchor };
      }
    } else {
      hiddenArrivals = hiddenArrivalIdsRef.current;
      hiddenArrivalIdsRef.current = new Set();
      if (followFramePending && hiddenArrivals) {
        // 追従の確定前に復帰した他者の新着も、予約が最新の候補を選ぶまで通知しない。
        for (const id of hiddenArrivals) {
          pendingFollowOtherIdsRef.current.add(id);
        }
      }
      if (deferredScroll?.kind === "own-bottom") {
        deferredOwnIdsForFollow = deferredScroll.ownIds;
        deferredOwnFallbackAnchor = deferredScroll.fallbackAnchor;
      }
      deferredScrollRef.current = null;
    }

    if (change === "initial") {
      // 初回表示の位置合わせはマウント直後の useLayoutEffect が担当する。
    } else if (resumeBottom) {
      scrollToBottom();
    } else if (
      !hidden &&
      !targetJumpPending &&
      !unreadJumpPending &&
      !followAppend &&
      (shouldPreserveAnchor || resumeAnchor !== null || interruptedAnchor !== null)
    ) {
      // Estimates for unmounted rows must not decide which message the reader sees.
      const anchor = resumeAnchor ?? interruptedAnchor ?? scrollAnchorRef.current;
      if (anchor) {
        stopRestoring = startAnchorRestore(anchor, items) ?? undefined;
      }
    } else if (change === "replace" && hasTargetInItems && targetMessageId) {
      cancelUnreadJump();
      atBottomRef.current = false;
      scrolledTarget.current = undefined;
      pendingUnreadJumpRef.current = false;
    } else if (unreadJumpPending) {
      // 保留中・予約済みの未読ジャンプが完了するまで末尾追従しない。
    } else if (
      change === "replace" &&
      !initialUnreadResolvedRef.current &&
      firstUnreadId &&
      isActive &&
      element.clientHeight > 0
    ) {
      const index = items.findIndex((item) => item.message.id === firstUnreadId);
      if (index >= 0) {
        atBottomRef.current = false;
        pendingUnreadJumpRef.current = !unreadCovered;
        alignIndexSync(index, "start");
      }
    } else if (!hidden && change === "replace" && atBottomRef.current) {
      scrollToBottom();
    } else if (!hidden && followAppend) {
      // 追従候補と読書位置は同じ予約として引き継ぐ。取り消し時は候補が全滅した
      // 場合にだけ読書位置へ戻し、1 件でも残れば従来どおり末尾へ追従する。
      const previousFollowAnchor = pendingFollowAnchorRef.current;
      const previousOwnIds = [
        ...new Set([...pendingFollowOwnIdsRef.current, ...deferredOwnIdsForFollow]),
      ];
      cancelBottomFollow();
      const ownFollowIds = atBottomRef.current
        ? null
        : [...new Set([...previousOwnIds, ...ownAppendedIds])];
      pendingFollowOwnIdsRef.current = ownFollowIds ?? [];
      pendingFollowAnchorRef.current =
        ownFollowIds === null
          ? null
          : (previousFollowAnchor ??
            deferredOwnFallbackAnchor ??
            interruptedAnchor ??
            scrollAnchorRef.current);
      // 最下部でも、追従が実行されるまでは他者の新着を保持する。
      // リンク・未読移動が追従を取り消した場合は通知へ戻す。
      for (let index = appendStart; index < items.length; index++) {
        const { message } = items[index]!;
        if (message.user_id !== currentUserId && newArrivalIds.has(message.id)) {
          pendingFollowOtherIdsRef.current.add(message.id);
        }
      }
      if (hiddenArrivals) {
        for (const id of hiddenArrivals) {
          pendingFollowOtherIdsRef.current.add(id);
        }
      }
      // 末尾追従を取り消したとき、その同じ追加範囲で抑止していた他者の新着を
      // 捨てず、表示中なら新着ボタン、非表示なら復帰時の通知へ戻す。一覧から
      // 消えた行や自分の投稿だけなら通知しない。
      const movePendingOtherArrivalsToNotice = () => {
        const pendingOthers = pendingFollowOtherIdsRef.current;
        pendingFollowOtherIdsRef.current = new Set();
        if (pendingOthers.size === 0) return;
        const deps = latestMountDepsRef.current;
        const current = scrollRef.current;
        if (!deps.isActive || !current || current.clientHeight === 0) {
          for (const { message } of deps.items) {
            if (message.user_id !== deps.currentUserId && pendingOthers.has(message.id)) {
              hiddenArrivalIdsRef.current.add(message.id);
            }
          }
          return;
        }
        for (let index = deps.items.length - 1; index >= 0; index--) {
          const { message } = deps.items[index]!;
          if (message.user_id !== deps.currentUserId && pendingOthers.has(message.id)) {
            setHasNewBelow(true);
            deps.onLiveAnnouncementChange(newMessageAnnouncement(message, deps.t));
            return;
          }
        }
      };
      bottomFollowFrameRef.current = requestAnimationFrame(() => {
        bottomFollowFrameRef.current = null;
        const deps = latestMountDepsRef.current;
        const current = scrollRef.current;
        const followAnchor = pendingFollowAnchorRef.current;
        const activeFollowAnchor = activeRestoreAnchorRef.current;
        pendingFollowOwnIdsRef.current = [];
        pendingFollowAnchorRef.current = null;
        // 追従フレームが位置決めを引き継ぐ。同じ描画で始まったアンカー復元が
        // 残っていれば、末尾移動や引き継いだフォールバックと競合させない。
        stopAnchorRestoreRef.current?.();
        const targetPending =
          deps.targetMessageId !== scrolledTarget.current &&
          deps.items.some((item) => item.message.id === deps.targetMessageId);
        // リンク先や未読ジャンプが待っている間は、末尾追従の予約よりそちらを優先する。
        // 引き継いだフォールバックアンカーでも、これらの移動を打ち消さない。
        if (targetPending || pendingUnreadJumpRef.current || unreadJumpFrameRef.current !== null) {
          movePendingOtherArrivalsToNotice();
          return;
        }
        // 履歴の途中で自分の投稿を追従予約したあと、フレーム実行前にその投稿が消えた場合は
        // 表示状態にかかわらず末尾移動を取り消す。元から末尾にいた場合はそのまま追従する。
        const remainingOwnIds =
          ownFollowIds === null || atBottomRef.current
            ? null
            : ownFollowIds.filter((id) => deps.items.some((item) => item.message.id === id));
        if (remainingOwnIds !== null && remainingOwnIds.length === 0) {
          // 予約した自分の投稿が全滅したら、先頭へ履歴が増える前の読書位置へ戻す。
          movePendingOtherArrivalsToNotice();
          const cancelAnchor = followAnchor ?? activeFollowAnchor;
          if (cancelAnchor) {
            if (!deps.isActive || !current || current.clientHeight === 0) {
              deferredScrollRef.current = { kind: "anchor", anchor: cancelAnchor };
            } else {
              deferredAnchorRestoreStopRef.current = startAnchorRestore(cancelAnchor, deps.items);
            }
          }
          return;
        }
        if (!deps.isActive || !current || current.clientHeight === 0) {
          // フレーム実行までに隠れた場合は、末尾状態を変えず復帰時の効果へ保留する。
          movePendingOtherArrivalsToNotice();
          if (remainingOwnIds === null) {
            deferredScrollRef.current = { kind: "bottom" };
          } else {
            const prev = deferredScrollRef.current;
            const prevOwnIds = prev?.kind === "own-bottom" ? prev.ownIds : [];
            const fallbackAnchor =
              followAnchor ??
              (prev?.kind === "anchor" ? prev.anchor : null) ??
              (prev?.kind === "own-bottom" ? prev.fallbackAnchor : null) ??
              scrollAnchorRef.current;
            deferredScrollRef.current = {
              kind: "own-bottom",
              ownIds: [...new Set([...prevOwnIds, ...remainingOwnIds])],
              fallbackAnchor,
            };
          }
          return;
        }
        pendingFollowOtherIdsRef.current.clear();
        deps.scrollToBottom();
      });
    }

    // 末尾に移動するなら通知は不要。非表示中の新着は、復帰時に現在の一覧に残る
    // 最新の行から本文を作り、すべて削除されていれば通知しない。
    const willFollowBottom =
      followAppend || resumeBottom || (!hidden && change === "replace" && atBottomRef.current);
    const hasHiddenArrivals = hiddenArrivals !== null && hiddenArrivals.size > 0;
    if (
      !followFramePending &&
      !hidden &&
      !willFollowBottom &&
      (newArrivalIds.size > 0 || hasHiddenArrivals)
    ) {
      for (let index = items.length - 1; index >= 0; index--) {
        const { message } = items[index]!;
        if (
          message.user_id !== currentUserId &&
          (newArrivalIds.has(message.id) || hiddenArrivals?.has(message.id))
        ) {
          setHasNewBelow(true);
          onLiveAnnouncementChange(newMessageAnnouncement(message, t));
          break;
        }
      }
    }

    if (
      pendingUnreadJumpRef.current &&
      change !== "initial" &&
      unreadCovered &&
      !isLoadingOlder &&
      isActive &&
      element.clientHeight > 0
    ) {
      pendingUnreadJumpRef.current = false;
      if (!hasTargetInItems && (!targetMessageId || scrolledTarget.current !== targetMessageId)) {
        const index = firstUnreadId
          ? items.findIndex((item) => item.message.id === firstUnreadId)
          : -1;
        if (index >= 0) {
          scheduleUnreadJump(index);
        }
      }
    }

    if (!hidden || previousIds.length === 0) {
      for (const id of ids) seenIdsRef.current.add(id);
    }
    previousIdsRef.current = ids;
    const newest = messages[messages.length - 1];
    const newestAt = newest ? parseUtcTimestamp(newest.created_at).getTime() : Number.NaN;
    previousNewestAtRef.current = Number.isFinite(newestAt) ? newestAt : null;
    return () => {
      stopRestoring?.();
      // 追従フレームが開始した復元も、次の更新で止めて同じ行から再開する。
      // activeRestoreAnchorRef は残すので、非表示を挟んでも読書位置を失わない。
      deferredAnchorRestoreStopRef.current?.();
      deferredAnchorRestoreStopRef.current = null;
    };
  }, [
    items,
    messages,
    isActive,
    channelId,
    viewportEpoch,
    unreadCovered,
    hasOlder,
    isLoadingOlder,
    currentUserId,
    scrollToBottom,
    alignIndexSync,
    cancelUnreadJump,
    scheduleUnreadJump,
    t,
    firstUnreadId,
    targetMessageId,
    revealJumpMessageId,
    virtualizer,
    startAnchorRestore,
    onLiveAnnouncementChange,
  ]);

  // Decide the initial unread position before following resized rows.
  useLayoutEffect(() => {
    if (!isActive || !scrollRef.current || scrollRef.current.clientHeight <= 0) return;
    if (settlingRef.current) {
      realignWhileSettlingRef.current?.();
      return;
    }
    // ResizeObserver can request a bottom adjustment before the sizer grows,
    // which the browser clamps. Reapply after committing the measured height.
    if (atBottomRef.current && editingId === null) scrollToBottom();
  }, [totalSize, editingId, scrollToBottom, isActive, viewportEpoch]);

  // Also capture after measurements commit, not just when the user scrolls.
  useLayoutEffect(() => {
    captureScrollAnchor();
  });

  // チャンネルを離れるとき（アンマウント時）に計測済みの行高を保存し、次回切替で再利用する。
  useLayoutEffect(() => {
    return () => {
      if (!cacheKey || cacheGenerationRef.current !== getChannelMeasurementCacheGeneration()) {
        return;
      }
      const el = scrollRef.current;
      const width = el && el.clientWidth > 0 ? el.clientWidth : latestMetricsRef.current.width;
      const height = el && el.clientHeight > 0 ? el.clientHeight : latestMetricsRef.current.height;
      if (width <= 0 || height <= 0) return;
      if (measuredWidthRef.current !== null && Math.abs(width - measuredWidthRef.current) > 2) {
        return;
      }
      const snapshotItems =
        typeof virtualizer.takeSnapshot === "function"
          ? virtualizer
              .takeSnapshot()
              .filter(
                (item) =>
                  typeof item.key === "string" && measuredKeysForWidthRef.current.has(item.key),
              )
          : [];
      saveChannelMeasurementCache({
        key: cacheKey,
        containerWidth: width,
        viewportHeight: height,
        snapshotItems,
        previousSizes: widthInvalidatedRef.current ? undefined : initialPlan.cachedSizes,
        fallbackRowHeight: widthInvalidatedRef.current
          ? ESTIMATED_ROW_HEIGHT
          : initialPlan.estimatedRowHeight,
      });
    };
  }, [cacheKey, virtualizer, initialPlan]);

  // 一覧がスクロールできないほど短い場合でも、上端スクロール相当の操作が
  // できないため、古いメッセージがあれば自動で 1 ページずつ読み足す。
  // 非表示中は scrollHeight と clientHeight が 0 になり、表示していない画面の
  // 履歴を読み進めてしまうため、表示に戻るまで補填しない。高さ0のまま表示扱いに
  // なった場合も、ResizeObserver が可視寸法の回復を通知するまで待つ。
  useEffect(() => {
    const element = scrollRef.current;
    if (!isActive || !element || element.clientHeight <= 0 || messages.length === 0) {
      return;
    }
    if (element.scrollHeight <= element.clientHeight + LOAD_OLDER_THRESHOLD) {
      loadOlder();
    }
  }, [messages, loadOlder, isActive, viewportEpoch]);

  useEffect(() => {
    const update = () => {
      const element = scrollRef.current;
      if (
        isActive &&
        element &&
        element.clientHeight > 0 &&
        !settlingRef.current &&
        !readStatePending &&
        !pendingUnreadJumpRef.current &&
        unreadJumpFrameRef.current === null &&
        isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
      ) {
        markRead();
      }
    };
    const frame = requestAnimationFrame(update);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
    // 高さ0の表示から ResizeObserver が可視寸法の回復を通知したとき (viewportEpoch) も、
    // 末尾にいるかを改めて判定する。
  }, [isActive, markRead, readStatePending, viewportEpoch]);

  // 表示中の対象メッセージへのリンクをもう一度押したとき。URL が変わらず、ルーターは何も変えないので、
  // スクロール済みの印を消して、下の効果をもう一度走らせる。
  const jumpRequest = useMessageJumpRequest(targetMessageId, scrolledTarget, isActive);
  // 対象の行へスクロールしたときに、その行の強調（点滅 → 点灯 → フェードアウト）を再生する。
  const { play: playTargetFlash, runFor: targetFlashRun } = useMessageTargetFlash();

  useLayoutEffect(() => {
    if (!targetMessageId) {
      scrolledTarget.current = undefined;
      return;
    }
    // ノート表示などで隠れている間は、移動を完了にしない。高さが戻ったときの
    // この効果で、中央寄せと強調をやり直す。
    const element = scrollRef.current;
    if (!isActive || !element || element.clientHeight === 0) return;
    if (scrolledTarget.current === targetMessageId) return;
    const index = items.findIndex((item) => item.message.id === targetMessageId);
    // 対象行が見つからないうちは、表示復帰時に始まった読書位置の復元を維持する。
    if (index < 0) return;
    // 対象行への移動を始める。復帰と同じコミットで始まったアンカー復元が残っていると、
    // その rAF が中央寄せを打ち消して読書位置 A へ戻すため、ここで止めて保存済み・
    // 遅延した復元先も消す。リンクを選ばずに戻る場合は、この効果を通らないので A を保つ。
    stopAnchorRestoreRef.current?.();
    activeRestoreAnchorRef.current = null;
    deferredAnchorRestoreStopRef.current?.();
    deferredAnchorRestoreStopRef.current = null;
    deferredScrollRef.current = null;
    cancelUnreadJump();
    atBottomRef.current = false;
    pendingUnreadJumpRef.current = false;
    alignIndexSync(index, "center");
    const frame = requestAnimationFrame(() => {
      const current = scrollRef.current;
      if (!isActive || !current || current.clientHeight === 0) return;
      atBottomRef.current = false;
      scrolledTarget.current = targetMessageId;
      virtualizer.scrollToIndex(index, { align: "center" });
      playTargetFlash(targetMessageId);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    targetMessageId,
    isActive,
    viewportEpoch,
    items,
    virtualizer,
    alignIndexSync,
    cancelUnreadJump,
    jumpRequest,
    playTargetFlash,
  ]);

  // 各行の measureElement / ResizeObserver が編集・保存・折り返しによる
  // 高さの変化を追跡する。measure() で全行の実測値を消すと、変化していない
  // 行まで推定高へ戻り、次の ResizeObserver 通知まで配置がずれてしまう。

  useEffect(() => {
    if (!hasNewBelow) {
      onLiveAnnouncementChange("");
    }
  }, [hasNewBelow, onLiveAnnouncementChange]);

  return (
    <>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="message-scroll"
        data-scroll-restoration-id={channelId ? `message-scroll:${channelId}` : "message-scroll"}
        className="h-full overflow-y-auto overscroll-contain px-2 py-3 [overflow-anchor:none]"
      >
        <div
          role="list"
          ref={listRef}
          className="relative h-(--message-list-height) w-full"
          style={{ "--message-list-height": `${totalSize}px` } as CSSProperties}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const item = items[virtualRow.index];
            if (!item) {
              return null;
            }
            return (
              <div
                key={virtualRow.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                data-message-id={item.message.id}
                role="listitem"
                className="absolute left-0 top-0 w-full translate-y-(--message-row-offset)"
                style={{ "--message-row-offset": `${virtualRow.start}px` } as CSSProperties}
              >
                {virtualRow.index > 0 && virtualRow.index === firstEncryptedIndex ? (
                  // 暗号化に切り替える前と後の境目（#367）。上は平文、下は暗号化したメッセージ。
                  <div
                    role="separator"
                    aria-label={t("e2ee.legacy.divider")}
                    className="flex items-center gap-2 py-2 text-xs font-medium text-muted-foreground"
                  >
                    <span className="h-px flex-1 bg-border" />
                    <LockKeyholeIcon className="size-3" aria-hidden="true" />
                    <span>{t("e2ee.legacy.divider")}</span>
                    <span className="h-px w-6 bg-border" />
                  </div>
                ) : null}
                {item.message.id === firstUnreadId ? (
                  <div
                    role="separator"
                    aria-label={t("messages.new")}
                    className="flex items-center gap-2 py-2 text-xs font-semibold text-destructive"
                  >
                    <span className="h-px flex-1 bg-destructive" />
                    <span>{t("messages.new")}</span>
                    <span className="h-px w-6 bg-destructive" />
                  </div>
                ) : null}
                <MessageRow
                  item={item}
                  highlightRun={targetFlashRun(item.message.id)}
                  mentionUserId={viewerId === undefined ? currentUserId : viewerId}
                  reactions={
                    item.message.display_data
                      ? (groupReactions(item.message.display_data.reactions, reactionUserId).get(
                          item.message.id,
                        ) ?? [])
                      : (reactions.get(item.message.id) ?? [])
                  }
                  kitchenCatalog={kitchenCatalog}
                  canReact={canReact && !item.message.thread_archive_at}
                  onReaction={(emoji) => onReaction(item.message.id, emoji)}
                  onPickReaction={() => onPickReaction(item.message.id)}
                  isOwn={!!currentUserId && item.message.user_id === currentUserId}
                  canDelete={
                    canModerate || (!!currentUserId && item.message.user_id === currentUserId)
                  }
                  isEditing={editingId === item.message.id}
                  editingText={editingText}
                  onEditingTextChange={onEditingTextChange}
                  onStartEdit={() => onStartEdit(item.message.id, item.message.content)}
                  onCancelEdit={onCancelEdit}
                  onSaveEdit={onSaveEdit}
                  onRequestDelete={() => onRequestDelete(item.message.id)}
                  replyCount={item.message.display_data?.reply_count ?? 0}
                  onOpenThread={onOpenThread ? () => onOpenThread(item.message.id) : undefined}
                  attachments={
                    item.message.display_data?.attachments ??
                    attachments?.get(item.message.id) ??
                    []
                  }
                  onForward={
                    onForward
                      ? () =>
                          onForward(
                            item.message,
                            item.message.display_data?.attachments ??
                              attachments?.get(item.message.id) ??
                              [],
                          )
                      : undefined
                  }
                  unencryptedAfterEncrypted={
                    firstEncryptedIndex >= 0 && virtualRow.index > firstEncryptedIndex
                  }
                />
              </div>
            );
          })}
        </div>
      </div>

      {hasNewBelow ? (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md">
          <Button shape="circle" size="sm" onClick={() => scrollToBottom("smooth")}>
            <ArrowDownIcon />
            {t("messages.new")}
          </Button>
        </div>
      ) : null}
    </>
  );
}
