import { DbClient, DbProvider } from "@tanstack/react-db";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { useTranslation } from "react-i18next";

import type { AppConfig } from "../../lib/config";
import { getCurrentUserStore } from "../../lib/currentUser";
import { getCollections, type CollectionsBundle } from "../../lib/electric/collections";
import { CollectionsProvider } from "../../lib/electric/collections-context";
import {
  clearPendingOfflineDeletion,
  forgetOfflineUserId,
  markOfflineDeletionPending,
  rememberOfflineUserId,
  readLastOfflineUserId,
  resolveOfflineNamespace,
} from "../../lib/offline/identity";
import { useOnlineStatus } from "../../lib/offline/online";
// 最新ページの控えをログアウト時に書き直さないよう、名前空間の有効・無効を伝える。
import { blockFeedCache, enableFeedCache } from "../../lib/offline/feedCache";
import { clearChannelMeasurementCache } from "../chat/messages/messageScroll";
import {
  OfflineContext,
  type OfflineContextValue,
  type OfflinePersistenceStatus,
} from "../../lib/offline/offline-context";
import {
  OfflinePersistenceUnavailableError,
  openOfflinePersistence,
  removeOfflineDatabase,
  retryPendingOfflineDeletion,
} from "../../lib/offline/persistence";
import { markStartup } from "../../lib/pwa/startup-marks";
import { prepareOfflineWorker, reloadIfShellUpdated } from "../../lib/pwa/worker-registration";
import { clearReadPositions, readPositionsNamespace } from "../../lib/offline/readPositions";
import { clearLegacyFrontendStorage } from "../../lib/offline/legacy-storage";
import { startAssetCaching } from "../../lib/pwa/cache-assets";
import { Button } from "../ui/button";
import { ShellSkeleton } from "../layout/ShellSkeleton";

interface ReadyState {
  config: AppConfig;
  namespace: string;
  bundle: CollectionsBundle | null;
  persistenceStatus: OfflinePersistenceStatus;
  persistenceError: string | null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ユーザー単位の OPFS 永続化を初期化してから、その永続化を使う
 * Electric コレクションを子へ渡す。
 *
 * DB のオープンに失敗してもアプリは動かす（メモリのみにフォールバック）。
 * オンラインの OIDC 起動は現在ユーザーの解決を待ってから名前空間を選ぶ。
 * オフラインは保存済みの名前空間で起動する。初期化途中の再マウントで
 * 入力中のフォームを消さず、別ユーザーのキャッシュも混ぜない。
 */
export function OfflineProvider({
  config,
  children,
  collectionFactory = getCollections,
  renderStatus,
  loadingFallback = <ShellSkeleton />,
}: {
  config: AppConfig;
  children: ReactNode;
  collectionFactory?: typeof getCollections | null;
  loadingFallback?: ReactNode;
  renderStatus?: (phase: "loading" | "error", retry: () => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const isOnline = useOnlineStatus();
  const userStore = getCurrentUserStore(config);
  const subscribe = useCallback(
    (listener: () => void) => userStore.subscribe(listener),
    [userStore],
  );
  const getUserState = useCallback(() => userStore.getState(), [userStore]);
  const { currentUserId, isLoading: currentUserLoading } = useSyncExternalStore(
    subscribe,
    getUserState,
    getUserState,
  );
  // オフラインのキャッシュ表示は /me の完了に依存させない。
  const waitingForUser = Boolean(config.oidc && isOnline && currentUserLoading);
  const [retryToken, setRetryToken] = useState(0);
  const [ready, setReady] = useState<ReadyState | null>(null);
  const preparingWorker = useRef<Promise<void> | null>(null);
  const pendingDeletion = useRef<Promise<void> | null>(null);
  const startupShellCheck = useRef<Promise<boolean> | null>(null);

  // 静的アセットの準備はユーザー確認と並行する。DBを開く前には完了を待つ。
  useEffect(() => {
    preparingWorker.current = prepareOfflineWorker()
      .catch(() => {})
      .then(() => markStartup("swReady"));
  }, [retryToken]);

  useEffect(() => {
    void userStore.ensureLoaded();
  }, [userStore, isOnline]);

  // 初回ロード時に Service Worker が制御していなかった assets（フォントや
  // 動的 import の OPFS worker など）も、後から SW のキャッシュへ送る。
  useEffect(startAssetCaching, []);

  // OPFS 接続は pagehide で閉じられる。bfcache から復元された場合は
  // 古い接続を使い続けず、アプリを読み直して新しい接続を作る。
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  useEffect(() => {
    if (currentUserId) {
      rememberOfflineUserId(currentUserId);
    }
  }, [currentUserId]);

  const namespace = resolveOfflineNamespace({ devUserId: config.devUserId, currentUserId });
  // OIDC はオンラインなら本人の確認を必須にし、オフラインでも匿名のデータは開かない。
  const userUnavailable = Boolean(
    config.oidc && !waitingForUser && (isOnline ? !currentUserId : namespace === "anonymous"),
  );
  const canUseCollections = !waitingForUser && !userUnavailable;
  const active =
    canUseCollections && ready?.config === config && ready.namespace === namespace ? ready : null;

  useEffect(() => {
    if (canUseCollections) enableFeedCache(namespace);
  }, [canUseCollections, namespace]);

  useEffect(() => {
    let cancelled = false;
    // 同じユーザーの保存再試行中は、入力を含むデータ画面をマウントしたままにする。
    setReady((previous) =>
      canUseCollections && previous?.config === config && previous.namespace === namespace
        ? previous
        : null,
    );
    if (!canUseCollections) return;

    void (async () => {
      let persistence = null;
      let persistenceStatus: OfflinePersistenceStatus = "unavailable";
      let persistenceError: string | null = null;
      pendingDeletion.current ??= retryPendingOfflineDeletion().finally(() => {
        pendingDeletion.current = null;
      });
      await pendingDeletion.current;
      // The Worker response may still be cached with the previous deployment's CSP.
      // The static shell can render while this runs. SQLite still needs the updated SW.
      await preparingWorker.current;
      if (cancelled) return;
      // Check once per startup; a later retry/user change must not reload an active form.
      startupShellCheck.current ??= reloadIfShellUpdated().then((reloading) => {
        markStartup("shellCheck");
        return reloading;
      });
      if ((await startupShellCheck.current) || cancelled) return;
      try {
        const handle = await openOfflinePersistence(namespace);
        if (cancelled) return;
        persistence = handle.persistence;
        persistenceStatus = "ready";
      } catch (error) {
        if (cancelled) return;
        persistenceError = describeError(error);
        persistenceStatus =
          error instanceof OfflinePersistenceUnavailableError ? "unavailable" : "error";
      }
      markStartup("dbOpen");
      const bundle = collectionFactory?.(config, { persistence, namespace }) ?? null;
      if (!cancelled) {
        markStartup("collectionsReady");
        setReady({ config, namespace, bundle, persistenceStatus, persistenceError });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canUseCollections, collectionFactory, config, namespace, retryToken]);

  const retryPersistence = useCallback(() => setRetryToken((token) => token + 1), []);
  const clearUserData = useCallback(async () => {
    // 削除に失敗しても、次のオフライン起動が前のユーザーの DB を選ばないよう
    // 先に lastUser を消す。未完了の削除は次の起動で再試行する。
    const userId = config.devUserId || currentUserId || readLastOfflineUserId();
    if (userId) clearReadPositions(readPositionsNamespace(config, userId));
    clearLegacyFrontendStorage(userId);
    forgetOfflineUserId(currentUserId);
    markOfflineDeletionPending(namespace);
    // 画面が残っていても、予約済みの控えの保存が、消した DB を作り直さないようにする。
    blockFeedCache(namespace);
    clearChannelMeasurementCache();
    await removeOfflineDatabase(namespace);
    clearPendingOfflineDeletion();
  }, [config, currentUserId, namespace]);

  const value = useMemo<OfflineContextValue>(
    () => ({
      isOnline,
      persistenceStatus: active?.persistenceStatus ?? "loading",
      persistenceError: active?.persistenceError ?? null,
      namespace,
      retryPersistence,
      clearUserData,
    }),
    [active, clearUserData, isOnline, namespace, retryPersistence],
  );

  // A restored OPFS bundle has new source objects with the same persistent
  // IDs. Scope query bindings to the bundle so they rebuild without remounting
  // the composer or changing the SQLite collection IDs.
  const queryClient = useMemo(() => new DbClient(), [active?.bundle]);

  if (userUnavailable) {
    if (renderStatus)
      return renderStatus("error", () => {
        void userStore.ensureLoaded();
      });
    return (
      <div role="alert" className="flex h-dvh flex-col items-center justify-center gap-3 p-6">
        <p>{t("offline.userErrorTitle")}</p>
        <Button onClick={() => void userStore.ensureLoaded()}>{t("offline.retry")}</Button>
      </div>
    );
  }

  if (!active) {
    return renderStatus?.("loading", retryPersistence) ?? loadingFallback;
  }

  return (
    <OfflineContext.Provider key={namespace} value={value}>
      {active.bundle ? (
        <DbProvider client={queryClient}>
          <CollectionsProvider value={active.bundle}>{children}</CollectionsProvider>
        </DbProvider>
      ) : (
        children
      )}
    </OfflineContext.Provider>
  );
}
