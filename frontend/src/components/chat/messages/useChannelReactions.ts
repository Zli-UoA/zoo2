import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useKitchenCatalog } from "../../../hooks/useKitchenCatalog";
import { useMessageReactions } from "../../../hooks/useRealtime";
import type { WriteRunner } from "../../../hooks/useWriteRunner";
import { useRetainChannel } from "../../../hooks/useRetainChannel";
import { useCollections } from "../../../lib/electric/collections-context";
import { hasLegacyDisplayRows } from "../../../lib/electric/legacyDisplay";
import { optimisticReactionsFor } from "../../../lib/electric/optimisticReactions";
import type { MessageDisplayData, MessageReactionRow } from "../../../lib/electric/types";
import { reactionKey } from "../../../lib/emoji/kitchen";
import {
  groupReactions,
  reactionUserLabel,
  type ReactionGroup,
} from "../../../lib/emoji/reactions";
import { localizeApiError } from "../../../lib/i18n/apiError";
import { nowIso } from "../../../lib/time";

/** 確定後、新しい display_data が見えるまで楽観表示を残す最大の時間。 */
const VISIBLE_WAIT_MS = 2_000;

/**
 * `awaitTxId` の解決と、行がコレクションから見えるタイミング (永続化の書き込み後) は
 * 前後し得る。楽観表示を先に外すと、チップが一瞬戻る・消えるため、変更が見えるまで待つ。
 * 見えないまま `VISIBLE_WAIT_MS` を過ぎたら待つのをやめる。
 */
function waitUntilVisible(
  collection: {
    subscribeChanges?: (
      callback: () => void,
      options?: { includeInitialState?: boolean },
    ) => { unsubscribe: () => void };
  },
  isVisible: () => boolean,
): Promise<void> {
  if (isVisible() || typeof collection.subscribeChanges !== "function") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let finished = false;
    let handle: { unsubscribe: () => void } | null = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      handle?.unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, VISIBLE_WAIT_MS);
    handle = collection.subscribeChanges!(
      () => {
        if (isVisible()) finish();
      },
      { includeInitialState: false },
    );
    if (finished) handle.unsubscribe();
  });
}

export interface ChannelReactionUser {
  id: string;
  display_name: string;
  user_name: string;
}

export interface UseChannelReactionsOptions {
  channelId: string;
  currentUserId: string | null;
  users: readonly ChannelReactionUser[] | undefined;
  usersLoading?: boolean;
  readOnly?: boolean;
  /** メッセージの同期が止まっている間は、確定待ちがタイムアウトするため操作を止める。 */
  syncStopped?: boolean;
  /**
   * 表示中の行 (楽観表示を反映済み)。kitchen 絵文字のカタログ判定と、`display_data` を持たない
   * 旧キャッシュ行の検出に使う。
   */
  rows?: readonly { id: string; display_data?: MessageDisplayData }[];
  isBlockedMessage?: (messageId: string) => boolean;
  runWrite?: WriteRunner["run"];
}

/**
 * チャンネル・キャッチアップで共有するリアクションの購読・集計・ピッカー制御・楽観更新。
 */
export function useChannelReactions({
  channelId,
  currentUserId,
  users,
  usersLoading = false,
  readOnly = false,
  syncStopped = false,
  rows = [],
  isBlockedMessage,
  runWrite,
}: UseChannelReactionsOptions) {
  const { t } = useTranslation();
  const { messages, reactionActions } = useCollections();
  useRetainChannel(channelId);
  const messagesCollection = messages(channelId);
  // 表示用のリアクションは messages.display_data に同梱される。`message_reactions` の全履歴
  // Shape は、display_data を持たない旧キャッシュ行があるときだけ購読する。
  const legacy = hasLegacyDisplayRows(messagesCollection, rows);
  const reactionsQuery = useMessageReactions(channelId, legacy);
  const legacyRows = useMemo(
    () => (legacy ? (reactionsQuery.data ?? []) : []),
    [legacy, reactionsQuery.data],
  );

  // 旧行 (display_data なし) は useOptimisticDisplay が書き換えないので、ここで楽観変更を合成する。
  const optimisticStore = optimisticReactionsFor(messagesCollection);
  const optimisticVersion = useSyncExternalStore(
    (listener) => optimisticStore.subscribe(listener),
    () => optimisticStore.getVersion(),
    () => optimisticStore.getVersion(),
  );
  const shownLegacyRows = useMemo(() => {
    if (!legacy) return legacyRows;
    const current = new Map<string, (typeof legacyRows)[number]>(
      legacyRows.map((row) => [row.id, row]),
    );
    for (const { row, removed } of optimisticStore.changes()) {
      if (messagesCollection.get(row.message_id)?.display_data) continue;
      if (removed) current.delete(row.id);
      else current.set(row.id, row as (typeof legacyRows)[number]);
    }
    return [...current.values()];
    // optimisticVersion は変更の通知。
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [legacy, legacyRows, optimisticStore, optimisticVersion, messagesCollection]);

  const reactionGroups = useMemo<Map<string, ReactionGroup[]>>(() => {
    const names = Object.fromEntries(
      (users ?? []).map((user) => [user.id, reactionUserLabel(user)]),
    );
    const groups = groupReactions(shownLegacyRows, currentUserId);
    for (const groupList of groups.values()) {
      for (const reaction of groupList) {
        reaction.userNames = { ...reaction.userNames, ...names };
        reaction.usersLoading = usersLoading;
      }
    }
    return groups;
  }, [shownLegacyRows, currentUserId, users, usersLoading]);

  const { catalog: kitchenCatalog } = useKitchenCatalog(
    legacyRows.some((row) => row.emoji.startsWith("kitchen:")) ||
      rows.some((row) =>
        (row.display_data?.reactions ?? []).some((reaction) =>
          reaction.emoji.startsWith("kitchen:"),
        ),
      ),
  );

  // 通信断 (isSyncError) では保存済みのリアクション行を隠さず、赤字のエラー表示も出さない。
  // 取得失敗 (isLoadingError / isCrashed) だけをエラー表示に回す。旧行の Shape を購読して
  // いない通常の表示では、購読の状態に左右されない。
  // 同期が止まっている間に追加・解除すると確定の確認が届かずタイムアウトし得るため、操作だけ止める。
  const isError = legacy && (reactionsQuery.isLoadingError || reactionsQuery.isCrashed);
  const canReact =
    !readOnly &&
    !syncStopped &&
    !!currentUserId &&
    (!legacy || (!reactionsQuery.isLoading && !isError && !reactionsQuery.isSyncError));

  const isBlocked = useCallback(
    (messageId: string) => {
      if (isBlockedMessage) return isBlockedMessage(messageId);
      const message = messagesCollection.get(messageId);
      const rootId = message?.parent_id ?? messageId;
      return !!messagesCollection.get(rootId)?.thread_archive_at;
    },
    [isBlockedMessage, messagesCollection],
  );

  const [reactionMessageId, setReactionMessageId] = useState<string | null>(null);
  const pendingReactions = useRef(new Set<string>());

  const openReactionPicker = useCallback(
    (messageId: string) => {
      if (!canReact || isBlocked(messageId) || messagesCollection.get(messageId)?.deleted_at) {
        return;
      }
      setReactionMessageId(messageId);
    },
    [canReact, isBlocked, messagesCollection],
  );

  const closeReactionPicker = useCallback(() => {
    setReactionMessageId(null);
  }, []);

  useEffect(() => {
    setReactionMessageId(null);
  }, [channelId]);

  useEffect(() => {
    if (!reactionMessageId) return;
    if (
      !canReact ||
      isBlocked(reactionMessageId) ||
      !!messagesCollection.get(reactionMessageId)?.deleted_at
    ) {
      setReactionMessageId(null);
    }
  });

  const executeWrite = useCallback(
    async (action: Parameters<WriteRunner["run"]>[0]) => {
      if (runWrite) {
        await runWrite(action);
        return;
      }
      try {
        const transaction = await action();
        if (transaction) await transaction.when("settled");
      } catch (cause) {
        toast.error(t("common.writeError"), {
          description: localizeApiError(cause, t),
          id: "message-write-error",
        });
      }
    },
    [runWrite, t],
  );

  // 自分のリアクションを、確定済みの display_data と確定待ちの楽観変更から探す。
  const ownReaction = useCallback(
    (messageId: string, key: string): MessageReactionRow | undefined => {
      if (!currentUserId) return undefined;
      const current = new Map<string, MessageReactionRow>();
      for (const row of messagesCollection.get(messageId)?.display_data?.reactions ?? [])
        current.set(row.id, row);
      // display_data を持つ投稿は、それだけを正とする (旧 Shape の古い行を混ぜない)。
      if (!messagesCollection.get(messageId)?.display_data)
        for (const row of legacyRows) if (row.message_id === messageId) current.set(row.id, row);
      for (const { row, removed } of optimisticReactionsFor(messagesCollection).changes()) {
        if (row.message_id !== messageId) continue;
        if (removed) current.delete(row.id);
        else current.set(row.id, row);
      }
      return [...current.values()].find(
        (row) => row.user_id === currentUserId && reactionKey(row.emoji) === key,
      );
    },
    [currentUserId, messagesCollection, legacyRows],
  );

  // 確定済みの display_data に、自分のリアクションがあるか (楽観変更は含めない)。
  const hasOwn = useCallback(
    (messageId: string, key: string) =>
      (messagesCollection.get(messageId)?.display_data?.reactions ?? []).some(
        (row) => row.user_id === currentUserId && reactionKey(row.emoji) === key,
      ),
    [messagesCollection, currentUserId],
  );

  const handleReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (
        !canReact ||
        !currentUserId ||
        isBlocked(messageId) ||
        !messagesCollection.get(messageId) ||
        messagesCollection.get(messageId)?.deleted_at
      ) {
        return;
      }
      const key = reactionKey(emoji);
      const pendingKey = `${messageId}:${key}`;
      if (pendingReactions.current.has(pendingKey)) {
        return;
      }
      pendingReactions.current.add(pendingKey);
      try {
        await executeWrite(async () => {
          const store = optimisticReactionsFor(messagesCollection);
          const own = ownReaction(messageId, key);
          // 楽観表示は REST と `messages` の同期が済むまで。確定後は display_data が引き継ぐ。
          if (own) {
            const release = store.remove(own);
            try {
              await reactionActions.remove(own, messagesCollection.utils);
              await waitUntilVisible(messagesCollection, () => !hasOwn(messageId, key));
            } finally {
              release();
            }
            return;
          }
          const row: MessageReactionRow = {
            id: crypto.randomUUID(),
            message_id: messageId,
            user_id: currentUserId,
            emoji,
            created_at: nowIso(),
          };
          const release = store.add(row);
          try {
            await reactionActions.add(row, messagesCollection.utils);
            await waitUntilVisible(messagesCollection, () =>
              (messagesCollection.get(messageId)?.display_data?.reactions ?? []).some(
                (reaction) =>
                  reaction.id === row.id ||
                  (reaction.user_id === row.user_id && reactionKey(reaction.emoji) === key),
              ),
            );
          } finally {
            release();
          }
        });
      } finally {
        pendingReactions.current.delete(pendingKey);
      }
    },
    [
      canReact,
      currentUserId,
      isBlocked,
      messagesCollection,
      reactionActions,
      executeWrite,
      ownReaction,
      hasOwn,
    ],
  );

  return {
    reactionGroups,
    kitchenCatalog,
    canReact,
    isLoading: legacy && reactionsQuery.isLoading,
    // 取得済みの行は `reactionGroups` から表示し続ける。ここでは取得失敗の通知だけを出す
    // （同期停止は isSyncError で別に扱い、行もエラー表示も変えない）。
    isError,
    reactionMessageId,
    openReactionPicker,
    closeReactionPicker,
    handleReaction,
  };
}
