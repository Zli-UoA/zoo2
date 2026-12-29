import { useMessageNotificationReads } from "../../../hooks/useMessageNotificationReads";
import { useTranslation } from "react-i18next";
import { ArrowLeftIcon, UsersIcon, XIcon } from "lucide-react";
import {
  Component,
  createRef,
  type CSSProperties,
  type ReactNode,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { CommandSuggestion } from "./composerSuggestions";
import type { UploadedAttachment } from "../../../lib/api/attachments";
import type { KitchenCatalog } from "../../../lib/emoji/kitchen";
import type { AttachmentRow } from "../../../lib/electric/types";
import { displayReactionGroups, type ReactionGroup } from "../../../lib/emoji/reactions";
import { useOfflineStatus } from "../../../lib/offline/offline-context";
import { Button } from "../../ui/button";
import type { ThreadParticipant } from "../../../hooks/useThreadMembership";
import { PaneHeader } from "../../layout/PaneHeader";
import { BREAKPOINT_SM_QUERY } from "../../layout/paneResize";
import { useMediaQuery } from "../../layout/useMediaQuery";

import type { TypingUser } from "../../../hooks/useTyping";
import { TypingIndicator } from "./TypingIndicator";
import { Composer } from "./Composer";
import { EncryptionCheckAlert } from "./EncryptionCheckAlert";
import {
  ThreadParticipantsDialog,
  type ThreadParticipantsAction,
  type ThreadParticipantsStatus,
} from "./ThreadParticipantsDialog";
import { MessageRow } from "./MessageRow";
import type { FeedMessage } from "./messageFormat";
import { useLocalCalendar } from "../../../hooks/useLocalDay";
import { useMessageItems } from "./messageGrouping";
import { isNearBottom } from "./messageScroll";
import { useMessageJumpRequest, useMessageTargetFlash } from "./messageTarget";

type ThreadListProps = {
  calendar: ReturnType<typeof useLocalCalendar>;
  onPositionRestored: (scroll: HTMLElement) => void;
  rootId: string;
  firstReplyId: string | undefined;
  lastReplyId: string | undefined;
  children: ReactNode;
};

type ThreadAnchor = "top" | "bottom" | { row: Element; offset: number };

// 日付変更や古い返信の追加に先立って、画面上端のメッセージとその位置を記録する。
class ThreadMessageList extends Component<ThreadListProps> {
  private list = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: ThreadListProps): ThreadAnchor | null {
    const prepended =
      previous.firstReplyId !== this.props.firstReplyId &&
      previous.lastReplyId === this.props.lastReplyId;
    if (previous.calendar === this.props.calendar && !prepended) return null;
    const list = this.list.current;
    const scroll = list?.parentElement;
    if (!list || !scroll) return null;
    const maxScroll = scroll.scrollHeight - scroll.clientHeight;
    if (!prepended && maxScroll > 0 && scroll.scrollTop <= 0) return "top";
    if (maxScroll - scroll.scrollTop <= 1) return "bottom";
    const { top, bottom } = scroll.getBoundingClientRect();
    let visibleRoot: ThreadAnchor | null = null;
    for (const row of list.children) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom <= top) continue;
      if (bounds.top >= bottom) break;
      const anchor = { row, offset: bounds.top - top };
      // 古い返信は親の直後に入る。親と返信が両方見えていれば、返信の位置を保つ。
      if (!prepended || row.getAttribute("data-message-id") !== previous.rootId) return anchor;
      visibleRoot = anchor;
    }
    return visibleRoot;
  }

  componentDidUpdate(_previous: ThreadListProps, _state: unknown, anchor: ThreadAnchor | null) {
    const scroll = this.list.current?.parentElement;
    if (!scroll || !anchor) return;
    if (anchor === "top" || anchor === "bottom") {
      scroll.scrollTop = anchor === "top" ? 0 : scroll.scrollHeight;
    } else if (scroll.contains(anchor.row)) {
      const offset = anchor.row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      scroll.scrollTop += offset - anchor.offset;
    }
    this.props.onPositionRestored(scroll);
  }

  render() {
    return (
      <div ref={this.list} role="list">
        {this.props.children}
      </div>
    );
  }
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ThreadPaneProps {
  id?: string;
  /** デスクトップ幅（`sm` 以上）での可変幅（px）。未指定時は既定の `sm:w-80 xl:w-96` を使う。 */
  widthPx?: number;
  commands?: readonly CommandSuggestion[];
  onRequestCommands?: () => void;
  targetMessageId?: string;
  mentionUsers?: import("../../../lib/electric/types").UserRow[];
  mentionMemberIds?: ReadonlySet<string>;
  isMember?: boolean;
  /** オフラインか。返信がないときの案内と composer を切り替える。 */
  isOffline?: boolean;
  canReadNotifications?: boolean;
  /** 返信を送れない理由（暗号化チャンネルで暗号化の送信がまだ使えない、など）。指定すると入力欄を止める。 */
  composeDisabledReason?: string;
  onRetryEncryptionCheck?: () => void;
  /**
   * 下書きの翻訳で使うチャンネル（{@link Composer} の `translationChannelId`）。平文と確かめられたチャンネルだけ
   * 渡す。未指定なら翻訳ボタンを出さない。
   */
  translationChannelId?: string;
  /** 投稿権限がない。閲覧と参加はでき、返信・再Openだけを止める（理由は `composeDisabledReason`）。 */
  postingForbidden?: boolean;
  typingUsers?: TypingUser[];
  onTyping?: (active: boolean) => void;
  root: FeedMessage;
  replies: FeedMessage[];
  membership?: "none" | "joined" | "left";
  membershipPending?: boolean;
  /** 参加状態の初回取得中。旧リンクの正規化で親が切り替わる間に下書きを失わないよう、入力欄を止める。 */
  membershipLoading?: boolean;
  membershipError?: boolean;
  /** 参加中の人数と一覧（先頭から最大50人）。 */
  participantCount?: number;
  participants?: ThreadParticipant[];
  onMembershipRetry?: () => void;
  onJoinThread?: () => void;
  onLeaveThread?: () => void;
  onReopenThread?: () => void;
  /** アーカイブ済みを再Openして参加する（参加ボタンの代わりに出す）。 */
  onReopenAndJoinThread?: () => void;
  isLoading: boolean;
  isError: boolean;
  /**
   * 編集・削除・リアクションなどの操作に使う自分の ID。アーカイブ済み・読み取り専用のときは、
   * 操作を止めるために呼び出し元が null にする。
   */
  currentUserId: string | null;
  /**
   * 本人の判定（メンバーのダイアログの「あなた」の印）に使う閲覧者の ID。操作可否では null にしない。
   * 省略時は `currentUserId` を使う。
   */
  viewerId?: string | null;
  /** 行のメンション強調に使う ID。null は強調を無効にし、省略時は閲覧者の ID を使う。 */
  mentionUserId?: string | null;
  canModerate?: boolean;
  isArchived?: boolean;
  readOnly?: boolean;
  /** 親が削除されている（検索・リンクから返信を開いたとき）。親の代わりに知らせを出し、読むだけにする。 */
  rootDeleted?: boolean;
  reactions: Map<string, ReactionGroup[]>;
  attachments?: Map<string, AttachmentRow[]>;
  kitchenCatalog: KitchenCatalog | null;
  canReact: boolean;
  onReaction: (messageId: string, emoji: string) => void;
  onPickReaction: (messageId: string) => void;
  editingId: string | null;
  editingText: string;
  onEditingTextChange: (value: string) => void;
  onStartEdit: (id: string, content: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (overrideText?: string) => void;
  onRequestDelete: (id: string) => void;
  onUploadAttachment?: (file: File) => Promise<UploadedAttachment>;
  onSendReply: (
    content: string,
    commandAppId?: string,
    attachmentIds?: string[],
    sensitiveAttachmentIds?: string[],
  ) => Promise<boolean>;
  /** 上端付近で古い返信を読み足す。 */
  onLoadOlder?: () => void;
  /** 端末より古い返信が、まだあるか。 */
  hasOlder?: boolean;
  /** 古いページを取っている最中か。 */
  isLoadingOlder?: boolean;
  /** 取得失敗時の再試行。 */
  onRetry?: () => void;
  /** Read existing nested threads until their staged migration completes. */
  onOpenThread?: (id: string) => void;
  onForward?: (message: FeedMessage, attachments: AttachmentRow[]) => void;
  /** Whether the parent chat tabpanel is currently visible (false while Notes tab is active). */
  isActive?: boolean;
  onClose: () => void;
}

/**
 * ルートメッセージと返信一覧を出すスレッドペイン。
 *
 * 返信は専用 Shape ではなく、メインと同じ messages コレクションを
 * `parent_id = <root>` で絞った live query の結果を受け取る。送信も通常の
 * `messages.insert`（`parent_id` 付き）で、txid の確定は MessagePane が待つ。
 */
export function ThreadPane({
  id,
  widthPx,
  commands,
  onRequestCommands,
  onOpenThread,
  onForward,
  targetMessageId,
  isActive = true,
  mentionUsers,
  mentionMemberIds,
  isMember = true,
  canReadNotifications = false,
  isOffline = false,
  composeDisabledReason,
  onRetryEncryptionCheck,
  translationChannelId,
  postingForbidden = false,
  typingUsers = [],
  onTyping,
  root,
  replies,
  membership,
  membershipPending = false,
  membershipLoading = false,
  membershipError = false,
  participantCount,
  participants,
  onMembershipRetry,
  onJoinThread,
  onLeaveThread,
  onReopenThread,
  onReopenAndJoinThread,
  isLoading,
  isError,
  currentUserId,
  viewerId,
  mentionUserId = viewerId === undefined ? currentUserId : viewerId,
  canModerate = false,
  isArchived = false,
  readOnly = false,
  rootDeleted = false,
  reactions,
  attachments,
  kitchenCatalog,
  canReact,
  onReaction,
  onPickReaction,
  editingId,
  editingText,
  onEditingTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  onUploadAttachment,
  onSendReply,
  onLoadOlder,
  hasOlder = true,
  isLoadingOlder = false,
  onRetry,
  onClose,
}: ThreadPaneProps) {
  const { t } = useTranslation();
  const { sessionSync } = useOfflineStatus();
  const membershipActionsDisabled = membershipPending || isOffline || !!sessionSync;
  // 狭幅（sm 未満）は absolute のオーバーレイ。ダイアログとして扱うのはこのときだけ。
  // 広幅の sm:static なサイドペインは従来どおりインラインのままにする。
  const isWidePane = useMediaQuery(BREAKPOINT_SM_QUERY);
  const messages = useMemo(
    () => (rootDeleted ? replies : [root, ...replies]),
    [rootDeleted, root, replies],
  );
  // 親と同じ投稿者でも、最初の返信から新しいまとまりを始める。
  const firstReplyId = replies[0]?.id;
  const items = useMessageItems(messages, firstReplyId);
  const displayReactions = useMemo(
    () => displayReactionGroups([root, ...replies], currentUserId),
    [root, replies, currentUserId],
  );
  const paneRef = useRef<HTMLDivElement>(null);
  const participantsButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const archivedNoticeId = useId();
  const isNotJoined = membership === "none" || membership === "left";
  const joinThread = isArchived ? (onReopenAndJoinThread ?? onJoinThread) : onJoinThread;
  // ヘッダー右側のアクションボタン（参加・再Open・再Openして参加）とアーカイブ表記。
  // 既定で通常入力欄を出し送信で自動参加・再Openするため、送信せず参加・再Openだけしたい操作を
  // ヘッダー 1 スロットに集約する。投稿権限なし・読み取り専用・非メンバーのアーカイブ済みは静的表記を残す。
  type HeaderActionKind = "join" | "reopen" | "reopenAndJoin";
  const headerAction: { kind: HeaderActionKind; label: string; onClick: () => void } | null =
    !readOnly && isMember
      ? isArchived
        ? !postingForbidden && membership !== undefined
          ? isNotJoined && joinThread
            ? {
                kind: "reopenAndJoin",
                label: t("threads.reopenAndJoinHeader"),
                onClick: joinThread,
              }
            : onReopenThread
              ? {
                  kind: "reopen",
                  label: t("threads.reopen"),
                  onClick: onReopenThread,
                }
              : null
          : null
        : isNotJoined && onJoinThread
          ? {
              kind: "join",
              label: t("threads.join"),
              onClick: onJoinThread,
            }
          : null
      : null;
  const headerActionKind = headerAction?.kind ?? null;
  const lastHeaderActionRef = useRef<HeaderActionKind | null>(null);
  const [headerAnnouncement, setHeaderAnnouncement] = useState("");
  useEffect(() => {
    const clicked = lastHeaderActionRef.current;
    if (!clicked) return;
    if (membershipError) {
      lastHeaderActionRef.current = null;
      return;
    }
    if (headerActionKind === null) {
      lastHeaderActionRef.current = null;
      setHeaderAnnouncement(
        clicked === "reopenAndJoin"
          ? t("threads.reopenedAndJoinedAnnouncement")
          : clicked === "reopen"
            ? t("threads.reopenedAnnouncement")
            : t("threads.joinedAnnouncement"),
      );
      // 押したボタンが消滅するため、狭幅ダイアログのフォーカストラップが崩れないよう隣接コントロールへ移す。
      // すでに別の要素（返信欄など）へ移っているときは、入力を妨げないよう動かさない。
      const active = document.activeElement;
      if (!active || active === document.body) {
        const nextFocus =
          participantsButtonRef.current ?? closeButtonRef.current ?? paneRef.current;
        nextFocus?.focus();
      }
    } else if (clicked === "reopen" && headerActionKind !== "reopen") {
      lastHeaderActionRef.current = null;
      setHeaderAnnouncement(t("threads.reopenedAnnouncement"));
    }
  }, [headerActionKind, membershipError, t]);
  const archivedSendNotice =
    !readOnly && isMember && isArchived && !postingForbidden
      ? // 参加状態が未確定のときは、参加する可能性も伝える。
        isNotJoined || membership === undefined
        ? t("threads.reopenAndJoinOnSend")
        : t("threads.reopenOnSend")
      : undefined;
  // 参加者は、ヘッダーの人数ボタンから開く、中央のダイアログに出す。参加・退出の操作もそこに置く。
  const [participantsOpen, setParticipantsOpen] = useState(false);
  const participantsStatus: ThreadParticipantsStatus =
    readOnly || !isMember
      ? null
      : membership === "joined"
        ? "joined"
        : membership === "none" || membership === "left"
          ? "notJoined"
          : "checking";
  // 参加ボタンの出し方は、入力欄の代わりの案内（`ThreadJoinPrompt`）と同じ。アーカイブ済みの再Openは
  // 投稿権限が要るので、権限がないときは出さない。
  // 人数をまだ読み込めていなくても、自分の参加状態が確定していれば、参加・退出の操作のために出す。
  // どちらも未確定（読み込み中）のあいだは、押しても何も出せないので出さない。
  const showParticipants =
    participantCount !== undefined ||
    participantsStatus === "joined" ||
    participantsStatus === "notJoined";
  // ダイアログを描画しない間は、開いた状態も残さない。残すと、狭幅のペインが Escape・Tab を扱わないままになり、
  // あとで人数や参加状態が戻ったときに、操作なしでダイアログが開いてしまう。
  useEffect(() => {
    if (!showParticipants) setParticipantsOpen(false);
  }, [showParticipants]);
  const participantsAction: ThreadParticipantsAction | null =
    participantsStatus === "joined"
      ? onLeaveThread
        ? { kind: "leave", onClick: onLeaveThread, disabled: membershipActionsDisabled }
        : null
      : participantsStatus === "notJoined" && joinThread && !(isArchived && postingForbidden)
        ? {
            kind: isArchived ? "reopenAndJoin" : "join",
            onClick: joinThread,
            disabled: membershipActionsDisabled,
          }
        : null;
  const calendar = useLocalCalendar();
  const scrollRef = useRef<HTMLDivElement>(null);
  useMessageNotificationReads(
    scrollRef,
    root.channel_id,
    canReadNotifications &&
      isActive &&
      isMember &&
      !isOffline &&
      !sessionSync &&
      !isLoading &&
      !isError,
    root.id,
  );
  const firstReplyRef = useRef<HTMLDivElement>(null);
  const requestedBeforeRef = useRef<string | undefined>(undefined);
  const hasTargetInReplies = Boolean(
    targetMessageId && replies.some((reply) => reply.id === targetMessageId),
  );
  const atBottomRef = useRef(!hasTargetInReplies);
  const restoredScrollTop = useRef<number | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const prevIsActiveRef = useRef(isActive);
  function updateBottomPosition(element: HTMLElement) {
    atBottomRef.current = isNearBottom(
      element.scrollTop,
      element.scrollHeight,
      element.clientHeight,
    );
  }
  const scrolledTarget = useRef<string | undefined>(undefined);
  // 表示中の対象の返信へのリンクをもう一度押したとき。URL が変わらないので、スクロール済みの印を消して、
  // 下の効果をもう一度走らせる。対象の行へスクロールしたときには、強調（点滅 → 点灯 → フェードアウト）を再生する。
  const jumpRequest = useMessageJumpRequest(targetMessageId, scrolledTarget);
  const { play: playTargetFlash, runFor: targetFlashRun } = useMessageTargetFlash();
  const prevRootIdRef = useRef(root.id);
  // 件数が上限のままでも、新着で末尾の返信が変わったら、最下部にいるときは追従する。
  const lastReplyId = replies[replies.length - 1]?.id;

  useLayoutEffect(() => {
    if (prevRootIdRef.current !== root.id) {
      prevRootIdRef.current = root.id;
      requestedBeforeRef.current = undefined;
      restoredScrollTop.current = null;
      savedScrollTopRef.current = null;
      scrolledTarget.current = undefined;
      atBottomRef.current = !hasTargetInReplies;
    }
  }, [root.id, hasTargetInReplies]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (
      !isActive ||
      !element ||
      element.clientHeight <= 0 ||
      !lastReplyId ||
      !atBottomRef.current ||
      (hasTargetInReplies && scrolledTarget.current !== targetMessageId)
    ) {
      return;
    }
    element.scrollTop = element.scrollHeight;
  }, [isActive, lastReplyId, root.id, hasTargetInReplies, targetMessageId]);

  useLayoutEffect(() => {
    const wasActive = prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!isActive || wasActive) return;
    if (hasTargetInReplies && scrolledTarget.current !== targetMessageId) return;
    const element = scrollRef.current;
    if (!element || element.clientHeight <= 0) return;
    if (lastReplyId && atBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    } else if (savedScrollTopRef.current !== null) {
      element.scrollTop = savedScrollTopRef.current;
    }
  }, [isActive, lastReplyId, hasTargetInReplies, targetMessageId]);

  useLayoutEffect(() => {
    if (!targetMessageId) {
      scrolledTarget.current = undefined;
      return;
    }
    if (!isActive) return;
    if (scrolledTarget.current === targetMessageId) return;
    if (!replies.some((reply) => reply.id === targetMessageId)) return;
    const align = () => {
      const scroll = scrollRef.current;
      if (!scroll || scroll.clientHeight <= 0) return;
      const target = Array.from(
        scroll.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
      ).find((element) => element.dataset.messageId === targetMessageId);
      if (target) {
        // 位置合わせは 2 回走るので、強調は、最初にスクロールできたときだけ再生する。
        const firstTime = scrolledTarget.current !== targetMessageId;
        atBottomRef.current = false;
        scrolledTarget.current = targetMessageId;
        scroll.scrollTop = target.offsetTop - scroll.offsetTop;
        savedScrollTopRef.current = scroll.scrollTop;
        if (firstTime) playTargetFlash(targetMessageId);
      }
    };
    align();
    const frame = requestAnimationFrame(align);
    return () => cancelAnimationFrame(frame);
  }, [isActive, targetMessageId, replies, jumpRequest, playTargetFlash]);

  // 幅が変わっても同じ要素ツリーを保つため、ダイアログの属性とフォーカス制御は
  // この要素にだけ付け外しする（Composer の下書きやスクロール位置を失わないため）。
  useEffect(() => {
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => restoreFocusRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!isActive || isWidePane) return;
    // 広幅から狭幅へ戻ったとき、フォーカスが背後に残っていたらペイン内へ移す。
    // すでにペイン内にある場合はユーザーのフォーカス位置を維持する。
    const pane = paneRef.current;
    if (pane && !pane.contains(document.activeElement)) pane.focus();
  }, [isActive, isWidePane]);

  function handlePaneKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isWidePane) return;
    // メンバーのダイアログが開いているあいだは、キー操作はそちらのもの。開いた直後で、まだ
    // フォーカスがダイアログへ移っていないときの Escape で、ペインごと閉じないようにする。
    if (participantsOpen) return;
    // 削除確認やリアクションピッカーなど、子のダイアログが Escape を処理する場合は干渉しない。
    if ((event.target as HTMLElement).closest('[role="dialog"]') !== event.currentTarget) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const focusables = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter(
      (element) =>
        element.getClientRects().length > 0 &&
        !element.hasAttribute("disabled") &&
        element.getAttribute("aria-disabled") !== "true",
    );
    if (focusables.length === 0) {
      event.preventDefault();
      event.currentTarget.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (document.activeElement === event.currentTarget) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const paneClassName =
    widthPx !== undefined
      ? "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l bg-background sm:static sm:z-auto sm:w-(--thread-width) sm:shrink-0"
      : "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l bg-background sm:static sm:z-auto sm:w-80 sm:shrink-0 xl:w-96";

  const paneContent = (
    <>
      <PaneHeader className="gap-1.5 px-3 sm:gap-2" role="none">
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-11 sm:hidden"
          aria-label={t("threads.close")}
          onClick={onClose}
        >
          <ArrowLeftIcon />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{t("threads.title")}</h2>
          <p className="truncate text-xs tabular-nums text-muted-foreground">
            {isLoading
              ? t("threads.loading")
              : t("threads.replyCount", {
                  count: root.display_data?.reply_count ?? replies.length,
                })}
          </p>
        </div>
        {headerAction ? (
          <Button
            variant="outline"
            size="sm"
            disabled={membershipActionsDisabled}
            aria-busy={membershipPending}
            onClick={() => {
              lastHeaderActionRef.current = headerAction.kind;
              setHeaderAnnouncement("");
              headerAction.onClick();
            }}
          >
            {headerAction.label}
          </Button>
        ) : isArchived ? (
          <span className="shrink-0 text-xs text-muted-foreground">{t("moderation.archived")}</span>
        ) : null}
        {showParticipants ? (
          <Button
            ref={participantsButtonRef}
            variant="ghost"
            size="sm"
            aria-haspopup="dialog"
            aria-label={
              participantCount === undefined
                ? t("members.title")
                : t("threads.participants", { count: participantCount })
            }
            onClick={() => setParticipantsOpen(true)}
          >
            <UsersIcon aria-hidden="true" />
            <span className="tabular-nums">{participantCount ?? "…"}</span>
          </Button>
        ) : null}
        <Button
          ref={closeButtonRef}
          variant="ghost"
          size="icon-sm"
          className="hidden sm:inline-flex"
          aria-label={t("threads.close")}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </PaneHeader>
      <span role="status" className="sr-only">
        {headerAnnouncement}
      </span>

      {onRetryEncryptionCheck ? <EncryptionCheckAlert onRetry={onRetryEncryptionCheck} /> : null}

      {showParticipants ? (
        <ThreadParticipantsDialog
          open={participantsOpen}
          onOpenChange={setParticipantsOpen}
          count={participantCount}
          participants={participants ?? []}
          creatorId={root.user_id}
          channelId={root.channel_id}
          // アーカイブ済み・読み取り専用でも、自分の行に「あなた」の印を付ける。
          currentUserId={viewerId === undefined ? currentUserId : viewerId}
          status={participantsStatus}
          action={participantsAction}
          // ペイン側の表示と同じ条件（メンバーでない人・読み取り専用には、参加・退出の操作がないので出さない）。
          membershipError={!readOnly && isMember && membershipError}
          onMembershipRetry={onMembershipRetry}
        />
      ) : null}

      {!readOnly && isMember && membershipError ? (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
          <p role="alert" className="text-xs text-destructive">
            {t("threads.membershipError")}{" "}
            <Button variant="ghost" size="sm" onClick={onMembershipRetry}>
              {t("offline.retry")}
            </Button>
          </p>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        data-scroll-restoration-id={`thread-scroll:${root.id}`}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2"
        onScroll={(event) => {
          const element = event.currentTarget;
          if (!isActive || element.clientHeight <= 0) return;
          const previousTop = savedScrollTopRef.current;
          savedScrollTopRef.current = element.scrollTop;
          if (element.scrollTop === restoredScrollTop.current) return;
          restoredScrollTop.current = null;
          updateBottomPosition(element);

          // 返信リンクで読み込み範囲内から始めても、上にスクロールしたら一度だけ読み足す。
          const firstReply = firstReplyRef.current;
          if (!firstReply || !hasOlder || !onLoadOlder) return;
          const loadAt = firstReply.offsetTop - element.offsetTop + 48;
          if (element.scrollTop > loadAt) {
            requestedBeforeRef.current = undefined;
          } else if (
            !isLoadingOlder &&
            requestedBeforeRef.current !== firstReplyId &&
            (previousTop === null || previousTop > element.scrollTop)
          ) {
            requestedBeforeRef.current = firstReplyId;
            onLoadOlder();
          }
        }}
      >
        {rootDeleted ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">{t("threads.rootDeleted")}</p>
        ) : null}
        <ThreadMessageList
          key={root.id}
          rootId={root.id}
          calendar={calendar}
          onPositionRestored={(element) => {
            // 復元による scroll イベントで、停止中の末尾追従を再開しない。
            restoredScrollTop.current = element.scrollTop;
            if (atBottomRef.current) updateBottomPosition(element);
          }}
          firstReplyId={firstReplyId}
          lastReplyId={lastReplyId}
        >
          {items.map((item) => {
            const { message } = item;
            const replyCount =
              message.id === root.id ? 0 : (message.display_data?.reply_count ?? 0);
            const files = message.display_data?.attachments ?? attachments?.get(message.id) ?? [];
            return (
              <div
                key={message.id}
                ref={message.id === firstReplyId ? firstReplyRef : undefined}
                data-readable-message={!message.deleted_at ? message.id : undefined}
                data-message-id={message.id}
                role="listitem"
              >
                <MessageRow
                  item={item}
                  highlightRun={targetFlashRun(message.id)}
                  mentionUserId={mentionUserId}
                  isOwn={!!currentUserId && message.user_id === currentUserId}
                  canDelete={canModerate || (!!currentUserId && message.user_id === currentUserId)}
                  isEditing={editingId === message.id}
                  editingText={editingText}
                  onEditingTextChange={onEditingTextChange}
                  onStartEdit={() => onStartEdit(message.id, message.content)}
                  onCancelEdit={onCancelEdit}
                  onSaveEdit={onSaveEdit}
                  onRequestDelete={() => onRequestDelete(message.id)}
                  replyCount={replyCount}
                  onOpenThread={
                    replyCount > 0 && onOpenThread ? () => onOpenThread(message.id) : undefined
                  }
                  reactions={
                    message.display_data
                      ? (displayReactions.get(message.id) ?? [])
                      : (reactions.get(message.id) ?? [])
                  }
                  attachments={files}
                  onForward={onForward ? () => onForward(message, files) : undefined}
                  kitchenCatalog={kitchenCatalog}
                  canReact={canReact}
                  onReaction={(emoji) => onReaction(message.id, emoji)}
                  onPickReaction={() => onPickReaction(message.id)}
                />
              </div>
            );
          })}
        </ThreadMessageList>
        {isLoading && replies.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">{t("threads.repliesLoading")}</p>
        ) : isOffline && replies.length === 0 ? (
          <div className="flex flex-col items-start gap-2 p-3">
            <p className="text-xs text-muted-foreground">{t("offline.emptyTitle")}</p>
            {onRetry ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("offline.retry")}
              </Button>
            ) : null}
          </div>
        ) : isError && replies.length === 0 ? (
          <div className="flex flex-col items-start gap-2 p-3">
            <p className="text-xs text-destructive">{t("threads.loadError")}</p>
            {onRetry ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("offline.retry")}
              </Button>
            ) : null}
          </div>
        ) : replies.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">{t("threads.empty")}</p>
        ) : null}
      </div>

      {!readOnly ? (
        <>
          <TypingIndicator users={typingUsers} />
          {archivedSendNotice ? (
            <p
              id={archivedNoticeId}
              className="border-t bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
            >
              {archivedSendNotice}
            </p>
          ) : null}
          <Composer
            commands={commands}
            onRequestCommands={onRequestCommands}
            mentionUsers={mentionUsers}
            mentionMemberIds={mentionMemberIds}
            disabled={
              !isMember || isOffline || membershipLoading || composeDisabledReason !== undefined
            }
            onTyping={onTyping}
            onSend={onSendReply}
            translationChannelId={translationChannelId}
            onUploadAttachment={onUploadAttachment}
            placeholder={
              composeDisabledReason ??
              (isOffline ? t("offline.composeDisabled") : t("threads.compose"))
            }
            ariaLabel={t("threads.compose")}
            ariaDescribedBy={archivedSendNotice ? archivedNoticeId : undefined}
          />
        </>
      ) : null}
    </>
  );

  return (
    <div
      id={id}
      ref={paneRef}
      role={isWidePane ? "complementary" : "dialog"}
      aria-modal={isWidePane ? undefined : true}
      aria-label={t("threads.title")}
      tabIndex={-1}
      style={
        widthPx !== undefined ? ({ "--thread-width": `${widthPx}px` } as CSSProperties) : undefined
      }
      className={paneClassName}
      onKeyDown={handlePaneKeyDown}
    >
      {paneContent}
    </div>
  );
}
