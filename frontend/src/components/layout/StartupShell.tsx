import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import { useRouterState } from "@tanstack/react-router";
import { HashIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { isUuid } from "../../lib/api/path";
import type { AppConfig } from "../../lib/config";
import { DEFAULT_CONFIG } from "../../lib/config";
import { getCurrentUserStore } from "../../lib/currentUser";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import { SnapshotChannelList } from "../chat/SnapshotChannelList";
import {
  getChannelSnapshotCollection,
  normalizeChannelSnapshotRows,
  readChannelSnapshotTopics,
  resolveChannelSnapshotUserId,
  type ChannelSnapshotRow,
} from "../../lib/offline/channelSnapshot";
import { markStartup } from "../../lib/pwa/startup-marks";
import { CollapsibleSection } from "../ui/collapsible-section";
import { ShellSkeleton } from "./ShellSkeleton";

/**
 * 前回の参加チャンネル一覧の控えを、起動シェルのサイドバーに出す。
 * 控えは表示専用のヒントで、権限判定・書き込み・未読には使わない。
 * ユーザーが解決できない・控えが無い・壊れているときはスケルトンに戻す。
 */
function ChannelSnapshotSidebar({
  rows,
  topics,
  channelId,
  userId,
  apiBaseUrl,
}: {
  rows: ChannelSnapshotRow[];
  topics: ReturnType<typeof readChannelSnapshotTopics>;
  channelId: string | null;
  userId: string | null;
  apiBaseUrl: string;
}) {
  const { t } = useTranslation();
  // 同期後の `ChannelSidebar` と同じ並び・フォルダ分け・余白にする。
  return (
    <nav
      aria-label={t("channels.title")}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1"
    >
      <CollapsibleSection title={t("channels.title")} icon={<HashIcon />}>
        <div className="flex flex-col gap-0.5 px-2 pb-2">
          <SnapshotChannelList
            rows={rows}
            topics={topics}
            activeChannelId={channelId}
            userId={userId}
            apiBaseUrl={apiBaseUrl}
          />
        </div>
      </CollapsibleSection>
    </nav>
  );
}

/** ナビゲーションと枠を先に描画する。アカウントのデータは準備済みのシェルで表示する。 */
export function StartupShell({ config: configProp }: { config?: AppConfig } = {}) {
  const channelId = useRouterState({
    select: (state) => {
      for (const match of state.matches) {
        if ("channelId" in match.params && isUuid(match.params.channelId)) {
          return match.params.channelId;
        }
      }
      return null;
    },
  });
  useLayoutEffect(() => {
    markStartup("shell");
  }, []);

  // `loadingFallback` では OfflineProvider の外なので、設定は prop で受け取る。
  // AppShell の中では CollectionsProvider の設定を使う。どちらも無いときは
  // 控えを出さずにスケルトンへ戻すため、解決済みの既定設定だけを使う。
  const bundle = useOptionalCollections();
  const [fallbackConfig] = useState(() => DEFAULT_CONFIG);
  const config = configProp ?? bundle?.config ?? fallbackConfig;
  const store = getCurrentUserStore(config);
  const subscribe = useMemo(() => (listener: () => void) => store.subscribe(listener), [store]);
  const getState = useMemo(() => () => store.getState(), [store]);
  const userState = useSyncExternalStore(subscribe, getState, getState);
  const snapshotUserId = resolveChannelSnapshotUserId(userState);
  const collection = useMemo(
    () => (snapshotUserId ? getChannelSnapshotCollection(snapshotUserId) : null),
    [snapshotUserId],
  );
  // コレクションを直接読む（DbProvider の外でも同期が始まる）。
  const snapshotQuery = useLiveQuery(() => collection ?? undefined);
  const snapshotRows = useMemo(() => {
    if (!collection || snapshotQuery.isLoadingError || snapshotQuery.isCrashed) return [];
    return normalizeChannelSnapshotRows(snapshotQuery.data ?? []);
  }, [collection, snapshotQuery.data, snapshotQuery.isLoadingError, snapshotQuery.isCrashed]);
  const snapshotTopics = useMemo(
    () => (snapshotUserId ? readChannelSnapshotTopics(config.apiBaseUrl, snapshotUserId) : null),
    [config.apiBaseUrl, snapshotUserId],
  );

  return (
    <ShellSkeleton
      startup
      sidebar={
        snapshotRows.length > 0 ? (
          <ChannelSnapshotSidebar
            rows={snapshotRows}
            topics={snapshotTopics}
            channelId={channelId}
            userId={snapshotUserId}
            apiBaseUrl={config.apiBaseUrl}
          />
        ) : undefined
      }
    />
  );
}
