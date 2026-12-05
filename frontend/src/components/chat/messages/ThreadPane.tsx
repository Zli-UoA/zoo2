import { useTranslation } from "react-i18next";
import { ArrowLeftIcon, UsersIcon, XIcon } from "lucide-react";
import {
  Component,
  createRef,
  type ReactNode,
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { CommandSuggestion } from "./composerSuggestions";
import type { UploadedAttachment } from "../../../lib/api/attachments";
import type { KitchenCatalog } from "../../../lib/emoji/kitchen";
import type { AttachmentRow } from "../../../lib/electric/types";
import { groupReactions, type ReactionGroup } from "../../../lib/emoji/reactions";
import { useOfflineStatus } from "../../../lib/offline/offline-context";
import { Button } from "../../ui/button";
import type { ThreadParticipant } from "../../../hooks/useThreadMembership";
import { PaneHeader } from "../../layout/PaneHeader";
import { useMediaQuery } from "../../layout/useMediaQuery";

import type { TypingUser } from "../../../hooks/useTyping";
import { TypingIndicator } from "./TypingIndicator";
import { Composer } from "./Composer";
import { JoinPrompt } from "./JoinPrompt";
import {
  ThreadParticipantsDialog,
  type ThreadParticipantsAction,
  type ThreadParticipantsStatus,
} from "./ThreadParticipantsDialog";
import { MessageRow } from "./MessageRow";
import type { FeedMessage } from "./messageFormat";
import { useLocalCalendar } from "../../../hooks/useLocalDay";
import { useMessageItems } from "./messageGrouping";
import {
  findVisibleMessageAnchors,
  getAnchorScrollDelta,
  isNearBottom,
  type ScrollAnchor,
} from "./messageScroll";
import { useMessageJumpRequest, useMessageTargetFlash } from "./messageTarget";

type ReplyListProps = {
  calendar: ReturnType<typeof useLocalCalendar>;
  /** ノートなど別の表示中は false。非表示中は可視寸法に依存するスクロールを書かない。 */
  active: boolean;
  /** 対象の返信への移動が完了した。非表示前のアンカーより対象を優先する。 */
  targetJumpDone: boolean;
  onPositionRestored: (scroll: HTMLElement) => void;
  firstReplyId: string;
  lastReplyId: string;
  children: ReactNode;
};

type ReplyAnchor = "top" | "bottom" | readonly ScrollAnchor[];

// 日付変更や古い返信の追加に先立って、画面上端の返信とその位置を記録する。
class ThreadReplyList extends Component<ReplyListProps> {
  private list = createRef<HTMLDivElement>();
  // 非表示になる直前の可視位置。非表示中は更新せず、復帰時に現在の DOM から引き直す。
  private hiddenAnchor: readonly ScrollAnchor[] | null = null;

  private captureVisibleAnchors(): readonly ScrollAnchor[] | null {
    const scroll = this.list.current?.parentElement;
    if (!scroll) return null;
    const anchors = findVisibleMessageAnchors(scroll);
    return anchors.length > 0 ? anchors : null;
  }

  getSnapshotBeforeUpdate(previous: ReplyListProps): ReplyAnchor | null {
    if (!previous.targetJumpDone && this.props.targetJumpDone) {
      // 対象への位置合わせが完了した。この時点で読み上げ位置のアンカーは消費し、
      // 高さ回復などの後続更新で対象の位置を上書きしない。
      this.hiddenAnchor = null;
    }
    if (previous.active && !this.props.active) {
      // display:none に切り替わる直前の可視寸法で記録する。末尾付近にいた場合は、
      // 復帰時の末尾追従をアンカー復元で打ち消さないよう記録しない。
      const scroll = this.list.current?.parentElement;
      // すでに高さ0なら、前回までに保持したアンカーを上書きしない。
      if (!scroll || scroll.clientHeight === 0) return null;
      this.hiddenAnchor = !isNearBottom(scroll.scrollTop, scroll.scrollHeight, scroll.clientHeight)
        ? this.captureVisibleAnchors()
        : null;
      return null;
    }
    if (!this.props.active) {
      // 非表示中の scrollHeight / clientHeight は 0。ここで末尾や先頭を判定して
      // 書くと、復帰したときに読書位置が失われる。
      return null;
    }
    if (!previous.active) {
      // 表示に戻っても高さが0のことがある。アンカーはここで消さず、
      // componentDidUpdate が可視寸法を確認してから適用する。
      return null;
    }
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
    return this.captureVisibleAnchors();
  }

  private applyAnchors(scroll: HTMLElement, anchor: readonly ScrollAnchor[]): boolean {
    // 行が再マウントされても id で引き直す。先頭側の削除でアンカー行が消えた場合は、
    // 記録時に見えていた次の行を同じ位置へ戻す。どれも残っていなければ触らない。
    const rows = new Map<string, HTMLElement>();
    for (const row of scroll.querySelectorAll<HTMLElement>("[data-message-id]")) {
      if (row.dataset.messageId) rows.set(row.dataset.messageId, row);
    }
    for (const candidate of anchor) {
      const row = rows.get(candidate.id);
      if (!row) continue;
      scroll.scrollTop += getAnchorScrollDelta(
        row.getBoundingClientRect().top,
        scroll.getBoundingClientRect().top,
        candidate.offset,
      );
      return true;
    }
    return false;
  }

  componentDidUpdate(_previous: ReplyListProps, _state: unknown, anchor: ReplyAnchor | null) {
    if (!this.props.active) return;
    const scroll = this.list.current?.parentElement;
    if (!scroll) return;
    if (anchor === "top" || anchor === "bottom") {
      scroll.scrollTop = anchor === "top" ? 0 : scroll.scrollHeight;
      this.props.onPositionRestored(scroll);
      return;
    }
    if (anchor) {
      if (!this.applyAnchors(scroll, anchor)) return;
      this.props.onPositionRestored(scroll);
      return;
    }
    // 非表示から戻った時点で高さが0だった場合も、保存したアンカーは捨てない。
    // 可視寸法が戻った後の更新（親の ResizeObserver）で一度だけ適用する。
    if (!this.hiddenAnchor || scroll.clientHeight === 0) return;
    if (this.props.targetJumpDone) {
      // 対象への移動が完了している。古いアンカーを適用しない。
      this.hiddenAnchor = null;
      return;
    }
    const hiddenAnchor = this.hiddenAnchor;
    this.hiddenAnchor = null;
    if (this.applyAnchors(scroll, hiddenAnchor)) this.props.onPositionRestored(scroll);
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
  commands?: readonly CommandSuggestion[];
  onRequestCommands?: () => void;
  targetMessageId?: string;
  /** ノートなど別の表示中は false。非表示中は対象への移動・末尾追従・古い返信の取得を保留する。 */
  isActive?: boolean;
  mentionUsers?: import("../../../lib/electric/types").UserRow[];
  mentionMemberIds?: ReadonlySet<string>;
  isMember?: boolean;
  /** オフラインか。返信がないときの案内と composer を切り替える。 */
  isOffline?: boolean;
  /** 返信を送れない理由（暗号化チャンネルで暗号化の送信がまだ使えない、など）。指定すると入力欄を止める。 */
  composeDisabledReason?: string;
  /** 投稿権限がない。閲覧と参加はでき、返信・再Openだけを止める（理由は `composeDisabledReason`）。 */
  postingForbidden?: boolean;
  typingUsers?: TypingUser[];
  onTyping?: (active: boolean) => void;
  root: FeedMessage;
  replies: FeedMessage[];
  membership?: "none" | "joined" | "left";
  membershipPending?: boolean;
  membershipError?: boolean;
  /** 参加状態の初回取得中。確定するまで入力を止める（未参加で送れてしまうのを防ぐ）。 */
  membershipLoading?: boolean;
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
  commands,
  onRequestCommands,
  onOpenThread,
  onForward,
  targetMessageId,
  isActive = true,
  mentionUsers,
  mentionMemberIds,
  isMember = true,
  isOffline = false,
  composeDisabledReason,
  postingForbidden = false,
  typingUsers = [],
  onTyping,
  root,
  replies,
  membership,
  membershipPending = false,
  membershipError = false,
  membershipLoading = false,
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
  const isWidePane = useMediaQuery("(min-width: 640px)");
  const items = useMessageItems(replies);
  const paneRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // チャンネルと同様、参加してから返信する。返信がまだないメッセージも同じで、最初の返信の前に参加する
  // （サーバーは、参加行がないスレッドの最初の返信を、旧版のクライアントのために、参加なしで受け付ける）。
  // 参加状態の取得中（`membership` が未定）は、入力欄を止めるだけで、参加の案内は出さない。
  const needsJoin = isMember && (membership === "none" || membership === "left");
  // 参加ボタンを押したあと、入力欄が使えるようになったら、入力欄へフォーカスを移す。ボタンは消えるので、
  // 何もしないとフォーカスが失われ、キーボード・スクリーンリーダーの利用者が入力欄を探し直すことになる。
  const composerRef = useRef<HTMLDivElement>(null);
  const focusComposerAfterJoin = useRef(false);
  useEffect(() => {
    if (!needsJoin && focusComposerAfterJoin.current) {
      focusComposerAfterJoin.current = false;
      composerRef.current?.querySelector("textarea")?.focus();
    } else if (membershipError) {
      // 参加に失敗したら、あとで別の理由で入力欄が使えるようになっても、フォーカスを奪わない。
      focusComposerAfterJoin.current = false;
    }
  }, [needsJoin, membershipError]);
  const joinThread = isArchived ? (onReopenAndJoinThread ?? onJoinThread) : onJoinThread;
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
  // 高さ0から可視寸法へ戻ったことを、対象の移動とアンカー復元の両方へ伝える。
  // 1つの ResizeObserver で監視し、回復時だけ更新する。
  const [viewportEpoch, setViewportEpoch] = useState(0);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let hadHeight = element.clientHeight > 0;
    const observer = new ResizeObserver(() => {
      const hasHeight = element.clientHeight > 0;
      if (hasHeight && !hadHeight) setViewportEpoch((epoch) => epoch + 1);
      hadHeight = hasHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [root.id]);
  const hasTargetInReplies = Boolean(
    targetMessageId && replies.some((reply) => reply.id === targetMessageId),
  );
  const atBottomRef = useRef(!hasTargetInReplies);
  const restoredScrollTop = useRef<number | null>(null);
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
  const jumpRequest = useMessageJumpRequest(targetMessageId, scrolledTarget, isActive);
  const targetJumpDone = hasTargetInReplies && scrolledTarget.current === targetMessageId;
  const { play: playTargetFlash, runFor: targetFlashRun } = useMessageTargetFlash();
  const prevRootIdRef = useRef(root.id);
  // 件数が上限のままでも、新着で末尾の返信が変わったら、最下部にいるときは追従する。
  const lastReplyId = replies[replies.length - 1]?.id;

  useLayoutEffect(() => {
    if (prevRootIdRef.current !== root.id) {
      prevRootIdRef.current = root.id;
      restoredScrollTop.current = null;
      scrolledTarget.current = undefined;
      atBottomRef.current = !hasTargetInReplies;
    }
  }, [root.id, hasTargetInReplies]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!isActive || !element) return;
    const targetPending = hasTargetInReplies && scrolledTarget.current !== targetMessageId;
    if (!atBottomRef.current || targetPending) return;
    const follow = () => {
      const current = scrollRef.current;
      if (!current || current.clientHeight <= 0) return;
      if (!atBottomRef.current) return;
      if (hasTargetInReplies && scrolledTarget.current !== targetMessageId) return;
      current.scrollTop = current.scrollHeight;
    };
    if (element.clientHeight <= 0) {
      // 表示に戻った時点で高さ0でも、Observer が高さ0を通知しないまま元の寸法へ
      // 戻ることがある。次の1フレームだけ再確認し、0のままなら Observer に任せる。
      const frame = requestAnimationFrame(follow);
      return () => cancelAnimationFrame(frame);
    }
    follow();
  }, [isActive, lastReplyId, root.id, hasTargetInReplies, targetMessageId, viewportEpoch]);

  useLayoutEffect(() => {
    if (!targetMessageId) {
      scrolledTarget.current = undefined;
      return;
    }
    // ノート表示などで隠れている間は、対象への移動も強調も完了にしない。
    // 表示に戻ったときのこの効果で、遅れて届いた返信へ移動する。高さ0のまま
    // 完了扱いにすると、後から高さだけ戻っても位置合わせをやり直せない。
    if (!isActive) return;
    if (!scrollRef.current || scrollRef.current.clientHeight === 0) return;
    if (scrolledTarget.current === targetMessageId) return;
    if (!replies.some((reply) => reply.id === targetMessageId)) return;
    const align = () => {
      const scroll = scrollRef.current;
      if (!scroll || scroll.clientHeight === 0) return;
      const target = Array.from(scroll.querySelectorAll<HTMLElement>("[data-message-id]")).find(
        (element) => element.dataset.messageId === targetMessageId,
      );
      if (target) {
        // 位置合わせは 2 回走るので、強調は、最初にスクロールできたときだけ再生する。
        const firstTime = scrolledTarget.current !== targetMessageId;
        atBottomRef.current = false;
        scrolledTarget.current = targetMessageId;
        scroll.scrollTop = target.offsetTop - scroll.offsetTop;
        if (firstTime) playTargetFlash(targetMessageId);
      }
    };
    align();
    const frame = requestAnimationFrame(align);
    return () => cancelAnimationFrame(frame);
  }, [isActive, targetMessageId, replies, jumpRequest, playTargetFlash, viewportEpoch]);

  // 幅が変わっても同じ要素ツリーを保つため、ダイアログの属性とフォーカス制御は
  // この要素にだけ付け外しする（Composer の下書きやスクロール位置を失わないため）。
  useEffect(() => {
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => restoreFocusRef.current?.focus();
  }, []);

  useEffect(() => {
    if (isWidePane || !isActive) return;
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
    "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l bg-background sm:static sm:z-auto sm:w-80 sm:shrink-0 xl:w-96";

  const paneContent = (
    <>
      <PaneHeader className="gap-2" role="none">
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
          <h2 className="text-sm font-semibold">{t("threads.title")}</h2>
          <p className="text-xs tabular-nums text-muted-foreground">
            {isLoading
              ? t("threads.loading")
              : t("threads.replyCount", {
                  count: root.display_data?.reply_count ?? replies.length,
                })}
          </p>
        </div>
        {isArchived ? (
          <span className="text-xs text-muted-foreground">{t("moderation.archived")}</span>
        ) : null}
        {showParticipants ? (
          <Button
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
          variant="ghost"
          size="icon-sm"
          className="hidden sm:inline-flex"
          aria-label={t("threads.close")}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </PaneHeader>

      {showParticipants ? (
        <ThreadParticipantsDialog
          open={participantsOpen}
          onOpenChange={setParticipantsOpen}
          count={participantCount}
          participants={participants ?? []}
          creatorId={root.user_id}
          // アーカイブ済み・読み取り専用でも、自分の行に「あなた」の印を付ける。
          currentUserId={viewerId === undefined ? currentUserId : viewerId}
          status={participantsStatus}
          action={participantsAction}
          // ペイン側の表示と同じ条件（メンバーでない人・読み取り専用には、参加・退出の操作がないので出さない）。
          membershipError={!readOnly && isMember && membershipError}
          onMembershipRetry={onMembershipRetry}
        />
      ) : null}

      {!readOnly &&
      isMember &&
      ((isArchived && onReopenThread && !postingForbidden) || membershipError) ? (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
          {isArchived && onReopenThread && !postingForbidden ? (
            <Button
              variant="outline"
              size="sm"
              disabled={membershipActionsDisabled}
              onClick={onReopenThread}
            >
              {t("threads.reopen")}
            </Button>
          ) : null}
          {membershipError ? (
            <p role="alert" className="text-xs text-destructive">
              {t("threads.membershipError")}{" "}
              <Button variant="ghost" size="sm" onClick={onMembershipRetry}>
                {t("offline.retry")}
              </Button>
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="max-h-60 shrink-0 overflow-y-auto border-b bg-muted/30 px-2 py-2">
        {rootDeleted ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">{t("threads.rootDeleted")}</p>
        ) : (
          <MessageRow
            item={{ message: root, isGroupStart: true, isGroupEnd: true, showDateSeparator: false }}
            mentionUserId={mentionUserId}
            isOwn={!!currentUserId && root.user_id === currentUserId}
            canDelete={canModerate || (!!currentUserId && root.user_id === currentUserId)}
            isEditing={editingId === root.id}
            editingText={editingText}
            onEditingTextChange={onEditingTextChange}
            onStartEdit={() => onStartEdit(root.id, root.content)}
            onCancelEdit={onCancelEdit}
            onSaveEdit={onSaveEdit}
            onRequestDelete={() => onRequestDelete(root.id)}
            reactions={
              root.display_data
                ? (groupReactions(root.display_data.reactions, currentUserId).get(root.id) ?? [])
                : (reactions.get(root.id) ?? [])
            }
            attachments={root.display_data?.attachments ?? attachments?.get(root.id) ?? []}
            onForward={
              onForward
                ? () =>
                    onForward(
                      root,
                      root.display_data?.attachments ?? attachments?.get(root.id) ?? [],
                    )
                : undefined
            }
            kitchenCatalog={kitchenCatalog}
            canReact={canReact}
            onReaction={(emoji) => onReaction(root.id, emoji)}
            onPickReaction={() => onPickReaction(root.id)}
          />
        )}
      </div>

      <div
        ref={scrollRef}
        data-scroll-restoration-id={`thread-scroll:${root.id}`}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2"
        onScroll={(event) => {
          if (!isActive) return;
          const element = event.currentTarget;
          if (element.scrollTop !== restoredScrollTop.current) {
            restoredScrollTop.current = null;
            updateBottomPosition(element);
          }
          if (element.scrollTop <= 48 && hasOlder && !isLoadingOlder) {
            onLoadOlder?.();
          }
        }}
      >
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
        ) : (
          <ThreadReplyList
            key={root.id}
            calendar={calendar}
            active={isActive}
            targetJumpDone={targetJumpDone}
            onPositionRestored={(element) => {
              // 復元による scroll イベントで、停止中の末尾追従を再開しない。
              restoredScrollTop.current = element.scrollTop;
              if (atBottomRef.current) updateBottomPosition(element);
            }}
            firstReplyId={replies[0].id}
            lastReplyId={replies[replies.length - 1].id}
          >
            {items.map((item) => (
              <div key={item.message.id} data-message-id={item.message.id} role="listitem">
                <MessageRow
                  item={item}
                  highlightRun={targetFlashRun(item.message.id)}
                  mentionUserId={mentionUserId}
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
                  onOpenThread={
                    (item.message.display_data?.reply_count ?? 0) > 0 && onOpenThread
                      ? () => onOpenThread(item.message.id)
                      : undefined
                  }
                  reactions={
                    item.message.display_data
                      ? (groupReactions(item.message.display_data.reactions, currentUserId).get(
                          item.message.id,
                        ) ?? [])
                      : (reactions.get(item.message.id) ?? [])
                  }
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
                  kitchenCatalog={kitchenCatalog}
                  canReact={canReact}
                  onReaction={(emoji) => onReaction(item.message.id, emoji)}
                  onPickReaction={() => onPickReaction(item.message.id)}
                />
              </div>
            ))}
          </ThreadReplyList>
        )}
      </div>

      {!readOnly ? (
        <>
          {isArchived && !needsJoin && !postingForbidden ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">{t("threads.reopenOnSend")}</p>
          ) : null}
          <TypingIndicator users={typingUsers} />
          {needsJoin ? (
            <ThreadJoinPrompt
              archived={!!isArchived}
              reason={postingForbidden ? composeDisabledReason : undefined}
              pending={membershipPending}
              disabled={membership === undefined || membershipActionsDisabled}
              onJoin={
                joinThread
                  ? () => {
                      focusComposerAfterJoin.current = true;
                      joinThread();
                    }
                  : undefined
              }
            />
          ) : null}
          {/* 参加が必要になっても Composer はアンマウントせず隠す。入力中の本文・添付の下書きを保つ。 */}
          <div ref={composerRef} hidden={needsJoin}>
            <Composer
              commands={commands}
              onRequestCommands={onRequestCommands}
              mentionUsers={mentionUsers}
              mentionMemberIds={mentionMemberIds}
              disabled={
                needsJoin ||
                !isMember ||
                isOffline ||
                membershipLoading ||
                composeDisabledReason !== undefined
              }
              onTyping={onTyping}
              onSend={onSendReply}
              onUploadAttachment={onUploadAttachment}
              placeholder={
                composeDisabledReason ??
                (isOffline ? t("offline.composeDisabled") : t("threads.compose"))
              }
              ariaLabel={t("threads.compose")}
            />
          </div>
        </>
      ) : null}
    </>
  );

  return (
    <div
      ref={paneRef}
      role={isWidePane ? "complementary" : "dialog"}
      aria-modal={isWidePane ? undefined : true}
      aria-label={t("threads.title")}
      tabIndex={-1}
      className={paneClassName}
      onKeyDown={handlePaneKeyDown}
    >
      {paneContent}
    </div>
  );
}

function ThreadJoinPrompt({
  archived,
  reason,
  pending,
  disabled,
  onJoin,
}: {
  archived: boolean;
  /** 投稿権限がないときの理由。出すと、返信を促す文の代わりになる。 */
  reason?: string;
  pending: boolean;
  disabled: boolean;
  onJoin?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <JoinPrompt
      description={reason ?? t("threads.joinToReply")}
      // アーカイブ済みの再Openは投稿権限が要るので、権限がないときはボタンを出さない。
      actionLabel={
        reason && archived ? undefined : archived ? t("threads.reopenAndJoin") : t("threads.join")
      }
      onAction={onJoin}
      pending={pending}
      disabled={disabled}
    />
  );
}
