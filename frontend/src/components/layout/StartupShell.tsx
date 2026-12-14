import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import { Link, useRouterState } from "@tanstack/react-router";
import { ChevronRightIcon, HashIcon, LockIcon, LockKeyholeIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { isUuid } from "../../lib/api/path";
import type { AppConfig } from "../../lib/config";
import { DEFAULT_CONFIG } from "../../lib/config";
import { getCurrentUserStore } from "../../lib/currentUser";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import {
  getChannelSnapshotCollection,
  normalizeChannelSnapshotRows,
  resolveChannelSnapshotUserId,
  type ChannelSnapshotRow,
} from "../../lib/offline/channelSnapshot";
import { markStartup } from "../../lib/pwa/startup-marks";
import { sidebarItemClassName } from "../ui/sidebar-row-styles";
import { ShellSkeleton } from "./ShellSkeleton";

/**
 * 前回の参加チャンネル一覧の控えを、起動シェルのサイドバーに出す。
 * 控えは表示専用のヒントで、権限判定・書き込み・未読には使わない。
 * ユーザーが解決できない・控えが無い・壊れているときはスケルトンに戻す。
 */
function ChannelSnapshotSidebar({
  rows,
  channelId,
}: {
  rows: ChannelSnapshotRow[];
  channelId: string | null;
}) {
  const { t } = useTranslation();
  // 同期後の `ChannelSidebar` と同じ並び・余白にする（見出しは
  // `CollapsibleSection` の節ボタン、行は通常一覧と同じ余白と間隔）。
  return (
    <nav
      aria-label={t("channels.title")}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1"
    >
      <div className="flex items-center gap-1 px-2">
        <h2 className="min-w-0 flex-1">
          <span className="flex min-h-9 w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-left text-xs font-semibold text-muted-foreground">
            <ChevronRightIcon className="size-3 shrink-0 rotate-90" aria-hidden="true" />
            <span
              aria-hidden="true"
              className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-4"
            >
              <HashIcon />
            </span>
            <span className="truncate">{t("channels.title")}</span>
          </span>
        </h2>
      </div>
      <ul className="flex flex-col gap-0.5 px-2 pb-2">
        {rows.map((row) => {
          const active = channelId === row.channel_id;
          return (
            <li key={row.channel_id}>
              <Link
                to="/channels/$channelId"
                params={{ channelId: row.channel_id }}
                aria-current={active ? "page" : undefined}
                className={sidebarItemClassName(active, false)}
              >
                {row.encrypted ? (
                  <span role="img" aria-label={t("e2ee.badge")} title={t("e2ee.badge")}>
                    <LockKeyholeIcon className="size-4 shrink-0" aria-hidden="true" />
                  </span>
                ) : row.is_private ? (
                  <LockIcon className="size-4 shrink-0" aria-hidden="true" />
                ) : (
                  <HashIcon className="size-4 shrink-0 opacity-60" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{row.channel_name}</span>
                {row.is_nsfw ? (
                  <span className="shrink-0 text-xs text-muted-foreground">NSFW</span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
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

  return (
    <ShellSkeleton
      startup
      sidebar={
        snapshotRows.length > 0 ? (
          <ChannelSnapshotSidebar rows={snapshotRows} channelId={channelId} />
        ) : undefined
      }
    />
  );
}
