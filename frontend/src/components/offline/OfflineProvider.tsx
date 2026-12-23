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
  forgetOfflineViewer,
  markOfflineDeletionPending,
  rememberOfflineUserId,
  readLastOfflineUserId,
  resolveOfflineNamespace,
} from "../../lib/offline/identity";
import { useOnlineStatus } from "../../lib/offline/online";
// 最新ページの控えをログアウト時に書き直さないよう、名前空間の有効・無効を伝える。
import { blockFeedCache, enableFeedCache } from "../../lib/offline/feedCache";
import { clearPersistedPinCaches } from "../../hooks/usePinnedChannels";
import { clearChannelSnapshotCaches } from "../../lib/offline/channelSnapshot";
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
import { isShellOutdated } from "../../lib/pwa/shell-update";
import { setAppUpdateAvailable } from "../../lib/pwa/update-available";
import {
  canOpenCachedShell,
  canStartWithoutWorker,
  currentShellKey,
  prepareOfflineWorker,
  reloadIfShellUpdated,
  rememberWorkingShell,
} from "../../lib/pwa/worker-registration";
import { clearReadPositions, readPositionsNamespace } from "../../lib/offline/readPositions";
import { clearLegacyFrontendStorage } from "../../lib/offline/legacy-storage";
import { startAssetCaching } from "../../lib/pwa/cache-assets";
import { Button } from "../ui/button";
import { ShellSkeleton } from "../layout/ShellSkeleton";
import { forgetAttachmentImagesOfOtherAccount } from "../../lib/pwa/attachment-image-cache";

interface ReadyState {
  config: AppConfig;
  namespace: string;
  bundle: CollectionsBundle | null;
  persistenceStatus: OfflinePersistenceStatus;
  persistenceError: string | null;
}

async function prepareUpdatedShell() {
  await prepareOfflineWorker().catch(() => {});
  markStartup("swReady");
  const reloading = await reloadIfShellUpdated();
  markStartup("shellCheck");
  return reloading;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ユーザー単位の OPFS 永続化を初期化してから、その永続化を使う
 * Electric コレクションを子へ渡す。
 *
 * DB のオープンに失敗してもアプリは動かす（メモリのみにフォールバック）。
 * OIDC は同じセッションで確認済みのユーザーなら、保存済みの名前空間で起動する。
 * 初期化途中の再マウントで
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
  const {
    currentUserId,
    isLoading: currentUserLoading,
    isRestored,
  } = useSyncExternalStore(subscribe, getUserState, getUserState);
  const waitingForUser = Boolean(config.oidc && isOnline && !currentUserId && currentUserLoading);
  const retrySession = useCallback(() => userStore.retryVerification(), [userStore]);
  const [retryToken, setRetryToken] = useState(0);
  const [ready, setReady] = useState<ReadyState | null>(null);
  const pendingDeletion = useRef<Promise<void> | null>(null);
  /** 削除の再試行と添付画像のキャッシュの所有者の設定を済ませたアカウント（#945）。 */
  const startedNamespace = useRef<string | null>(null);
  const startupShell = useRef<Promise<"cached" | "first-visit" | "ready" | "reloading"> | null>(
    null,
  );
  /** バックグラウンドの SW 準備はタブ内で1回だけ行う。 */
  const shellPreparationStarted = useRef(false);
  /** 子要素を出せた名前空間。一度出した画面は自動再読み込みで壊さない。 */
  const shownNamespace = useRef<string | null>(null);

  // SW の準備や更新の確認で OPFS のオープンを止めない。準備は裏で行い、
  // 更新があれば `AppUpdateButton` で知らせる。旧シェルのアセットは
  // SW が退役キャッシュとして保持し、取得に失敗した場合は
  // `vite:preloadError` の自動リロードが拾う。
  useEffect(() => {
    startupShell.current ??= canOpenCachedShell().then(async (cached) => {
      if (cached) {
        markStartup("shellCheck");
        return "cached";
      }
      if (await canStartWithoutWorker()) {
        markStartup("shellCheck");
        return "first-visit";
      }
      markStartup("shellCheck");
      return "ready";
    });
  }, []);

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

  const canRestoreLegacy = !isOnline && userStore.canRestoreLegacyCache();
  const namespace =
    config.oidc && !currentUserId && !canRestoreLegacy
      ? "anonymous"
      : resolveOfflineNamespace({ devUserId: config.devUserId, currentUserId });
  const userUnavailable = Boolean(config.oidc && !waitingForUser && namespace === "anonymous");
  const sessionSync = isRestored ? (currentUserLoading ? "checking" : "error") : undefined;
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
      // 前回のログアウトの削除の再試行と、添付画像のキャッシュの所有者の設定（#945）は、このタブの
      // 初期化時とアカウントが変わったときだけ行う。同じアカウントで保存を再試行するときは、オフライン
      // DB の接続だけをやり直す（削除の再試行が別のタブのアカウントの画像キャッシュを消し、所有者を
      // 奪わないように）。所有者は削除の再試行を済ませてから置く（逆の順だと、再試行が印を消す）。
      if (startedNamespace.current !== namespace) {
        pendingDeletion.current ??= retryPendingOfflineDeletion().finally(() => {
          pendingDeletion.current = null;
        });
        await pendingDeletion.current;
        if (cancelled) return;
        startedNamespace.current = namespace;
        if (namespace !== "anonymous") void forgetAttachmentImagesOfOtherAccount(namespace);
      } else if (pendingDeletion.current) {
        await pendingDeletion.current;
      }
      const initialShell = startupShell.current;
      const shell = await initialShell;
      if (shell === "reloading" || cancelled) return;
      let shellKey = currentShellKey();
      try {
        const handle = await openOfflinePersistence(namespace).catch(async (error: unknown) => {
          // 最初のオープンに失敗した場合は、SW を準備してから1回だけ開き直す
          // （旧CSPでSQLiteのWasmが実行できないケースの自動復旧）。
          // すでに子要素を出した名前空間の手動再試行では、再読み込みを伴う
          // 復旧を行わず、入力中の内容を守る。
          if (
            cancelled ||
            error instanceof OfflinePersistenceUnavailableError ||
            shownNamespace.current === namespace
          ) {
            throw error;
          }
          startupShell.current = prepareUpdatedShell().then((reloading) =>
            reloading ? "reloading" : "ready",
          );
          if ((await startupShell.current) === "reloading" || cancelled) return null;
          shellKey = currentShellKey();
          return openOfflinePersistence(namespace);
        });
        if (!handle || cancelled) return;
        persistence = handle.persistence;
        persistenceStatus = "ready";
        rememberWorkingShell(shellKey);
      } catch (error) {
        if (cancelled) return;
        persistenceError = describeError(error);
        persistenceStatus =
          error instanceof OfflinePersistenceUnavailableError ? "unavailable" : "error";
      }
      if (
        (shell === "cached" || shell === "first-visit" || shell === "ready") &&
        startupShell.current === initialShell &&
        !shellPreparationStarted.current
      ) {
        // OPFS を開いた後に SW の準備をバックグラウンドで行う。
        shellPreparationStarted.current = true;
        startupShell.current = Promise.resolve("ready");
        void prepareOfflineWorker()
          .catch(() => {})
          .then(async () => {
            markStartup("swReady");
            // 本画面はもう出ている。裏で新しい版が見つかっても自動では
            // 再読み込みしない（入力中のフォームを消さない）。更新は
            // `AppUpdateButton` で知らせ、再読み込みは利用者が決める。
            // 自動再読み込みは、DBオープンに失敗したときの再試行（`prepareUpdatedShell`）だけ。
            if (await isShellOutdated()) {
              setAppUpdateAvailable(true);
              return;
            }
            // 初回訪問では制御がまだ無く OPFS を開いた時点では控えられなかったため、
            // ここで作業シェルを控えて2回目以降の起動を cached 経路に入れる。
            rememberWorkingShell(currentShellKey());
          });
      }
      markStartup("dbOpen");
      const bundle = collectionFactory?.(config, { persistence, namespace }) ?? null;
      if (!cancelled) {
        shownNamespace.current = namespace;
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
    clearPersistedPinCaches();
    // 起動シェルの表示専用控えも、メモリ上のコレクションごと消す（全ユーザー分）。
    clearChannelSnapshotCaches();
    forgetOfflineUserId(currentUserId);
    markOfflineDeletionPending(namespace);
    // ログアウトで添付画像のキャッシュは消えるので、次のログインでは同じアカウントでも置き直す。
    startedNamespace.current = null;
    // 画面が残っていても、予約済みの控えの保存が、消した DB を作り直さないようにする。
    blockFeedCache(namespace);
    clearChannelMeasurementCache();
    if (config.oidc) await forgetOfflineViewer(config, userId);
    await removeOfflineDatabase(namespace);
    clearPendingOfflineDeletion();
  }, [config, currentUserId, namespace]);

  const value = useMemo<OfflineContextValue>(
    () => ({
      isOnline,
      sessionSync,
      retrySession,
      persistenceStatus: active?.persistenceStatus ?? "loading",
      persistenceError: active?.persistenceError ?? null,
      namespace,
      retryPersistence,
      clearUserData,
    }),
    [active, clearUserData, isOnline, namespace, retryPersistence, retrySession, sessionSync],
  );

  // A restored OPFS bundle has new source objects with the same persistent
  // IDs. Scope query bindings to the bundle so they rebuild without remounting
  // the composer or changing the SQLite collection IDs.
  const queryClient = useMemo(() => new DbClient(), [active?.bundle]);

  if (userUnavailable) {
    if (renderStatus) return renderStatus("error", retrySession);
    return (
      <div role="alert" className="flex h-dvh flex-col items-center justify-center gap-3 p-6">
        <p>{t("offline.userErrorTitle")}</p>
        <Button onClick={retrySession}>{t("offline.retry")}</Button>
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
