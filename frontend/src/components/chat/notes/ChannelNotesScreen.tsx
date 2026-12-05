import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useBlocker } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpDownIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { getAuthSessionGeneration, subscribeAuthSessionEnded } from "../../../lib/auth";
import {
  beginNotesCreateAttempt,
  getNotesCreateGuardState,
  isNotesCreatePending,
  settleNotesCreateAttempt,
  subscribeNotesCreateBlocked,
  type NotesCreateSettleOutcome,
} from "../../../lib/notesCreateGuard";
import {
  activeNotesCursor,
  channelNoteTitle,
  createChannelNotesApi,
  deletedNotesCursor,
  formatRestoreDeadline,
  isUnknownCreateOutcome,
  moveNote,
  NOTES_PAGE_SIZE,
  NoteUpdateTimeoutError,
  validateNoteDraft,
  type ChannelNote,
  type ChannelNoteSummary,
  type DeletedChannelNote,
  type DeletedChannelNoteSummary,
  type NoteValidationError,
} from "../../../lib/api/channelNotes";
import { createConfiguredApiClient } from "../../../lib/api/client";
import { useCollections } from "../../../lib/electric/collections-context";
import { useMediaQuery } from "../../layout/useMediaQuery";
import { ConfirmActionDialog } from "../../ui/confirm-action-dialog";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { MfmContent } from "../messages/MfmContent";
import { fetchAllActiveNotePages } from "./activeNotePages";

/** 並べ替え画面の行だけをドラッグ元として識別する。外部のドロップは受け付けない。 */
const REORDER_DRAG_TYPE = "application/x-zoo-channel-note-reorder";

type LoadStatus = "loading" | "ready" | "error" | "unavailable";

/**
 * 動的なエラー・案内は `notes.` の下の接尾辞として持ち、描画時に
 * `t(\`notes.${suffix}\`)` の静的接頭辞で引く。x18n の dynamic-key 検査を
 * 弱めず、TypeScript でも実在するキーだけを許可する。
 */
type NoteErrorSuffix =
  | "loadError"
  | "deletedLoadError"
  | "deletedMembersOnly"
  | "error.unavailable"
  | "error.notFound"
  | "error.forbidden"
  | "saveFailed"
  | "saveUnknown"
  | "limit"
  | "conflict"
  | "notFoundUnconfirmed"
  | "writePermissionLost"
  | "deleteConflict"
  | "deleteFailed"
  | "reorderConflict"
  | "reorderLoadError"
  | "reorderSaveFailed";

type NoteNoticeSuffix =
  | "saved"
  | "error.forbidden"
  | "loadMoreConflict"
  | "createUnknown"
  | "createUnknownChecking"
  | "createUnknownRefreshFailed"
  | "deletedNotice"
  | "deleteConflict"
  | "notFoundUnconfirmed"
  | "restored"
  | "restoreUnavailable"
  | "restoreLimit"
  | "restoreFailed"
  | "reorderNeedTwo"
  | "reorderConflict"
  | "reorderLoadError"
  | "reorderSaved"
  | "reorderWritePermissionLost"
  | "readPermissionLost"
  | "writePermissionLost"
  | "copied"
  | "copyFailed";

interface ListState<T> {
  status: LoadStatus;
  items: T[];
  error: NoteErrorSuffix | null;
  hasMore: boolean;
  loadingMore: boolean;
  loadingMoreError: NoteErrorSuffix | null;
}

function emptyList<T>(): ListState<T> {
  return {
    status: "loading",
    items: [],
    error: null,
    hasMore: false,
    loadingMore: false,
    loadingMoreError: null,
  };
}

type Selection = { kind: "active"; id: string } | { kind: "deleted"; id: string } | null;

interface DetailState {
  status: "loading" | "ready" | "error" | "unavailable" | "notFound";
  note: ChannelNote | null;
  deletedNote: DeletedChannelNote | null;
  error: NoteErrorSuffix | null;
}

interface EditorState {
  mode: "new" | "edit";
  title: string;
  content: string;
  baseTitle: string;
  baseContent: string;
  baseVersion: number | null;
  saving: boolean;
  error: NoteErrorSuffix | null;
  validation: NoteValidationError | null;
  /**
   * 作成結果が不明なときの確認状態。`checking` は一覧を取得中、`ready` は確認済みで
   * 明示的な再送ができる、`error` は一覧を取得できず再送を保留している。
   */
  unknownCreate: null | "checking" | "ready" | "error";
  conflictLatest: ChannelNote | null;
  /**
   * 409 の後に最新版を取得できなかった状態。`error` は取得失敗（下書きは保持）、
   * `loading` は利用者が開始した再取得の進行中。null は取得不要または成功。
   */
  conflictLatestFetch: null | "loading" | "error";
  /** 削除されたかの確認が進行中。下書きは残し、保存系の操作だけを止める。 */
  deletedConfirmPending: boolean;
  /** 編集中に削除されたと確認できたノート。新規ノートとして保存できる。 */
  deletedSource: ChannelNote | null;
  writeLost: boolean;
  /**
   * 書き込み拒否の後に一覧の再確認へ成功したか。一覧を読めても書き込めるとは
   * 限らないため、これだけで writeLost は解除せず、利用者の明示操作の前提にする。
   */
  writeRecoveryReady: boolean;
}

interface Notice {
  tone: "info" | "error";
  key: NoteNoticeSuffix;
}

/**
 * 未確定の作成 POST の所在。一覧の 403/404 で表示を捨てた後も、同じスコープで
 * この POST が完了するまでは新しい作成を始めない。完了時に finally で消えるため、
 * 残っている間は必ず応答待ちだが、別スコープへ pending は引き継がない。
 */
interface CreateAttempt {
  /** 開始時のアカウント・チャンネル。 */
  scope: string;
}

interface ReorderState {
  items: ChannelNoteSummary[];
  expectedIds: string[];
  /** PATCH の送信中。送信中は画面を破棄できない。 */
  saving: boolean;
  /** 保存の 409 後に最新順を取得中。破棄はできるが、移動と保存はできない。 */
  reloading: boolean;
  /** 409 後の最新順取得に失敗した。再取得が成功するまで保存できない。 */
  needsReload: boolean;
  error: NoteErrorSuffix | null;
}

function apiStatus(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = Number((error as { status: unknown }).status);
    return Number.isFinite(status) ? status : null;
  }
  return null;
}

function hasReorderDragType(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes(REORDER_DRAG_TYPE);
}

function listErrorKey(error: unknown, deleted: boolean): NoteErrorSuffix {
  const status = apiStatus(error);
  if (status === 403 || status === 404) {
    return deleted ? "deletedMembersOnly" : "error.unavailable";
  }
  return deleted ? "deletedLoadError" : "loadError";
}

function detailErrorKey(error: unknown): { status: DetailState["status"]; key: NoteErrorSuffix } {
  const status = apiStatus(error);
  if (status === 403 || status === 404) {
    return { status: status === 404 ? "notFound" : "unavailable", key: "error.unavailable" };
  }
  return { status: "error", key: "loadError" };
}

function isDirty(editor: EditorState | null): boolean {
  return (
    !!editor &&
    (editor.title !== editor.baseTitle ||
      editor.content !== editor.baseContent ||
      editor.deletedSource !== null)
  );
}

function reorderHasChanges(reorder: ReorderState | null): boolean {
  return (
    !!reorder &&
    (reorder.items.length !== reorder.expectedIds.length ||
      reorder.items.some((note, index) => note.id !== reorder.expectedIds[index]))
  );
}

function summaryTitle(t: TFunction, title: string): string {
  return channelNoteTitle(title, t("notes.untitled"));
}

/**
 * チャンネルノートの画面。PC では一覧と本文を並べ、狭い画面では一覧から本文へ
 * 切り替える。REST の一覧は概要だけをページ取得し、本文は選択したノートだけを読む。
 */
export function ChannelNotesScreen({
  channelId,
  currentUserId,
  canRead,
  canWrite,
  isMember,
  isArchived,
  initialCreateBlocked = false,
  onCreateBlockedChange,
  onDirtyChange,
  onBusyChange,
}: {
  channelId: string;
  currentUserId: string | null;
  canRead: boolean;
  canWrite: boolean;
  isMember: boolean;
  isArchived: boolean;
  /** タブ移動前の未確定作成など、全ページ確認が終わるまで新規作成を止める。 */
  initialCreateBlocked?: boolean;
  /**
   * 確認義務の開始・解除を、子の寿命から独立した親へ伝える。解除時は、義務が
   * 発生した後に始めた全ページ確認の revision を渡し、古い結果で解除させない。
   */
  onCreateBlockedChange?: (blocked: boolean, verificationRevision?: number) => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** 保存・並べ替え保存の進行中。親のタブ移動などを止める。 */
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const { config } = useCollections();
  const api = useMemo(() => createChannelNotesApi(createConfiguredApiClient(config)), [config]);
  const wide = useMediaQuery("(min-width: 640px)");
  const sessionKey = `${currentUserId ?? ""}:${channelId}`;
  // 作成 POST の所有権と確認義務は、この子の寿命ではなく共有ストアが持つ。
  // 子が外れても、同じ認証セッション・アカウント・チャンネルで応答を待ち続ける。
  const createAccountId = currentUserId ?? "";
  const createAuthGeneration = getAuthSessionGeneration();
  const createGuardState = useSyncExternalStore(
    subscribeNotesCreateBlocked,
    () => getNotesCreateGuardState(createAccountId, channelId),
    () => getNotesCreateGuardState(createAccountId, channelId),
  );
  const createGuardScope = `${sessionKey}\u0000${createAuthGeneration}`;
  /** この画面が最後に開始した、完了後の全ページ確認の revision。 */
  const checkedCreateRevision = useRef({
    scope: createGuardScope,
    revision: createGuardState.verificationRevision,
  });
  if (checkedCreateRevision.current.scope !== createGuardScope) {
    checkedCreateRevision.current = {
      scope: createGuardScope,
      revision: createGuardState.verificationRevision,
    };
  }
  /** 画面が最後に観測した、同じ scope の POST 応答待ち。 */
  const previousCreatePending = useRef(createGuardState.pending);

  const [active, setActive] = useState<ListState<ChannelNoteSummary>>(emptyList);
  const [deleted, setDeleted] = useState<ListState<DeletedChannelNoteSummary>>(emptyList);
  const [deletedOpen, setDeletedOpen] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reorder, setReorder] = useState<ReorderState | null>(null);
  const [reorderLoading, setReorderLoading] = useState(false);
  const [checkingListWithDraft, setCheckingListWithDraft] = useState(false);
  /**
   * 作成結果が不明な間、一覧の候補を下書きを保持したまま読み取り専用で
   * 表示している。true の間は editor を隠し、候補の詳細だけを出す。
   */
  const [previewingCandidate, setPreviewingCandidate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    title: string;
    version: number;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** DELETE 409 後の最新本文取得中。削除の送信はロックしないが、旧版の再削除は止める。 */
  const [deleteRefreshing, setDeleteRefreshing] = useState(false);
  const [deleteError, setDeleteError] = useState<NoteErrorSuffix | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [createBlocked, setCreateBlocked] = useState(initialCreateBlocked);
  const [listReadDenied, setListReadDenied] = useState(false);

  const activeRef = useRef(active);
  activeRef.current = active;
  const deletedRef = useRef(deleted);
  deletedRef.current = deleted;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const reorderRef = useRef(reorder);
  reorderRef.current = reorder;
  const canReadRef = useRef(canRead);
  canReadRef.current = canRead;
  const canWriteRef = useRef(canWrite);
  canWriteRef.current = canWrite;
  const deletedOpenRef = useRef(deletedOpen);
  deletedOpenRef.current = deletedOpen;
  const isMemberRef = useRef(isMember);
  isMemberRef.current = isMember;
  const readLostRef = useRef(false);
  const sessionRef = useRef(sessionKey);
  const sessionEpoch = useRef(0);
  const activeRequest = useRef(0);
  const deletedRequest = useRef(0);
  const detailRequest = useRef(0);
  /** 削除済み ⇔ 有効の表示切り替え回数。復元中の画面切り替えを検出する。 */
  const viewGeneration = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const activeRefreshPending = useRef(false);
  const deletedRefreshPending = useRef(false);
  const detailRefreshPending = useRef(false);
  const deletedController = useRef<AbortController | null>(null);
  const detailController = useRef<AbortController | null>(null);
  const deletedConfirmController = useRef<AbortController | null>(null);
  const reorderController = useRef<AbortController | null>(null);
  const reorderRequest = useRef(0);
  const dragIndex = useRef<number | null>(null);
  const saveInFlight = useRef(false);
  /** 編集セッションの所有権。編集の開始・終了ごとに進める。 */
  const editorSession = useRef(0);
  /** 最新版の再取得ごとの所有権。遅れて届いた古い応答を新しい試行へ適用しない。 */
  const conflictLatestRetryRequest = useRef(0);
  const conflictLatestRetryController = useRef<AbortController | null>(null);
  /** 削除確認ごとの所有権。同じ編集セッションでの重複確認も区別する。 */
  const deletedConfirmRequest = useRef(0);
  const createAttempt = useRef<CreateAttempt | null>(null);
  const createBlockedRef = useRef(initialCreateBlocked);
  const listReadDeniedRef = useRef(false);
  const deleteInFlight = useRef(false);
  const deleteRefreshInFlight = useRef(false);
  const restoreInFlight = useRef(false);
  const reorderStartInFlight = useRef(false);
  const reorderSaveInFlight = useRef(false);
  const [reorderSaving, setReorderSaving] = useState(false);
  const reorderSaveRequest = useRef(0);
  const navigationGuardRef = useRef(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onCreateBlockedChangeRef = useRef(onCreateBlockedChange);
  onCreateBlockedChangeRef.current = onCreateBlockedChange;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  const abortRequests = useCallback(() => {
    activeRefreshPending.current = false;
    deletedRefreshPending.current = false;
    detailRefreshPending.current = false;
    activeController.current?.abort();
    deletedController.current?.abort();
    detailController.current?.abort();
    deletedConfirmController.current?.abort();
    conflictLatestRetryController.current?.abort();
    reorderController.current?.abort();
    activeController.current = null;
    deletedController.current = null;
    detailController.current = null;
    deletedConfirmController.current = null;
    conflictLatestRetryController.current = null;
    reorderController.current = null;
  }, []);

  /**
   * 並べ替え画面を閉じる。進行中の準備・保存・競合後の再取得は要求番号で無効にし、
   * 閉じた後に遅れて届いた応答が画面を開き直さないようにする。
   */
  const closeReorder = useCallback(() => {
    reorderRequest.current += 1;
    reorderController.current?.abort();
    reorderController.current = null;
    // 破棄した並べ替えの finally が、後から始まった並べ替えのロックを
    // 消してしまわないよう、開始ロックはここで解放する。保存 PATCH の
    // 進行中フラグは、応答が返るまで画面遷移ガードのために残す。
    reorderStartInFlight.current = false;
    dragIndex.current = null;
    setReorderLoading(false);
    setReorder(null);
  }, []);

  /**
   * state と ref を同時に更新する。一覧の確認は `editorRef` を同期的に読むため、
   * `setEditor` の反映を待たずに `unknownCreate` を観測できるようにする。
   * 関数を渡した場合は、同じバッチで予約済みの editor 更新を stale な複製で
   * 消さないよう、最新の state へ必要な field だけを合成する。
   */
  const setEditorSync = useCallback(
    (next: EditorState | null | ((previous: EditorState | null) => EditorState | null)) => {
      if (typeof next === "function") {
        editorRef.current = next(editorRef.current);
        setEditor(next);
        return;
      }
      editorRef.current = next;
      setEditor(next);
    },
    [],
  );

  /**
   * 編集セッションの寿命を区切る。その編集に属する最新版再取得と削除確認を
   * 中断し、遅れて届いた応答が次の編集へ適用されないようにする。
   * 入力や取得状態の更新だけでは呼ばない。
   */
  const invalidateEditorSession = useCallback(() => {
    editorSession.current += 1;
    conflictLatestRetryRequest.current += 1;
    deletedConfirmRequest.current += 1;
    conflictLatestRetryController.current?.abort();
    conflictLatestRetryController.current = null;
    deletedConfirmController.current?.abort();
    deletedConfirmController.current = null;
  }, []);

  /** 編集中の下書きと、その編集に属する要求を閉じる。 */
  const closeEditor = useCallback(() => {
    invalidateEditorSession();
    setEditorSync(null);
  }, [invalidateEditorSession, setEditorSync]);

  /**
   * 書き込み拒否の後に一覧を取得できたことだけを記録する。閲覧の成功は書き込み
   * 権限の根拠にしないため、writeLost は解除せず、利用者の明示操作を待つ。
   */
  const markWriteRecoveryReady = useCallback(() => {
    setEditorSync((previous) => {
      if (!previous?.writeLost || previous.writeRecoveryReady) return previous;
      return { ...previous, writeRecoveryReady: true };
    });
  }, [setEditorSync]);

  /** 作成の再開可否はイベント内の同期的な判定にも使うため、ref と state を揃える。 */
  const updateCreateBlocked = useCallback((blocked: boolean, verificationRevision?: number) => {
    createBlockedRef.current = blocked;
    setCreateBlocked(blocked);
    // 子が外れても確認義務を失わないよう、アカウント・チャンネル単位の親へ伝える。
    onCreateBlockedChangeRef.current?.(blocked, verificationRevision);
  }, []);

  const updateListReadDenied = useCallback((denied: boolean) => {
    listReadDeniedRef.current = denied;
    setListReadDenied(denied);
  }, []);

  const clearDrafts = useCallback(() => {
    setSelection(null);
    setDetail(null);
    closeEditor();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    closeReorder();
    setDeleteTarget(null);
    setDeleteError(null);
    setRestoringId(null);
    setNotice(null);
    detailRequest.current += 1;
    detailController.current?.abort();
  }, [closeEditor, closeReorder]);

  const resetSession = useCallback(
    (
      nextNotice: Notice | null = null,
      activeError: NoteErrorSuffix | null = null,
      keepCreateGuard = false,
    ) => {
      // 表示失効では進行中の作成と、まだ終わっていない一覧確認を引き継ぐ。
      // アカウント・チャンネル切替やログアウトでは引き継がない。
      const pendingCreate = createAttempt.current;
      const unknownCreate = editorRef.current?.unknownCreate;
      if (!keepCreateGuard) {
        createAttempt.current = null;
        updateCreateBlocked(false);
      } else if (
        pendingCreate?.scope === sessionRef.current ||
        isNotesCreatePending(createAccountId, channelId) ||
        unknownCreate === "checking" ||
        unknownCreate === "error"
      ) {
        updateCreateBlocked(true);
      }
      sessionEpoch.current += 1;
      activeRequest.current += 1;
      deletedRequest.current += 1;
      detailRequest.current += 1;
      viewGeneration.current += 1;
      navigationGuardRef.current = false;
      saveInFlight.current = false;
      deleteInFlight.current = false;
      deleteRefreshInFlight.current = false;
      setDeleteRefreshing(false);
      restoreInFlight.current = false;
      reorderStartInFlight.current = false;
      reorderSaveInFlight.current = false;
      reorderSaveRequest.current += 1;
      reorderRequest.current += 1;
      setReorderSaving(false);
      abortRequests();
      // 一覧の閲覧拒否で失効した間は、次の再取得が成功するまで新規作成を止める。
      updateListReadDenied(activeError === "error.unavailable");
      // 一覧の拒否を案内する場合は、空の一覧ではなくエラー表示を残す。
      setActive(
        activeError
          ? {
              status: "error",
              items: [],
              error: activeError,
              hasMore: false,
              loadingMore: false,
              loadingMoreError: null,
            }
          : emptyList(),
      );
      setDeleted(emptyList());
      setDeletedOpen(false);
      setReorderLoading(false);
      setDeleting(false);
      clearDrafts();
      setNotice(nextNotice);
    },
    [
      abortRequests,
      channelId,
      clearDrafts,
      createAccountId,
      updateCreateBlocked,
      updateListReadDenied,
    ],
  );

  // アカウント・チャンネルが変わったら、進行中の応答を捨てて本文と下書きを消す。
  useEffect(() => {
    if (sessionRef.current === sessionKey) return;
    sessionRef.current = sessionKey;
    resetSession();
  }, [resetSession, sessionKey]);

  useEffect(() => {
    return subscribeAuthSessionEnded((reason) => {
      if (reason === "logout" || reason === "reset") {
        // 新しい認証セッションの revision は 0 から始まる。古い画面の確認済み
        // revision を引き継がず、次の描画で現在の scope から取り直す。
        checkedCreateRevision.current = { scope: "", revision: 0 };
        resetSession();
      }
    });
  }, [resetSession]);

  useEffect(() => {
    onDirtyChange?.(isDirty(editor) || reorderHasChanges(reorder));
  }, [editor, onDirtyChange, reorder]);

  // タブ移動でノート画面が外れた後も、親に下書き・保存中の印を残さない。
  // コールバックの識別子が変わっても解除は 1 回だけ行う。
  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
      onBusyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    navigationGuardRef.current =
      isDirty(editor) || reorderHasChanges(reorder) || Boolean(editor?.saving || reorderSaving);
    onBusyChange?.(Boolean(editor?.saving || reorderSaving));
  }, [editor, onBusyChange, reorder, reorderSaving]);

  useEffect(() => {
    return () => {
      sessionEpoch.current += 1;
      // 画面が閉じても開始済みの POST は中断しない。所有権は共有ストアに残し、
      // POST の finally が自分の token だけを完了させる。ここでは一覧・本文の
      // 取得だけを止める。
      abortRequests();
    };
  }, [abortRequests]);

  const isCurrent = (epoch: number) => epoch === sessionEpoch.current;

  /**
   * 一覧取得の 403/404 は、どの経路でも loadActive と同じ境界で表示・本文・下書きを
   * 失効させる。作成結果の確認義務は resetSession に引き継ぐが、作成 POST 自体が
   * 確定で拒否された場合は未確定の作成ではないため引き継がない。
   */
  const resetForListDenial = useCallback(
    (error: unknown, keepCreateGuard = true): boolean => {
      const status = apiStatus(error);
      if (status !== 403 && status !== 404) return false;
      resetSession(null, listErrorKey(error, false), keepCreateGuard);
      return true;
    },
    [resetSession],
  );

  const loadActive = useCallback(
    async (
      mode: "reset" | "more",
      attempt = 0,
      onReadyNotice?: NoteNoticeSuffix,
      forceAllPages = false,
    ): Promise<void> => {
      if (!canReadRef.current) return;
      // 新規ノートは末尾（MAX(position) + 1）に入るため、既存が 50 件以上あると
      // 先頭ページだけでは作成結果を確認できない。確認中は全ページを取得する。
      // 再送可能（ready）の後も、一覧を取り直すときは同じ範囲を確認して
      // 末尾のノートを一覧から消さない。
      const currentEditor = editorRef.current;
      const confirmingUnknownCreate = mode === "reset" && Boolean(currentEditor?.unknownCreate);
      // 一覧の拒否で作成を止めている間も、作成結果不明と同じ全ページ確認を使う。
      const confirmingCreateBlocked = mode === "reset" && createBlockedRef.current;
      const verifyingCreate = confirmingUnknownCreate || confirmingCreateBlocked;
      // 確認直後に予約された更新は、確認で成立した末尾を先頭 50 件へ戻さない。
      // 通常の一覧更新は 50 件ずつのままにする。
      const confirmingAllPages = verifyingCreate || (mode === "reset" && forceAllPages);
      // この取得を始めた時点で POST が未確定なら、成功しても解除しない。
      // 画面外の POST も含め、完了後に始まった全ページ取得が成功したときだけ解除する。
      const guardStateAtStart = getNotesCreateGuardState(createAccountId, channelId);
      const createSettledAtStart = !guardStateAtStart.pending && createAttempt.current === null;
      const verificationRevisionAtStart = guardStateAtStart.verificationRevision;
      if (
        mode === "reset" &&
        verifyingCreate &&
        createSettledAtStart &&
        checkedCreateRevision.current.scope === createGuardScope
      ) {
        // この確認は完了後の revision を対象にしている。後から別の義務が発生したら
        // 解除せず、その revision の確認をやり直す。
        checkedCreateRevision.current = {
          scope: createGuardScope,
          revision: verificationRevisionAtStart,
        };
      }
      if (mode === "reset") {
        // 最新の一覧確認が終わるまで、再送と書き込みの再開を止める。同じバッチで
        // 削除確認などが予約した editor 更新を、開始前の複製で置き換えない。
        setEditorSync((previous) => {
          if (!previous) return previous;
          const checkingAgain = previous.unknownCreate === "ready";
          if (!checkingAgain && !previous.writeRecoveryReady) return previous;
          return {
            ...previous,
            unknownCreate: checkingAgain ? "checking" : previous.unknownCreate,
            writeRecoveryReady: false,
          };
        });
      }
      const epoch = sessionEpoch.current;
      const request = ++activeRequest.current;
      activeRefreshPending.current = false;
      const controller = new AbortController();
      activeController.current?.abort();
      activeController.current = controller;
      if (mode === "reset") {
        setActive((previous) => ({
          ...previous,
          status: "loading",
          error: null,
          loadingMore: false,
          loadingMoreError: null,
        }));
      } else {
        setActive((previous) => ({ ...previous, loadingMore: true, loadingMoreError: null }));
      }
      const currentItems = activeRef.current.items;
      const after =
        mode === "more" && currentItems.length
          ? activeNotesCursor(currentItems[currentItems.length - 1]!)
          : undefined;
      try {
        if (confirmingAllPages) {
          const items = await fetchAllActiveNotePages(
            (after) => api.list(channelId, { after, signal: controller.signal }),
            () => {
              if (
                !isCurrent(epoch) ||
                request !== activeRequest.current ||
                controller.signal.aborted
              ) {
                throw new DOMException("Aborted", "AbortError");
              }
            },
          );
          // ヘルパーの最終確認と呼び出し元の再開の間に、新しい一覧取得や失効が
          // 始まることがある。ここで適用すると、新しい確認が終わる前に古い一覧を
          // ready にして再送・新規作成を許可してしまう。
          if (!isCurrent(epoch) || request !== activeRequest.current || controller.signal.aborted) {
            return;
          }
          // すべてのページを確認できてから、再送・新しい作成を許可する。
          updateListReadDenied(false);
          setActive({
            status: "ready",
            items,
            error: null,
            hasMore: false,
            loadingMore: false,
            loadingMoreError: null,
          });
          const guardStateAtApply = getNotesCreateGuardState(createAccountId, channelId);
          if (
            confirmingCreateBlocked &&
            createSettledAtStart &&
            !guardStateAtApply.pending &&
            guardStateAtApply.verificationRevision === verificationRevisionAtStart
          ) {
            updateCreateBlocked(false, verificationRevisionAtStart);
          }
          markWriteRecoveryReady();
          if (editorRef.current?.unknownCreate) {
            setEditorSync((previous) =>
              previous?.unknownCreate ? { ...previous, unknownCreate: "ready" } : previous,
            );
            setNotice({ tone: "error", key: "createUnknown" });
          }
          return;
        }
        const data = await api.list(channelId, { after, signal: controller.signal });
        if (!isCurrent(epoch) || request !== activeRequest.current) return;
        updateListReadDenied(false);
        setActive((previous) => ({
          status: "ready",
          items:
            mode === "reset"
              ? data
              : [
                  ...previous.items,
                  ...data.filter((note) => !previous.items.some((old) => old.id === note.id)),
                ],
          error: null,
          hasMore: data.length === NOTES_PAGE_SIZE,
          loadingMore: false,
          loadingMoreError: null,
        }));
        if (mode === "reset") {
          markWriteRecoveryReady();
        }
        if (onReadyNotice) {
          // 先頭からの取り直しが成功してから、元の操作の案内を出す。
          setNotice({ tone: "info", key: onReadyNotice });
        }
        return;
      } catch (error) {
        if (!isCurrent(epoch) || request !== activeRequest.current || controller.signal.aborted)
          return;
        const status = apiStatus(error);
        if (resetForListDenial(error)) {
          // 閲覧権限・チャンネル自体が変わったら、前回の一覧・本文・下書きを
          // 残さない。拒否より前に始まった保存・復元・削除の完了処理も、
          // resetSession と同じ境界で無効にする（一覧のエラー表示だけは残す）。
          // 作成結果の確認が終わっていなければ、同じスコープで再作成を止める。
          return;
        }
        if (mode === "more" && status === 409 && attempt < 2) {
          // 前ページ取得後に並び・構成が変わった。位置カーソルでは続きを特定できないため、
          // 先頭から取り直す（有限回）。古い操作は自動で適用し直さない。
          return loadActive("reset", attempt + 1, "loadMoreConflict");
        }
        if (mode === "reset") {
          setActive((previous) => ({
            ...previous,
            status: "error",
            error: listErrorKey(error, false),
            loadingMore: false,
          }));
          // 確認中の一覧取得にも失敗したら、確認中で止めず再試行できる状態にする。
          // 全ページを確認できるまでは ready にせず、再送・新しい作成も保留する。
          if (editorRef.current?.unknownCreate) {
            setEditorSync((previous) =>
              previous?.unknownCreate && previous.unknownCreate !== "error"
                ? { ...previous, unknownCreate: "error" }
                : previous,
            );
            setNotice({ tone: "error", key: "createUnknownRefreshFailed" });
          }
        } else {
          setActive((previous) => ({
            ...previous,
            loadingMore: false,
            loadingMoreError: listErrorKey(error, false),
          }));
        }
        return;
      } finally {
        if (activeController.current === controller) {
          activeController.current = null;
          const refresh = activeRefreshPending.current;
          activeRefreshPending.current = false;
          if (refresh && isCurrent(epoch) && !controller.signal.aborted && canReadRef.current) {
            // 確認で全ページを取得した直後の予約更新も、同じ範囲を引き継ぐ。
            // ここで先頭ページだけに戻すと、確認した末尾のノートが一覧から消える。
            void loadActive("reset", 0, undefined, confirmingAllPages);
          }
        }
      }
    },
    [
      api,
      channelId,
      createAccountId,
      createGuardScope,
      markWriteRecoveryReady,
      resetForListDenial,
      setEditorSync,
      updateCreateBlocked,
      updateListReadDenied,
    ],
  );

  // POST の応答が返った後も画面が残っている場合、完了後に始まる全ページ確認を
  // 1 回だけ開始する。完了前から走っている確認の成功では解除しない。
  // 確定失敗でも、先行 POST を待って初期ガードされた画面は一覧を確認してから
  // 解除する（作成 POST は送らない）。
  useEffect(() => {
    const pendingWasObserved = previousCreatePending.current;
    previousCreatePending.current = createGuardState.pending;
    if (!createBlockedRef.current || createGuardState.pending) return;
    const pendingCleared = pendingWasObserved;
    const dutyAdvanced =
      createGuardState.blocked &&
      createGuardState.verificationRevision > checkedCreateRevision.current.revision;
    if (!pendingCleared && !dutyAdvanced) return;
    if (!canReadRef.current) return;
    if (createGuardState.blocked) {
      checkedCreateRevision.current = {
        scope: createGuardScope,
        revision: createGuardState.verificationRevision,
      };
    }
    void loadActive("reset");
  }, [createGuardScope, createGuardState, loadActive]);

  /**
   * 削除済み一覧の閲覧拒否。取得済みのタイトル・選択中の削除済み本文・
   * 進行中の削除済み一覧/本文 GET を同じ境界で失効させる。公開チャンネルでは
   * 参加だけを失って有効一覧と下書きが残るため、resetSession とは分ける。
   */
  const invalidateDeletedView = useCallback((error: unknown) => {
    // 遅れて届いた一覧応答が、失効後の一覧を復活させないよう所有権を進める。
    deletedRequest.current += 1;
    deletedRefreshPending.current = false;
    deletedController.current?.abort();
    deletedController.current = null;
    setDeleted({
      status: "error",
      items: [],
      error: listErrorKey(error, true),
      hasMore: false,
      loadingMore: false,
      loadingMoreError: null,
    });
    if (selectionRef.current?.kind === "deleted") {
      setSelection(null);
      setDetail(null);
      detailRequest.current += 1;
      detailController.current?.abort();
      detailController.current = null;
    }
  }, []);

  const loadDeleted = useCallback(
    async (mode: "reset" | "more"): Promise<void> => {
      // 復元などの完了処理から呼ばれたとき、props の isMember は開始時点の古い値の
      // ことがある。参加状態を失った後の削除済み取得を始めない。
      if (!canReadRef.current || !isMemberRef.current) return;
      const epoch = sessionEpoch.current;
      const request = ++deletedRequest.current;
      deletedRefreshPending.current = false;
      const controller = new AbortController();
      deletedController.current?.abort();
      deletedController.current = controller;
      if (mode === "reset") {
        setDeleted((previous) => ({
          ...previous,
          status: "loading",
          error: null,
          loadingMore: false,
          loadingMoreError: null,
        }));
      } else {
        setDeleted((previous) => ({ ...previous, loadingMore: true, loadingMoreError: null }));
      }
      const currentItems = deletedRef.current.items;
      const after =
        mode === "more" && currentItems.length
          ? deletedNotesCursor(currentItems[currentItems.length - 1]!)
          : undefined;
      try {
        const data = await api.listDeleted(channelId, { after, signal: controller.signal });
        if (!isCurrent(epoch) || request !== deletedRequest.current) return;
        setDeleted((previous) => ({
          status: "ready",
          items:
            mode === "reset"
              ? data
              : [
                  ...previous.items,
                  ...data.filter((note) => !previous.items.some((old) => old.id === note.id)),
                ],
          error: null,
          hasMore: data.length === NOTES_PAGE_SIZE,
          loadingMore: false,
          loadingMoreError: null,
        }));
      } catch (error) {
        if (!isCurrent(epoch) || request !== deletedRequest.current || controller.signal.aborted)
          return;
        const status = apiStatus(error);
        if (status === 404) {
          // 削除済み一覧の 404 は、有効一覧の 404 と同じくチャンネル全体を
          // 閲覧できない状態として扱う。選択中の本文・下書き・遅延 GET も
          // 同じ境界で失効させる。
          resetForListDenial(error);
          return;
        }
        if (status === 403) {
          // 参加だけを失った公開チャンネルでは、閲覧権限が残る有効一覧と
          // 下書きを保持する。削除済み一覧と選択中の削除済み本文だけを外す。
          invalidateDeletedView(error);
          return;
        }
        if (mode === "reset") {
          setDeleted((previous) => ({
            ...previous,
            status: "error",
            error: listErrorKey(error, true),
            loadingMore: false,
          }));
        } else {
          setDeleted((previous) => ({
            ...previous,
            loadingMore: false,
            loadingMoreError: listErrorKey(error, true),
          }));
        }
      } finally {
        if (deletedController.current === controller) {
          deletedController.current = null;
          const refresh = deletedRefreshPending.current;
          deletedRefreshPending.current = false;
          if (
            refresh &&
            isCurrent(epoch) &&
            !controller.signal.aborted &&
            deletedOpenRef.current &&
            isMemberRef.current
          ) {
            void loadDeleted("reset");
          }
        }
      }
    },
    [api, channelId, invalidateDeletedView, resetForListDenial],
  );

  const loadDetail = useCallback(
    async (kind: "active" | "deleted", id: string, silent = false): Promise<void> => {
      if (!canReadRef.current) return;
      if (kind === "deleted" && !isMemberRef.current) return;
      const epoch = sessionEpoch.current;
      const request = ++detailRequest.current;
      detailRefreshPending.current = false;
      const controller = new AbortController();
      detailController.current?.abort();
      detailController.current = controller;
      if (!silent) {
        setDetail({ status: "loading", note: null, deletedNote: null, error: null });
      }
      try {
        if (kind === "active") {
          const note = await api.get(channelId, id, { signal: controller.signal });
          if (!isCurrent(epoch) || request !== detailRequest.current) return;
          setDetail({ status: "ready", note, deletedNote: null, error: null });
        } else {
          const note = await api.getDeleted(channelId, id, { signal: controller.signal });
          if (!isCurrent(epoch) || request !== detailRequest.current) return;
          setDetail({ status: "ready", note: null, deletedNote: note, error: null });
        }
      } catch (error) {
        if (!isCurrent(epoch) || request !== detailRequest.current || controller.signal.aborted)
          return;
        // 有効本文の403も一覧の403と同じ閲覧失効として扱う。
        // 404や一時障害では、他の取得済みノートと新規作成の状態を失効させない。
        if (kind === "active" && apiStatus(error) === 403) {
          resetForListDenial(error);
          return;
        }
        const classified = detailErrorKey(error);
        setDetail({
          status: classified.status,
          note: null,
          deletedNote: null,
          error: classified.key,
        });
        if (kind === "deleted") {
          if (apiStatus(error) === 403) {
            // 本文の 403 は一覧の 403 と同じ失効境界へ渡す。一覧の再取得が
            // 503 でも、取得済みの参加者限定タイトルを残さない。
            invalidateDeletedView(error);
          } else {
            // 404 や一時障害は本文だけの失敗として扱い、一覧を再確認する。
            void loadDeleted("reset");
          }
        }
      } finally {
        if (detailController.current === controller) {
          detailController.current = null;
          const refresh = detailRefreshPending.current;
          detailRefreshPending.current = false;
          const selected = selectionRef.current;
          if (
            refresh &&
            isCurrent(epoch) &&
            !controller.signal.aborted &&
            !editorRef.current &&
            selected?.kind === kind &&
            selected.id === id
          ) {
            void loadDetail(kind, id, true);
          }
        }
      }
    },
    [api, channelId, invalidateDeletedView, loadDeleted, resetForListDenial],
  );

  const refreshCurrentView = useCallback(() => {
    // 同じ対象の取得は完了まで続け、複数の復帰通知を後続の 1 回へまとめる。
    if (activeController.current) activeRefreshPending.current = true;
    else void loadActive("reset");
    if (deletedOpenRef.current && isMemberRef.current) {
      if (deletedController.current) deletedRefreshPending.current = true;
      else void loadDeleted("reset");
    }
    const selected = selectionRef.current;
    const currentEditor = editorRef.current;
    if (selected && !currentEditor && !(selected.kind === "deleted" && !isMemberRef.current)) {
      if (detailController.current) detailRefreshPending.current = true;
      else void loadDetail(selected.kind, selected.id, true);
    }
  }, [isMember, loadActive, loadDeleted, loadDetail]);

  // 開始時とタブ復帰時に REST から取り直す。編集中の下書きは上書きしない。
  useEffect(() => {
    if (!canRead) return;
    void loadActive("reset");
    return () => {
      abortRequests();
    };
  }, [abortRequests, canRead, loadActive, sessionKey]);

  useEffect(() => {
    if (!canRead) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !reorderRef.current) {
        refreshCurrentView();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [canRead, refreshCurrentView]);

  useEffect(() => {
    if (deletedOpen && isMember && canRead) {
      void loadDeleted("reset");
    } else {
      deletedRefreshPending.current = false;
      deletedRequest.current += 1;
      deletedController.current?.abort();
    }
  }, [canRead, deletedOpen, isMember, loadDeleted]);

  // 公開チャンネルで参加状態だけを失ったときは、閲覧権限が残っていても削除済み
  // 一覧・本文を即座に対象外にする。有効一覧へ戻し、古い deleted GET の応答も
  // 要求識別で捨てる。有効ノートの下書きは閲覧権限が残るため保持する。
  useEffect(() => {
    if (isMember) return;
    setDeletedOpen(false);
    setDeleted(emptyList());
    deletedRequest.current += 1;
    viewGeneration.current += 1;
    deletedController.current?.abort();
    deletedConfirmController.current?.abort();
    deletedConfirmController.current = null;
    // 削除済み本文の確認結果が届かなくなるため、新規ノートとして保存できる印も外す。
    // 中断した確認が応答を返さなくても、保存待ちの表示を残さない。
    // 下書き自体は閲覧権限が残る間そのまま保持する。
    const previousEditor = editorRef.current;
    if (previousEditor) {
      if (previousEditor.deletedConfirmPending) {
        setEditorSync({
          ...previousEditor,
          saving: false,
          deletedConfirmPending: false,
          ...(previousEditor.deletedSource ? { deletedSource: null } : {}),
        });
      } else if (previousEditor.deletedSource) {
        setEditorSync({ ...previousEditor, deletedSource: null });
      }
    }
    if (selectionRef.current?.kind === "deleted") {
      setSelection(null);
      setDetail(null);
      detailRequest.current += 1;
      detailController.current?.abort();
    }
  }, [isMember, setEditorSync]);

  // 閲覧権限を失ったら本文と下書きを即座に消す。書き込みだけを失った場合は下書きを残し、
  // コピーできる読み取り専用の表示にする（手動の離脱とは区別する）。
  useEffect(() => {
    if (!canRead) {
      if (!readLostRef.current) {
        readLostRef.current = true;
        resetSession({ tone: "error", key: "readPermissionLost" }, null, true);
      }
      return;
    }
    readLostRef.current = false;
    if (!canWrite) {
      const previousEditor = editorRef.current;
      if (previousEditor && isDirty(previousEditor)) {
        setEditorSync({ ...previousEditor, writeLost: true, writeRecoveryReady: false });
      }
      // 並べ替えの準備中や競合後の再取得中でも、古い応答が閉じた画面を開き直さない
      // ように要求番号を進める。開いていた場合だけ案内を出す。
      setDeleteTarget(null);
      setDeleteError(null);
      const wasOpen = reorderRef.current !== null;
      closeReorder();
      if (wasOpen) {
        setNotice({ tone: "error", key: "reorderWritePermissionLost" });
      }
    } else {
      const previousEditor = editorRef.current;
      if (previousEditor?.writeLost) {
        setEditorSync({
          ...previousEditor,
          writeLost: false,
          writeRecoveryReady: false,
          error: null,
        });
      }
    }
  }, [canRead, canWrite, closeReorder, resetSession, setEditorSync]);

  const confirmDiscard = useCallback((): boolean => {
    if (
      saveInFlight.current ||
      editorRef.current?.saving ||
      reorderSaveInFlight.current ||
      reorderRef.current?.saving ||
      // 削除要求の応答待ち中に下書きや選択を置き換えると、遅れて成功した
      // 古い削除が新しい下書きを消す。完了までは既存の保存と同じ扱いにする。
      deleteInFlight.current
    ) {
      return false;
    }
    if (!isDirty(editorRef.current) && !reorderHasChanges(reorderRef.current)) return true;
    return window.confirm(t("notes.leaveUnsaved"));
  }, [t]);

  useBlocker({
    shouldBlockFn: () => !confirmDiscard(),
    enableBeforeUnload: () => navigationGuardRef.current,
  });

  function selectActive(note: ChannelNoteSummary) {
    if (reorderStartInFlight.current) return;
    // 作成結果が不明な間は、同じタイトルの候補を本文まで確認できるよう、
    // 下書きを破棄せず読み取り専用の詳細を開く。通常の選択は従来どおり
    // 破棄確認を通り、editor を閉じる。
    if (editorRef.current?.unknownCreate) {
      closeReorder();
      setSelection({ kind: "active", id: note.id });
      setPreviewingCandidate(true);
      setNotice(null);
      void loadDetail("active", note.id);
      return;
    }
    if (!confirmDiscard()) return;
    closeReorder();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    setSelection({ kind: "active", id: note.id });
    closeEditor();
    setNotice(null);
    void loadDetail("active", note.id);
  }

  function selectDeleted(note: DeletedChannelNoteSummary) {
    if (!isMember || reorderStartInFlight.current || !confirmDiscard()) return;
    closeReorder();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    setSelection({ kind: "deleted", id: note.id });
    closeEditor();
    setNotice(null);
    void loadDetail("deleted", note.id);
  }

  function startNew() {
    if (
      !canWrite ||
      reorderStartInFlight.current ||
      createBlockedRef.current ||
      isNotesCreatePending(createAccountId, channelId) ||
      listReadDeniedRef.current
    )
      return;
    if (!confirmDiscard()) return;
    closeReorder();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    setSelection(null);
    setDetail(null);
    detailRequest.current += 1;
    detailController.current?.abort();
    setNotice(null);
    invalidateEditorSession();
    setEditorSync({
      mode: "new",
      title: "",
      content: "",
      baseTitle: "",
      baseContent: "",
      baseVersion: null,
      saving: false,
      error: null,
      validation: null,
      unknownCreate: null,
      conflictLatest: null,
      conflictLatestFetch: null,
      deletedConfirmPending: false,
      deletedSource: null,
      writeLost: false,
      writeRecoveryReady: false,
    });
  }

  function startEdit() {
    const note = detail?.note;
    if (!canWrite || !note || reorderStartInFlight.current) return;
    if (!confirmDiscard()) return;
    closeReorder();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    invalidateEditorSession();
    setEditorSync({
      mode: "edit",
      title: note.title,
      content: note.content,
      baseTitle: note.title,
      baseContent: note.content,
      baseVersion: note.version,
      saving: false,
      error: null,
      validation: null,
      unknownCreate: null,
      conflictLatest: null,
      conflictLatestFetch: null,
      deletedConfirmPending: false,
      deletedSource: null,
      writeLost: false,
      writeRecoveryReady: false,
    });
  }

  function clearUnknownCreateNotice() {
    setNotice((previous) =>
      previous &&
      (previous.key === "createUnknownChecking" ||
        previous.key === "createUnknown" ||
        previous.key === "createUnknownRefreshFailed")
        ? null
        : previous,
    );
  }

  function cancelEditor() {
    if (reorderStartInFlight.current) return;
    const hadUnknownCreate = Boolean(editorRef.current?.unknownCreate);
    if (!confirmDiscard()) return;
    setCheckingListWithDraft(false);
    closeEditor();
    if (hadUnknownCreate) {
      clearUnknownCreateNotice();
    }
  }

  function toggleDeletedOpen() {
    if (!isMember || reorderStartInFlight.current) return;
    if (!confirmDiscard()) return;
    closeReorder();
    setCheckingListWithDraft(false);
    setPreviewingCandidate(false);
    const next = !deletedOpen;
    viewGeneration.current += 1;
    setDeletedOpen(next);
    setSelection(null);
    setDetail(null);
    closeEditor();
    detailRequest.current += 1;
    detailController.current?.abort();
    setNotice(null);
  }

  /** 作成結果の候補プレビューを閉じ、同じ下書きへ戻る。 */
  function returnToDraft() {
    detailRequest.current += 1;
    detailController.current?.abort();
    setSelection(null);
    setDetail(null);
    setPreviewingCandidate(false);
    setCheckingListWithDraft(false);
  }

  const finishMutation = useCallback(
    (saved: ChannelNote, key: NoteNoticeSuffix = "saved") => {
      // 保存前に始まった無通知の本文取得が、保存済みの本文・版を古い内容で上書きしないようにする。
      detailRequest.current += 1;
      detailController.current?.abort();
      setSelection({ kind: "active", id: saved.id });
      setDetail({ status: "ready", note: saved, deletedNote: null, error: null });
      closeEditor();
      setCheckingListWithDraft(false);
      setPreviewingCandidate(false);
      closeReorder();
      setNotice({ tone: "info", key });
      void loadActive("reset");
    },
    [closeEditor, closeReorder, loadActive],
  );

  async function submitCreate(editorState: EditorState) {
    // 新規・新規として保存・再送のすべてがここを通る。表示失効後は、先行 POST が
    // 完了して一覧を取り直すまで、同じスコープで新しい作成を始めない。
    if (createBlockedRef.current || isNotesCreatePending(createAccountId, channelId)) return;
    const epoch = sessionEpoch.current;
    // 開始時の認証世代と所有者を固定する。子が外れた後や、親のコールバックが
    // 新しい scope へ変わった後でも、この POST の finally は自分の token だけを
    // 完了させる。
    const attemptToken = beginNotesCreateAttempt(
      createAccountId,
      channelId,
      getAuthSessionGeneration(),
    );
    if (!attemptToken) return;
    const attempt: CreateAttempt = { scope: sessionRef.current };
    createAttempt.current = attempt;
    let settleOutcome: NotesCreateSettleOutcome = "failed";
    setEditor((previous) =>
      previous ? { ...previous, saving: true, error: null, validation: null } : previous,
    );
    try {
      const saved = await api.create(channelId, {
        title: editorState.title,
        content: editorState.content,
      });
      if (!isCurrent(epoch)) {
        // 応答自体は成功しているが、この表示はもう結果を一覧へ反映できない。
        // 保存済みのノートを取りこぼさないよう、完了後の全ページ確認を要求する。
        settleOutcome = "needsVerification";
        return;
      }
      settleOutcome = "applied";
      finishMutation(saved);
    } catch (error) {
      const unknown = isUnknownCreateOutcome(error);
      if (!isCurrent(epoch)) {
        // 画面外では既存 UX を出す相手がいない。成功・不明だけを確認義務にし、
        // 403/404/409 などの確定失敗では義務を作らない。
        settleOutcome = unknown ? "needsVerification" : "failed";
        return;
      }
      const status = apiStatus(error);
      if (status === 409) {
        setEditor((previous) =>
          previous ? { ...previous, saving: false, error: "limit" } : previous,
        );
        return;
      }
      if (status === 404) {
        // props の参加状態が古いままでも、作成の 404 はチャンネルを閲覧できない
        // 状態として扱う。POST は確定で失敗しているため未確定の作成にはせず、
        // 一覧の拒否と同じ境界で一覧・本文・下書きを失効させる。
        resetForListDenial(error, false);
        return;
      }
      if (status === 403) {
        // 公開チャンネルでは閲覧を残したまま書き込みだけを失うことがある。
        // 有効一覧を取り直し、読める間は下書きを読み取り専用で保持する。
        // props の権限同期より前に再送できるように見せない。
        const previous = editorRef.current;
        if (previous) {
          setEditorSync({
            ...previous,
            saving: false,
            error: null,
            writeLost: true,
            writeRecoveryReady: false,
          });
        }
        void loadActive("reset");
        return;
      }
      if (unknown) {
        // 作成結果の確認義務は、下書きを破棄しても消えない createBlocked で持つ。
        // 確認は自分の token を片付けた後に、新しい revision の全ページ取得で行う。
        updateCreateBlocked(true);
        const previous = editorRef.current;
        if (previous) {
          setEditorSync({ ...previous, saving: false, unknownCreate: "checking", error: null });
        }
        setNotice({ tone: "error", key: "createUnknownChecking" });
        settleOutcome = "needsVerification";
        return;
      }
      setEditor((previous) =>
        previous ? { ...previous, saving: false, error: "saveFailed" } : previous,
      );
    } finally {
      if (createAttempt.current === attempt) createAttempt.current = null;
      // 子の epoch が外れていても、自分の token だけを共有ストアで完了させる。
      // 新しい attempt が残っている場合、その pending は消さない。
      settleNotesCreateAttempt(attemptToken, settleOutcome);
    }
  }

  /** 作成結果不明のまま一覧の取得に失敗したとき、利用者の操作で確認をやり直す。 */
  function retryUnknownCreateList() {
    const current = editorRef.current;
    // 明示再送の POST が応答待ちなら、保存のロックは POST の完了処理に任せる。
    // ここで解除すると、後から成功した POST が入力済みの本文ごと画面を閉じる。
    if (
      !current?.unknownCreate ||
      current.saving ||
      isNotesCreatePending(createAccountId, channelId) ||
      reorderStartInFlight.current
    ) {
      return;
    }
    // loadActive が同期的に確認中を観測できるよう、ref も先に更新する。
    setEditorSync({ ...current, unknownCreate: "checking", error: null });
    setNotice({ tone: "error", key: "createUnknownChecking" });
    void loadActive("reset");
  }

  /**
   * 書き込み拒否の後に一覧の再確認が済み、現在の canWrite も true のときだけ、
   * 利用者の明示操作で通常の保存・再送・新規として保存を再開する。ここでは
   * POST/PATCH を送らず、一覧の閲覧成功を書き込み権限の根拠にもしない。
   */
  function resumeWriteAfterLoss() {
    const current = editorRef.current;
    if (
      reorderStartInFlight.current ||
      !current?.writeLost ||
      !current.writeRecoveryReady ||
      !canWriteRef.current ||
      current.saving ||
      saveInFlight.current ||
      current.unknownCreate === "checking" ||
      current.unknownCreate === "error"
    ) {
      return;
    }
    setEditorSync({
      ...current,
      writeLost: false,
      writeRecoveryReady: false,
      error: null,
    });
  }

  async function submitUpdate(editorState: EditorState, version: number) {
    if (selectionRef.current?.kind !== "active") return;
    const noteId = selectionRef.current.id;
    const epoch = sessionEpoch.current;
    setEditor((previous) =>
      previous ? { ...previous, saving: true, error: null, validation: null } : previous,
    );
    try {
      const saved = await api.update(channelId, noteId, {
        title: editorState.title,
        content: editorState.content,
        version,
      });
      if (!isCurrent(epoch)) return;
      finishMutation(saved);
    } catch (error) {
      if (!isCurrent(epoch)) return;
      if (error instanceof NoteUpdateTimeoutError) {
        // 期限切れの PATCH は適用済みかもしれない。下書きと版を残し、保存ロックを
        // 解除して、自動再送はせず結果を確定できないことだけを伝える。
        setEditor((previous) =>
          previous ? { ...previous, saving: false, error: "saveUnknown" } : previous,
        );
        return;
      }
      const status = apiStatus(error);
      if (status === 409) {
        // PATCH は確定して拒否された。最新版の GET は送信ロックの寿命に含めず、
        // 編集セッションが所有する再取得へ切り替える。下書きの破棄・選択・移動は
        // confirmDiscard を通したうえで GET を中断でき、保存だけを止める。
        saveInFlight.current = false;
        void loadConflictLatest(noteId, {
          epoch,
          editorSession: editorSession.current,
        });
        return;
      }
      if (status === 404) {
        // 確認中の保存は deletedConfirmPending で止め、破棄・選択による中断は許可する。
        void confirmDeletedDuringEdit(noteId);
        return;
      }
      if (status === 403) {
        // 公開チャンネルでは閲覧を残したまま書き込みだけを失うことがある。
        // props の canWrite が古くても一覧の閲覧成功だけで再送を再開せず、
        // 読み取り専用の下書きへ切り替えてコピーと既存の確認経路を残す。
        const previous = editorRef.current;
        if (previous) {
          setEditorSync({
            ...previous,
            saving: false,
            error: null,
            writeLost: true,
            writeRecoveryReady: false,
          });
        }
        void loadActive("reset");
        return;
      }
      setEditor((previous) =>
        previous ? { ...previous, saving: false, error: "saveFailed" } : previous,
      );
      if (status === 400) {
        // アーカイブ済みなど、権限の変更を検出したら一覧を取り直して再検証する。
        void loadActive("reset");
      }
    }
  }

  /**
   * 409 後の最新版 GET。PATCH の送信ロックとは別に編集セッションが所有し、
   * 下書きの破棄・選択・認証/チャンネル変更で中断できる。自動では PATCH を
   * 再送せず、取得結果だけを比較・上書きの根拠にする。
   */
  async function loadConflictLatest(
    noteId: string,
    ownership: { epoch: number; editorSession: number },
  ): Promise<void> {
    const epoch = ownership.epoch;
    const editorSessionAtStart = ownership.editorSession;
    const request = ++conflictLatestRetryRequest.current;
    const controller = new AbortController();
    conflictLatestRetryController.current?.abort();
    conflictLatestRetryController.current = controller;
    const owned = () =>
      isCurrent(epoch) &&
      request === conflictLatestRetryRequest.current &&
      editorSession.current === editorSessionAtStart &&
      !controller.signal.aborted;
    const selected = selectionRef.current;
    const current = editorRef.current;
    if (!current || selected?.kind !== "active" || selected.id !== noteId) {
      if (conflictLatestRetryController.current === controller) {
        conflictLatestRetryController.current = null;
      }
      return;
    }
    // GET の待機中は送信済み PATCH のロックを引き継がない。下書きの編集・
    // 破棄確認・移動は許し、保存と上書きだけを conflictLatestFetch で止める。
    setEditorSync({
      ...current,
      saving: false,
      conflictLatestFetch: "loading",
      conflictLatest: null,
      // 最新版の取得を始めた時点で、以前の削除確認に基づく新規保存は根拠を失う。
      deletedSource: null,
      error: null,
    });
    try {
      const latest = await api.get(channelId, noteId, { signal: controller.signal });
      if (!owned()) return;
      const selectedAfter = selectionRef.current;
      const editorAfter = editorRef.current;
      if (
        selectedAfter?.kind !== "active" ||
        selectedAfter.id !== noteId ||
        !editorAfter ||
        editorAfter.conflictLatestFetch !== "loading"
      ) {
        return;
      }
      setEditorSync({
        ...editorAfter,
        saving: false,
        conflictLatestFetch: null,
        error: "conflict",
        conflictLatest: latest,
        deletedSource: null,
      });
      detailRequest.current += 1;
      detailController.current?.abort();
      setDetail({ status: "ready", note: latest, deletedNote: null, error: null });
    } catch (error) {
      if (!owned()) return;
      const selectedAfter = selectionRef.current;
      const editorAfter = editorRef.current;
      if (
        selectedAfter?.kind !== "active" ||
        selectedAfter.id !== noteId ||
        !editorAfter ||
        editorAfter.conflictLatestFetch !== "loading"
      ) {
        return;
      }
      const status = apiStatus(error);
      if (status === 403) {
        // 取得の 403 も書き込み権限の喪失として扱い、下書きを残して
        // 一覧の再確認後にだけ明示的な再開を出す。
        setEditorSync({
          ...editorAfter,
          saving: false,
          conflictLatestFetch: "error",
          conflictLatest: null,
          error: null,
          writeLost: true,
          writeRecoveryReady: false,
        });
        void loadActive("reset");
        return;
      }
      if (status === 404) {
        // 最新版が存在しない場合は既存の削除確認へ渡し、下書きと複製操作を残す。
        // 確認まで同じ編集セッションの所有権を引き継ぎ、途中で破棄・再編集された
        // 応答が現在の下書きへ適用されないようにする。
        setEditorSync({
          ...editorAfter,
          saving: false,
          conflictLatestFetch: null,
          conflictLatest: null,
          error: null,
        });
        await confirmDeletedDuringEdit(noteId, {
          epoch,
          editorSession: editorSessionAtStart,
          fromConflict: true,
        });
        return;
      }
      setEditorSync({
        ...editorAfter,
        saving: false,
        conflictLatestFetch: "error",
        conflictLatest: null,
        error: null,
      });
    } finally {
      // 中断・破棄で新しい要求へ置き換わった controller は触らない。
      if (conflictLatestRetryController.current === controller) {
        conflictLatestRetryController.current = null;
      }
    }
  }

  async function retryConflictLatest() {
    const current = editorRef.current;
    const selected = selectionRef.current;
    if (
      !current ||
      current.conflictLatestFetch !== "error" ||
      current.saving ||
      current.deletedConfirmPending ||
      saveInFlight.current ||
      selected?.kind !== "active"
    ) {
      return;
    }
    await loadConflictLatest(selected.id, {
      epoch: sessionEpoch.current,
      editorSession: editorSession.current,
    });
  }

  async function confirmDeletedDuringEdit(
    noteId: string,
    ownership?: { epoch: number; editorSession: number; fromConflict?: boolean },
  ) {
    // 409 の再取得から渡された場合は、その要求の所有権をそのまま引き継ぐ。
    // 単独で始まった確認も、開始時点の編集セッションに固定する。
    const epoch = ownership?.epoch ?? sessionEpoch.current;
    const editorSessionAtStart = ownership?.editorSession ?? editorSession.current;
    // 409 の最新版 GET が 404 になった経路では、削除確認が失敗しても
    // 「最新版未取得」の競合状態を解除しない。直接 PATCH 404 の経路とは分ける。
    const fromConflict = ownership?.fromConflict ?? false;
    const request = ++deletedConfirmRequest.current;
    const owned = () =>
      isCurrent(epoch) &&
      request === deletedConfirmRequest.current &&
      editorSession.current === editorSessionAtStart;
    if (!editorRef.current || !owned()) return;
    // 新しい確認を始めた時点で、前回の確認に基づく新規保存の根拠は失う。
    // 下書きは保持し、今回の getDeleted が成功したときだけ deletedSource を戻す。
    setEditorSync((previous) => (previous ? { ...previous, deletedSource: null } : previous));
    // 有効本文の 404 は、削除済み本文の確認結果を待たずに対象の詳細と旧 GET を
    // 無効にする。下書きは保持し、削除済みと確定する表示・新規保存は
    // getDeleted が成功したときだけ出す。
    const selectedAtStart = selectionRef.current;
    if (selectedAtStart?.kind === "active" && selectedAtStart.id === noteId) {
      detailRequest.current += 1;
      detailController.current?.abort();
      setDetail({ status: "notFound", note: null, deletedNote: null, error: "error.notFound" });
    }
    if (!isMemberRef.current) {
      // 参加状態を失うと削除済み本文は読めない。確認済みにせず、下書きだけ残す。
      setEditorSync((previous) =>
        previous
          ? {
              ...previous,
              saving: false,
              deletedConfirmPending: false,
              conflictLatest: null,
              conflictLatestFetch: fromConflict ? "error" : null,
              error: canWriteRef.current ? "notFoundUnconfirmed" : null,
              writeLost: previous.writeLost || !canWriteRef.current,
              writeRecoveryReady: previous.writeLost ? previous.writeRecoveryReady : false,
            }
          : previous,
      );
      void loadActive("reset");
      return;
    }
    const controller = new AbortController();
    deletedConfirmController.current?.abort();
    deletedConfirmController.current = controller;
    // 確認中は保存・上書き・新規保存を始めない。キャンセルと選択は妨げない。
    // 同じバッチで復元拒否などが続いても、予約した saving 解除を stale な
    // editorRef の複製で上書きしないよう、関数更新で ref と state を揃える。
    // 競合由来の未取得状態は確認中も保持し、参加状態喪失による中断でも旧版を再送させない。
    setEditorSync((previous) =>
      previous
        ? {
            ...previous,
            saving: false,
            deletedConfirmPending: true,
            conflictLatest: null,
            conflictLatestFetch: fromConflict ? "error" : null,
          }
        : previous,
    );
    try {
      const deletedNote = await api.getDeleted(channelId, noteId, { signal: controller.signal });
      if (!owned()) return;
      if (controller.signal.aborted || !isMemberRef.current) {
        setEditorSync((previous) =>
          previous
            ? {
                ...previous,
                saving: false,
                deletedConfirmPending: false,
                error: !isMemberRef.current && canWriteRef.current ? "notFoundUnconfirmed" : null,
                writeLost: previous.writeLost || !canWriteRef.current,
                writeRecoveryReady: previous.writeLost ? previous.writeRecoveryReady : false,
              }
            : previous,
        );
        if (!isMemberRef.current && canReadRef.current) {
          void loadActive("reset");
        }
        return;
      }
      setEditorSync((previous) =>
        previous
          ? {
              ...previous,
              saving: false,
              deletedConfirmPending: false,
              error: null,
              deletedSource: deletedNote,
              conflictLatest: null,
              conflictLatestFetch: null,
              writeLost: previous.writeLost || !canWriteRef.current,
              writeRecoveryReady: previous.writeLost ? previous.writeRecoveryReady : false,
            }
          : previous,
      );
      // 削除済みと確認した本文を、有効ノートの詳細へ戻さない。下書きと複製操作は残す。
      if (selectionRef.current?.kind === "active" && selectionRef.current.id === noteId) {
        detailRequest.current += 1;
        detailController.current?.abort();
        setDetail({ status: "notFound", note: null, deletedNote: null, error: "error.notFound" });
      }
      // 所有権が続いている確認だけが、現在の一覧を再確認する。
      void loadActive("reset");
    } catch (error) {
      if (!owned()) return;
      if (controller.signal.aborted || !isMemberRef.current) {
        // 中断された確認の失敗は、削除済みと確定していない。下書きは残す。
        setEditorSync((previous) =>
          previous
            ? {
                ...previous,
                saving: false,
                deletedConfirmPending: false,
                error: !isMemberRef.current && canWriteRef.current ? "notFoundUnconfirmed" : null,
                writeLost: previous.writeLost || !canWriteRef.current,
                writeRecoveryReady: previous.writeLost ? previous.writeRecoveryReady : false,
              }
            : previous,
        );
        if (!isMemberRef.current && canReadRef.current) {
          void loadActive("reset");
        }
        return;
      }
      const status = apiStatus(error);
      setEditorSync((previous) =>
        previous
          ? {
              ...previous,
              saving: false,
              deletedConfirmPending: false,
              error:
                status === 403
                  ? null
                  : status === 404
                    ? "notFoundUnconfirmed"
                    : fromConflict
                      ? null
                      : "saveFailed",
              // 409 から始まった確認が最新版を確定できなかった場合、競合は未解決の
              // まま Save を無効にし、旧版の PATCH ではなく最新版 GET を再試行させる。
              conflictLatestFetch: fromConflict ? "error" : previous.conflictLatestFetch,
              conflictLatest: fromConflict ? null : previous.conflictLatest,
              // 参加拒否は props の反映前でも、書き込み喪失として保持する。
              writeLost: previous.writeLost || status === 403 || !canWriteRef.current,
              writeRecoveryReady: previous.writeLost ? previous.writeRecoveryReady : false,
            }
          : previous,
      );
      if (status === 403) invalidateDeletedView(error);
      void loadActive("reset");
    } finally {
      if (deletedConfirmController.current === controller) {
        deletedConfirmController.current = null;
      }
    }
  }

  async function saveEditor() {
    const current = editorRef.current;
    if (
      !current ||
      current.saving ||
      current.deletedConfirmPending ||
      !canWrite ||
      saveInFlight.current
    )
      return;
    if (reorderStartInFlight.current) return;
    // 一覧で作成結果を確認できるまでは、同じ下書きを再送しない。
    if (current.unknownCreate === "checking" || current.unknownCreate === "error") return;
    // 409 の最新版を取得できていない間は、旧版の PATCH を再送しない。
    if (current.conflictLatestFetch !== null) return;
    const validation = validateNoteDraft({ title: current.title, content: current.content });
    if (validation) {
      setEditor((previous) => (previous ? { ...previous, validation } : previous));
      return;
    }
    const epoch = sessionEpoch.current;
    saveInFlight.current = true;
    try {
      if (current.mode === "new" || current.unknownCreate === "ready") {
        await submitCreate(current);
      } else if (current.baseVersion !== null) {
        await submitUpdate(current, current.baseVersion);
      }
    } finally {
      if (isCurrent(epoch)) saveInFlight.current = false;
    }
  }

  async function saveAsNew() {
    const current = editorRef.current;
    if (
      !current ||
      current.saving ||
      current.deletedConfirmPending ||
      !canWrite ||
      saveInFlight.current
    )
      return;
    if (reorderStartInFlight.current) return;
    if (current.unknownCreate === "checking" || current.unknownCreate === "error") return;
    // 409 の最新版を取得できていない間は、複製保存の根拠にしない。
    if (current.conflictLatestFetch !== null) return;
    const validation = validateNoteDraft({ title: current.title, content: current.content });
    if (validation) {
      setEditor((previous) => (previous ? { ...previous, validation } : previous));
      return;
    }
    const epoch = sessionEpoch.current;
    saveInFlight.current = true;
    try {
      await submitCreate(current);
    } finally {
      if (isCurrent(epoch)) saveInFlight.current = false;
    }
  }

  async function overwriteLatest() {
    const current = editorRef.current;
    const latest = current?.conflictLatest;
    if (
      !current ||
      !latest ||
      current.saving ||
      current.deletedConfirmPending ||
      !canWrite ||
      saveInFlight.current
    )
      return;
    if (reorderStartInFlight.current) return;
    // 最新版の取得中・失敗中は、古い比較を上書きの根拠にしない。
    if (current.conflictLatestFetch !== null) return;
    // 比較表示を閉じたり PATCH を送る前に、下書きそのものを検証する。
    const validation = validateNoteDraft({ title: current.title, content: current.content });
    if (validation) {
      setEditor((previous) => (previous ? { ...previous, validation } : previous));
      return;
    }
    const epoch = sessionEpoch.current;
    saveInFlight.current = true;
    try {
      setEditor((previous) =>
        previous ? { ...previous, conflictLatest: null, error: null } : previous,
      );
      await submitUpdate({ ...current, saving: true }, latest.version);
    } finally {
      if (isCurrent(epoch)) saveInFlight.current = false;
    }
  }

  function useLatest() {
    const current = editorRef.current;
    const latest = current?.conflictLatest;
    if (!current || !latest || current.deletedConfirmPending || reorderStartInFlight.current)
      return;
    // 最新版を採用したら、編集中に始まった古い本文取得を捨てて表示も最新にする。
    detailRequest.current += 1;
    detailController.current?.abort();
    setEditorSync({
      ...current,
      title: latest.title,
      content: latest.content,
      baseTitle: latest.title,
      baseContent: latest.content,
      baseVersion: latest.version,
      conflictLatest: null,
      error: null,
      validation: null,
      unknownCreate: null,
    });
    setDetail({ status: "ready", note: latest, deletedNote: null, error: null });
  }

  async function copyDraft() {
    const current = editorRef.current;
    if (!current) return;
    try {
      await navigator.clipboard.writeText(`${current.title}\n\n${current.content}`);
      setNotice({ tone: "info", key: "copied" });
    } catch {
      setNotice({ tone: "error", key: "copyFailed" });
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (
      !target ||
      deleting ||
      !canWrite ||
      deleteInFlight.current ||
      deleteRefreshInFlight.current
    ) {
      return;
    }
    const epoch = sessionEpoch.current;
    deleteInFlight.current = true;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.remove(channelId, target.id, target.version);
      if (!isCurrent(epoch)) return;
      // 削除前に始まった無通知の本文取得が、削除済みの本文を画面へ戻さないようにする。
      detailRequest.current += 1;
      detailController.current?.abort();
      setDeleteTarget(null);
      setSelection(null);
      setDetail(null);
      setPreviewingCandidate(false);
      closeEditor();
      setNotice({ tone: "info", key: "deletedNotice" });
      void loadActive("reset");
      if (deletedOpenRef.current) void loadDeleted("reset");
    } catch (error) {
      if (!isCurrent(epoch)) return;
      const status = apiStatus(error);
      if (status === 409) {
        setDeleteTarget(null);
        setNotice({ tone: "error", key: "deleteConflict" });
        // DELETE は確定して拒否されたため、送信ロックはここで解除する。最新本文の
        // 取得は現在の選択に属する loadDetail へ分け、選択・移動で中断できるようにする。
        // 取得中は旧版での再削除だけを deleteRefreshInFlight で止める。
        deleteInFlight.current = false;
        setDeleting(false);
        deleteRefreshInFlight.current = true;
        setDeleteRefreshing(true);
        await loadDetail("active", target.id, true);
        if (!isCurrent(epoch)) return;
        void loadActive("reset");
      } else if (status === 404) {
        // 既に削除・移動されたノートは、確認ダイアログを閉じて選択・本文・下書きを
        // 消す。削除前に始まった無通知の本文取得も画面へ戻さない。
        detailRequest.current += 1;
        detailController.current?.abort();
        setDeleteTarget(null);
        setSelection(null);
        setDetail(null);
        setPreviewingCandidate(false);
        closeEditor();
        setNotice({ tone: "error", key: "notFoundUnconfirmed" });
        void loadActive("reset");
        if (deletedOpenRef.current) void loadDeleted("reset");
      } else {
        setDeleteError("deleteFailed");
      }
    } finally {
      if (isCurrent(epoch)) {
        deleteInFlight.current = false;
        deleteRefreshInFlight.current = false;
        setDeleting(false);
        setDeleteRefreshing(false);
      }
    }
  }

  async function restore(note: DeletedChannelNoteSummary) {
    if (!canWrite || restoringId || restoreInFlight.current) return;
    const epoch = sessionEpoch.current;
    restoreInFlight.current = true;
    const editorSnapshot = editorRef.current;
    const selectionSnapshot = selectionRef.current;
    const deletedOpenSnapshot = deletedOpenRef.current;
    const viewGenSnapshot = viewGeneration.current;
    setRestoringId(note.id);
    setNotice(null);
    const stillOnSameView = () =>
      isCurrent(epoch) &&
      isMemberRef.current &&
      editorRef.current === editorSnapshot &&
      selectionRef.current === selectionSnapshot &&
      deletedOpenRef.current === deletedOpenSnapshot &&
      viewGeneration.current === viewGenSnapshot;
    try {
      const saved = await api.restore(channelId, note.id);
      if (!isCurrent(epoch)) return;
      void loadActive("reset");
      void loadDeleted("reset");
      if (!stillOnSameView()) return;
      // 選択が変わっていない復元では、遅れて届く削除済み本文の取得結果を捨てる。
      detailRequest.current += 1;
      detailController.current?.abort();
      setDeletedOpen(false);
      setPreviewingCandidate(false);
      setSelection({ kind: "active", id: saved.id });
      setDetail({ status: "ready", note: saved, deletedNote: null, error: null });
      closeEditor();
      setNotice({ tone: "info", key: "restored" });
    } catch (error) {
      if (!isCurrent(epoch)) return;
      const status = apiStatus(error);
      if (status === 404) {
        void loadActive("reset");
        void loadDeleted("reset");
        if (!stillOnSameView()) return;
        // 復元対象を表示している場合だけ、遅れて届く本文の取得結果を捨てて選択を閉じる。
        // 一覧で別のノート B を開いたまま A の復元が 404 になっても、B は閉じない。
        if (selectionRef.current?.id === note.id) {
          detailRequest.current += 1;
          detailController.current?.abort();
          setSelection(null);
          setDetail(null);
        }
        setNotice({ tone: "error", key: "restoreUnavailable" });
      } else if (status === 403) {
        // 復元は参加者かつ書き込み権限がある場合だけ通る。props の isMember /
        // canWrite が古いままでも、拒否された削除済みの一覧・本文・選択を
        // 残さない。閲覧権限が残る有効一覧と下書きはそのまま保持する。
        // 権限拒否より前の削除確認も失効させる。中断応答は下書きを残すが、
        // 確定した writeLost は明示的な再開まで解除しない。
        deletedConfirmRequest.current += 1;
        deletedConfirmController.current?.abort();
        deletedConfirmController.current = null;
        deletedRequest.current += 1;
        deletedRefreshPending.current = false;
        deletedController.current?.abort();
        deletedController.current = null;
        setDeleted({
          status: "error",
          items: [],
          error: listErrorKey(error, true),
          hasMore: false,
          loadingMore: false,
          loadingMoreError: null,
        });
        if (selectionRef.current?.kind === "deleted") {
          setSelection(null);
          setDetail(null);
          detailRequest.current += 1;
          detailController.current?.abort();
          detailController.current = null;
        }
        const previousEditor = editorRef.current;
        if (previousEditor) {
          setEditorSync((latestEditor) =>
            latestEditor
              ? {
                  ...latestEditor,
                  // 中断した確認の待機表示を残さず、確定した書き込み喪失だけを保持する。
                  // PATCH 404 が予約した saving:false を、古い複製で上書きしない。
                  saving: latestEditor.deletedConfirmPending ? false : latestEditor.saving,
                  deletedConfirmPending: false,
                  writeLost: true,
                  writeRecoveryReady: false,
                }
              : latestEditor,
          );
        }
        setNotice(previousEditor ? null : { tone: "error", key: "error.forbidden" });
        // 有効一覧を自動で再確認し、成功した場合だけ明示的な「書き込みを再開」を出す。
        // 狭い画面では一覧ペインが無いため、この再確認をしないと再検証の導線が残らない。
        // 閲覧の成功は書き込み許可の根拠にしない（再開は利用者の明示操作のまま）。
        void loadActive("reset");
      } else if (status === 409) {
        setNotice({ tone: "error", key: "restoreLimit" });
        void loadDeleted("reset");
      } else {
        setNotice({ tone: "error", key: "restoreFailed" });
      }
    } finally {
      if (isCurrent(epoch)) {
        restoreInFlight.current = false;
        setRestoringId(null);
      }
    }
  }

  const loadAllActivePages = useCallback(async (): Promise<ChannelNoteSummary[]> => {
    const epoch = sessionEpoch.current;
    const controller = new AbortController();
    reorderController.current?.abort();
    reorderController.current = controller;
    try {
      return await fetchAllActiveNotePages(
        (after) =>
          api.list(channelId, { after, limit: NOTES_PAGE_SIZE, signal: controller.signal }),
        () => {
          if (!isCurrent(epoch) || controller.signal.aborted)
            throw new DOMException("Aborted", "AbortError");
        },
      );
    } finally {
      if (reorderController.current === controller) reorderController.current = null;
    }
  }, [api, channelId]);

  async function beginReorder() {
    if (!canWrite || reorderLoading || reorderSaving || reorderStartInFlight.current) return;
    if (!confirmDiscard()) return;
    const epoch = sessionEpoch.current;
    const op = ++reorderRequest.current;
    reorderStartInFlight.current = true;
    const editorSnapshot = editorRef.current;
    const selectionSnapshot = selectionRef.current;
    setReorderLoading(true);
    setNotice(null);
    try {
      const items = await loadAllActivePages();
      if (
        !isCurrent(epoch) ||
        op !== reorderRequest.current ||
        !canWriteRef.current ||
        editorRef.current !== editorSnapshot ||
        selectionRef.current !== selectionSnapshot
      ) {
        return;
      }
      if (items.length < 2) {
        setNotice({ tone: "info", key: "reorderNeedTwo" });
        return;
      }
      setReorder({
        items,
        expectedIds: items.map((note) => note.id),
        saving: false,
        reloading: false,
        needsReload: false,
        error: null,
      });
      setCheckingListWithDraft(false);
      setPreviewingCandidate(false);
      setSelection(null);
      setDetail(null);
      closeEditor();
      detailRequest.current += 1;
      detailController.current?.abort();
    } catch (error) {
      // 古い操作の拒否や中断では、現在の一覧・本文・下書きを失効させない。
      if (!isCurrent(epoch) || op !== reorderRequest.current) return;
      if (resetForListDenial(error)) return;
      if (!canWriteRef.current) return;
      // 最新順の再取得をやり切っても 409 のままなら、並べ替えは開けていない。
      // 「最新の順序を表示しました」とは案内しない。
      setNotice({ tone: "error", key: "reorderLoadError" });
    } finally {
      if (isCurrent(epoch) && op === reorderRequest.current) {
        reorderStartInFlight.current = false;
        setReorderLoading(false);
      }
    }
  }

  function moveReorder(index: number, delta: number) {
    setReorder((previous) => {
      if (!previous || previous.saving || previous.reloading) return previous;
      const next = moveNote(previous.items, index, index + delta);
      if (next === previous.items) return previous;
      return { ...previous, items: next, error: null };
    });
  }

  function isInternalReorderDrag(event: DragEvent<HTMLElement>): boolean {
    return dragIndex.current !== null && hasReorderDragType(event);
  }

  function dropReorder(targetIndex: number, event: DragEvent<HTMLElement>) {
    event.preventDefault();
    const from = dragIndex.current;
    const internal = from !== null && hasReorderDragType(event);
    dragIndex.current = null;
    if (!internal || from === null) return;
    setReorder((previous) => {
      if (!previous || previous.saving || previous.reloading) return previous;
      const next = moveNote(previous.items, from, targetIndex);
      if (next === previous.items) return previous;
      return { ...previous, items: next, error: null };
    });
  }

  async function saveReorder() {
    const current = reorderRef.current;
    if (
      !current ||
      current.saving ||
      current.reloading ||
      !canWrite ||
      reorderSaveInFlight.current
    ) {
      return;
    }
    const epoch = sessionEpoch.current;
    const op = reorderRequest.current;
    const saveOp = ++reorderSaveRequest.current;
    reorderSaveInFlight.current = true;
    setReorderSaving(true);
    setReorder((previous) => (previous ? { ...previous, saving: true, error: null } : previous));
    try {
      await api.reorder(channelId, {
        expectedNoteIds: current.expectedIds,
        noteIds: current.items.map((note) => note.id),
      });
      if (!isCurrent(epoch)) return;
      void loadActive("reset");
      if (op !== reorderRequest.current) return;
      closeReorder();
      setNotice({ tone: "info", key: "reorderSaved" });
    } catch (error) {
      if (!isCurrent(epoch)) return;
      if (apiStatus(error) === 409) {
        // 競合後の再取得は、今も表示中の同じ並べ替えだけが行う。破棄済みの保存が
        // 新しい並べ替えの取得を abort しないよう、取得の前に確認する。
        if (!canApplyReorderReload(epoch, op)) return;
        // PATCH はサーバーに拒否されたため、保存のロックを解いて再取得中の表示へ移る。
        // 再取得中はキャンセルできるが、移動と保存はできない。
        if (saveOp === reorderSaveRequest.current) {
          reorderSaveInFlight.current = false;
          setReorderSaving(false);
        }
        await reloadReorderAfterConflict(epoch, op);
      } else if (apiStatus(error) === 404) {
        if (!canApplyReorderReload(epoch, op)) return;
        resetForListDenial(error);
      } else if (apiStatus(error) === 403 || apiStatus(error) === 400) {
        if (!canApplyReorderReload(epoch, op)) return;
        closeReorder();
        setNotice({ tone: "error", key: "reorderWritePermissionLost" });
        void loadActive("reset");
      } else {
        if (!canApplyReorderReload(epoch, op)) return;
        setReorder((previous) =>
          previous
            ? { ...previous, saving: false, reloading: false, error: "reorderSaveFailed" }
            : previous,
        );
      }
    } finally {
      // 画面を閉じた後でも、この PATCH の応答が返るまでは遷移ガードを保つ。
      if (isCurrent(epoch) && saveOp === reorderSaveRequest.current) {
        reorderSaveInFlight.current = false;
        setReorderSaving(false);
      }
    }
  }

  function canApplyReorderReload(epoch: number, op: number): boolean {
    return (
      isCurrent(epoch) &&
      op === reorderRequest.current &&
      canWriteRef.current &&
      reorderRef.current !== null
    );
  }

  /**
   * 409 後の最新順取得。失敗した場合は移動内容を残したまま needsReload を立て、
   * 保存を無効にして同じ取得の明示的な再試行だけを許す。
   */
  async function reloadReorderAfterConflict(epoch: number, op: number): Promise<void> {
    if (!canApplyReorderReload(epoch, op)) return;
    setReorder((previous) =>
      previous ? { ...previous, saving: false, reloading: true, error: null } : previous,
    );
    // 競合後の再取得中に画面が閉じたり権限を失った場合は、結果を反映しない。
    try {
      const latest = await loadAllActivePages();
      if (!canApplyReorderReload(epoch, op)) return;
      setReorder({
        items: latest,
        expectedIds: latest.map((note) => note.id),
        saving: false,
        reloading: false,
        needsReload: false,
        error: "reorderConflict",
      });
    } catch (error) {
      if (!canApplyReorderReload(epoch, op)) return;
      if (resetForListDenial(error)) return;
      setReorder((previous) =>
        previous
          ? {
              ...previous,
              saving: false,
              reloading: false,
              needsReload: true,
              error: "reorderLoadError",
            }
          : previous,
      );
    }
  }

  function retryReorderReload() {
    const current = reorderRef.current;
    if (
      !current?.needsReload ||
      current.saving ||
      current.reloading ||
      !canWriteRef.current ||
      reorderSaveInFlight.current
    ) {
      return;
    }
    void reloadReorderAfterConflict(sessionEpoch.current, reorderRequest.current);
  }

  function cancelReorder() {
    if (!confirmDiscard()) return;
    closeReorder();
  }

  const reorderDirty = reorderHasChanges(reorder);
  // 参加状態を失った render では、passive effect の後片付けを待たずに削除済みの
  // 入口・選択・本文を描画対象から外す。狭い画面では有効一覧へ戻る。
  const deletedVisible = isMember && deletedOpen;
  const visibleSelection = !isMember && selection?.kind === "deleted" ? null : selection;
  const visibleDetail =
    !isMember && (selection?.kind === "deleted" || detail?.deletedNote) ? null : detail;

  const listPane = (
    <section
      aria-label={t("notes.title")}
      className="flex min-h-0 w-full flex-col border-r bg-background sm:w-80 sm:shrink-0"
    >
      {!wide && checkingListWithDraft && editor && !previewingCandidate ? (
        <div className="flex shrink-0 flex-col items-start gap-2 border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <p>{t("notes.draftPreserved")}</p>
          <Button variant="outline" size="sm" onClick={() => setCheckingListWithDraft(false)}>
            {t("notes.returnToDraft")}
          </Button>
        </div>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5">
        <h2 className="mr-auto px-1 text-sm font-semibold">
          {deletedVisible ? t("notes.deletedTitle") : t("notes.title")}
        </h2>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("notes.refresh")}
          onClick={refreshCurrentView}
          disabled={deletedVisible ? deleted.status === "loading" : active.status === "loading"}
        >
          <RefreshCwIcon />
        </Button>
        {canWrite && !deletedVisible ? (
          <Button
            size="sm"
            variant="outline"
            onClick={startNew}
            disabled={
              active.status === "loading" ||
              Boolean(editor?.saving) ||
              Boolean(reorder?.saving) ||
              reorderLoading ||
              reorderSaving ||
              deleting ||
              createBlocked ||
              listReadDenied
            }
          >
            <PlusIcon />
            {t("notes.new")}
          </Button>
        ) : null}
        {canWrite && !deletedVisible && !reorder ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void beginReorder()}
            disabled={
              reorderLoading ||
              reorderSaving ||
              active.status !== "ready" ||
              active.items.length === 0 ||
              Boolean(editor?.saving) ||
              deleting
            }
          >
            <ArrowUpDownIcon />
            {reorderLoading ? t("notes.loading") : t("notes.reorder")}
          </Button>
        ) : null}
        {isMember ? (
          <Button
            size="sm"
            variant={deletedVisible ? "secondary" : "ghost"}
            onClick={toggleDeletedOpen}
            disabled={
              Boolean(editor?.saving) ||
              Boolean(reorder?.saving) ||
              reorderLoading ||
              reorderSaving ||
              deleting
            }
          >
            <RotateCcwIcon />
            {deletedVisible ? t("notes.active") : t("notes.deleted")}
          </Button>
        ) : null}
      </div>

      {isArchived ? (
        <p className="border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("notes.archivedReadOnly")}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {reorder ? (
          <ReorderList
            reorder={reorder}
            reorderDirty={reorderDirty}
            onMove={moveReorder}
            onDrop={dropReorder}
            onDragStart={(index) => {
              dragIndex.current = index;
            }}
            onDragEnd={() => {
              dragIndex.current = null;
            }}
            isInternalReorderDrag={isInternalReorderDrag}
            onSave={() => void saveReorder()}
            onRetryReload={retryReorderReload}
            onCancel={cancelReorder}
            canWrite={canWrite}
          />
        ) : deletedVisible ? (
          <DeletedList
            state={deleted}
            canWrite={canWrite && !isArchived}
            restoringId={restoringId}
            disabled={Boolean(editor?.saving) || reorderLoading || reorderSaving || deleting}
            onSelect={selectDeleted}
            onRestore={(note) => void restore(note)}
            onLoadMore={() => void loadDeleted("more")}
            onRetry={() => void loadDeleted("reset")}
          />
        ) : (
          <ActiveList
            state={active}
            selection={selection}
            disabled={Boolean(editor?.saving) || reorderLoading || reorderSaving || deleting}
            onSelect={selectActive}
            onLoadMore={() => void loadActive("more")}
            onRetry={() => void loadActive("reset")}
          />
        )}
      </div>
    </section>
  );

  const showContent =
    wide ||
    previewingCandidate ||
    (!checkingListWithDraft && (Boolean(visibleSelection) || Boolean(editor)));
  const contentPane = (
    <section aria-label={t("notes.contentTitle")} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!wide ? (
        <div className="flex shrink-0 items-center border-b px-2 py-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={deleting}
            onClick={() => {
              const hadUnknownCreate = Boolean(editorRef.current?.unknownCreate);
              if (!confirmDiscard()) return;
              closeReorder();
              setCheckingListWithDraft(false);
              setPreviewingCandidate(false);
              setSelection(null);
              setDetail(null);
              closeEditor();
              if (hadUnknownCreate) {
                clearUnknownCreateNotice();
              }
              detailRequest.current += 1;
              detailController.current?.abort();
            }}
          >
            <ArrowLeftIcon />
            {t("notes.backToList")}
          </Button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {editor && !previewingCandidate ? (
          <NoteEditor
            editor={editor}
            canWrite={canWrite && !editor.writeLost}
            canResumeWrite={
              canWrite &&
              !editor.saving &&
              !saveInFlight.current &&
              editor.writeLost &&
              editor.writeRecoveryReady &&
              editor.unknownCreate !== "checking" &&
              editor.unknownCreate !== "error"
            }
            createBlocked={createBlocked}
            createPending={createGuardState.pending}
            wide={wide}
            reorderPreparing={reorderLoading}
            onChange={(patch) =>
              setEditor((previous) =>
                previous && !reorderStartInFlight.current ? { ...previous, ...patch } : previous,
              )
            }
            onSave={() => void saveEditor()}
            onCancel={cancelEditor}
            onSaveAsNew={() => void saveAsNew()}
            onOverwriteLatest={() => void overwriteLatest()}
            onUseLatest={useLatest}
            onCopy={() => void copyDraft()}
            onResumeWrite={resumeWriteAfterLoss}
            onRetryLatest={() => void retryConflictLatest()}
            onRetryWriteRecovery={
              !wide && editor.writeLost && !editor.unknownCreate && active.status === "error"
                ? () => void loadActive("reset")
                : undefined
            }
            onRetryUnknownCreateList={retryUnknownCreateList}
            onCheckListWithDraft={() => setCheckingListWithDraft(true)}
          />
        ) : previewingCandidate ? (
          <div className="mx-auto flex max-w-4xl flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={returnToDraft}>
                <ArrowLeftIcon />
                {t("notes.returnToDraft")}
              </Button>
              <p className="text-xs text-muted-foreground">{t("notes.candidatePreview")}</p>
            </div>
            <NoteDetailView
              detail={
                visibleDetail ?? {
                  status: "loading",
                  note: null,
                  deletedNote: null,
                  error: null,
                }
              }
              canWrite={false}
              disabled={deleting || deleteRefreshing || reorderLoading || reorderSaving}
              backLabel={t("notes.returnToDraft")}
              onEdit={() => {}}
              onDelete={() => {}}
              onRetry={() => {
                if (selection) void loadDetail(selection.kind, selection.id);
              }}
              onBack={returnToDraft}
            />
          </div>
        ) : visibleDetail ? (
          <NoteDetailView
            detail={visibleDetail}
            canWrite={canWrite && !isArchived}
            disabled={deleting || deleteRefreshing || reorderLoading || reorderSaving}
            onEdit={startEdit}
            onDelete={() => {
              if (
                deleteRefreshInFlight.current ||
                reorderStartInFlight.current ||
                reorderSaveInFlight.current
              ) {
                return;
              }
              const note = visibleDetail?.note;
              if (!note) return;
              setDeleteError(null);
              setDeleteTarget({ id: note.id, title: note.title, version: note.version });
            }}
            onRetry={() => {
              if (selection) void loadDetail(selection.kind, selection.id);
            }}
            onBack={() => {
              // 遅れて成功した無通知の本文取得が、閉じた詳細欄を再表示しないようにする。
              detailRequest.current += 1;
              detailController.current?.abort();
              setSelection(null);
              setDetail(null);
            }}
          />
        ) : reorder ? (
          <div className="mx-auto max-w-xl p-4 text-sm text-muted-foreground">
            <h2 className="mb-2 text-base font-semibold text-foreground">
              {t("notes.reorderTitle")}
            </h2>
            <p>{t("notes.reorderHelp")}</p>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            {t("notes.selectPrompt")}
          </div>
        )}
      </div>
    </section>
  );

  if (!canRead) {
    return (
      <div
        role="alert"
        className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
      >
        {t("notes.readPermissionLost")}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={`flex shrink-0 items-start gap-2 border-b px-3 py-2 text-sm ${
            notice.tone === "error" ? "text-destructive" : "text-muted-foreground"
          }`}
        >
          <span className="flex-1">{t(`notes.${notice.key}`)}</span>
          <button
            type="button"
            className="shrink-0 text-xs underline"
            onClick={() => setNotice(null)}
          >
            {t("common.close")}
          </button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        {wide || !showContent ? listPane : null}
        {wide || showContent ? contentPane : null}
      </div>
      <ConfirmActionDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        title={t("notes.deleteTitle")}
        description={t("notes.deleteDescription", {
          title: deleteTarget ? summaryTitle(t, deleteTarget.title) : "",
        })}
        confirmLabel={deleting ? t("notes.deleting") : t("notes.delete")}
        onConfirm={() => void confirmDelete()}
        pending={deleting}
        error={deleteError ? t(`notes.${deleteError}`) : undefined}
      />
    </div>
  );
}

function NoteListLoadError({ error, onRetry }: { error: NoteErrorSuffix; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex flex-col items-start gap-2 p-4 text-sm">
      <p className="text-destructive">{t(`notes.${error}`)}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("notes.retry")}
      </Button>
    </div>
  );
}

function ActiveList({
  state,
  selection,
  disabled,
  onSelect,
  onLoadMore,
  onRetry,
}: {
  state: ListState<ChannelNoteSummary>;
  selection: Selection;
  disabled?: boolean;
  onSelect: (note: ChannelNoteSummary) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (state.status === "loading" && state.items.length === 0) {
    return (
      <div role="status" className="flex flex-col gap-2 p-3" aria-label={t("notes.loading")}>
        {[0, 1, 2, 3].map((row) => (
          <Skeleton key={row} className="h-10 w-full rounded-md" />
        ))}
      </div>
    );
  }
  const loadError =
    state.status === "error" ? (
      <NoteListLoadError error={state.error ?? "loadError"} onRetry={onRetry} />
    ) : null;
  if (state.items.length === 0) {
    return loadError ?? <p className="p-4 text-sm text-muted-foreground">{t("notes.empty")}</p>;
  }
  return (
    <div className="flex flex-col">
      {loadError}
      <ul aria-label={t("notes.title")}>
        {state.items.map((note) => (
          <li key={note.id}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelect(note)}
              aria-current={selection?.kind === "active" && selection.id === note.id}
              className="flex w-full flex-col gap-0.5 border-b px-3 py-2 text-left text-sm hover:bg-muted aria-[current=true]:bg-muted"
            >
              <span className="truncate font-medium">{summaryTitle(t, note.title)}</span>
            </button>
          </li>
        ))}
      </ul>
      {state.status !== "ready" ? null : state.loadingMore ? (
        <p role="status" className="p-3 text-center text-sm text-muted-foreground">
          {t("notes.loadingMore")}
        </p>
      ) : state.loadingMoreError ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-3 text-sm">
          <p className="text-destructive">{t(`notes.${state.loadingMoreError}`)}</p>
          <Button variant="outline" size="sm" onClick={onLoadMore}>
            {t("notes.retry")}
          </Button>
        </div>
      ) : state.hasMore ? (
        <Button variant="ghost" size="sm" className="m-2" onClick={onLoadMore}>
          {t("notes.loadMore")}
        </Button>
      ) : null}
    </div>
  );
}

function DeletedList({
  state,
  canWrite,
  restoringId,
  disabled,
  onSelect,
  onRestore,
  onLoadMore,
  onRetry,
}: {
  state: ListState<DeletedChannelNoteSummary>;
  canWrite: boolean;
  restoringId: string | null;
  disabled?: boolean;
  onSelect: (note: DeletedChannelNoteSummary) => void;
  onRestore: (note: DeletedChannelNoteSummary) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (state.status === "loading" && state.items.length === 0) {
    return (
      <div role="status" className="flex flex-col gap-2 p-3" aria-label={t("notes.loading")}>
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-12 w-full rounded-md" />
        ))}
      </div>
    );
  }
  const loadError =
    state.status === "error" ? (
      <NoteListLoadError error={state.error ?? "deletedLoadError"} onRetry={onRetry} />
    ) : null;
  if (state.items.length === 0) {
    return (
      loadError ?? <p className="p-4 text-sm text-muted-foreground">{t("notes.deletedEmpty")}</p>
    );
  }
  return (
    <div className="flex flex-col">
      {loadError}
      <ul aria-label={t("notes.deletedTitle")}>
        {state.items.map((note) => (
          <li key={note.id} className="border-b">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelect(note)}
              className="flex w-full flex-col gap-1 px-3 py-2 text-left text-sm hover:bg-muted"
            >
              <span className="truncate font-medium">{summaryTitle(t, note.title)}</span>
              <span className="text-xs text-muted-foreground">
                {t("notes.restoreDeadline", {
                  deadline: formatRestoreDeadline(note.deleted_at),
                })}
              </span>
            </button>
            {canWrite ? (
              <Button
                variant="outline"
                size="sm"
                className="m-2"
                disabled={restoringId !== null || disabled}
                onClick={() => onRestore(note)}
              >
                <RotateCcwIcon />
                {restoringId === note.id ? t("notes.restoring") : t("notes.restore")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {state.status !== "ready" ? null : state.loadingMore ? (
        <p role="status" className="p-3 text-center text-sm text-muted-foreground">
          {t("notes.loadingMore")}
        </p>
      ) : state.loadingMoreError ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-3 text-sm">
          <p className="text-destructive">{t(`notes.${state.loadingMoreError}`)}</p>
          <Button variant="outline" size="sm" onClick={onLoadMore}>
            {t("notes.retry")}
          </Button>
        </div>
      ) : state.hasMore ? (
        <Button variant="ghost" size="sm" className="m-2" onClick={onLoadMore}>
          {t("notes.loadMore")}
        </Button>
      ) : null}
    </div>
  );
}

function NoteDetailView({
  detail,
  canWrite,
  disabled,
  backLabel,
  onEdit,
  onDelete,
  onRetry,
  onBack,
}: {
  detail: DetailState;
  canWrite: boolean;
  disabled?: boolean;
  /** 画面下部の戻る操作の文言。作成結果の候補プレビューでは下書きへ戻る。 */
  backLabel?: string;
  onEdit: () => void;
  onDelete: () => void;
  onRetry: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  if (detail.status === "loading") {
    return (
      <div role="status" className="flex flex-col gap-3" aria-label={t("notes.loading")}>
        <Skeleton className="h-7 w-1/2" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
      </div>
    );
  }
  if (detail.status === "notFound") {
    return (
      <div className="flex flex-col items-start gap-2 text-sm">
        <p className="text-muted-foreground">{t("notes.error.notFound")}</p>
        <Button variant="outline" size="sm" onClick={onBack}>
          {backLabel ?? t("notes.backToList")}
        </Button>
      </div>
    );
  }
  if (detail.status === "unavailable" || detail.status === "error") {
    return (
      <div className="flex flex-col items-start gap-2 text-sm">
        <p className={detail.status === "error" ? "text-destructive" : "text-muted-foreground"}>
          {t(`notes.${detail.error ?? "loadError"}`)}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t("notes.retry")}
        </Button>
      </div>
    );
  }
  const deleted = detail.deletedNote;
  const note = detail.note ?? deleted;
  if (!note) {
    return <p className="text-sm text-muted-foreground">{t("notes.selectPrompt")}</p>;
  }
  return (
    <article className="mx-auto flex max-w-4xl flex-col gap-4">
      <div className="flex flex-wrap items-start gap-2">
        <h2 className="min-w-0 flex-1 text-xl font-semibold break-words">
          {summaryTitle(t, note.title)}
        </h2>
        {deleted && canWrite ? null : canWrite ? (
          <>
            <Button variant="outline" size="sm" onClick={onEdit} disabled={disabled}>
              <PencilIcon />
              {t("notes.edit")}
            </Button>
            <Button variant="destructive" size="sm" onClick={onDelete} disabled={disabled}>
              <Trash2Icon />
              {t("notes.delete")}
            </Button>
          </>
        ) : null}
      </div>
      {deleted ? (
        <p className="rounded border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("notes.restoreDeadline", { deadline: formatRestoreDeadline(deleted.deleted_at) })}
        </p>
      ) : null}
      <div className="mfm-body text-sm leading-relaxed break-words whitespace-pre-wrap">
        <MfmContent content={note.content} clickable="display" />
      </div>
    </article>
  );
}

function NoteEditor({
  editor,
  canWrite,
  canResumeWrite,
  createBlocked,
  createPending,
  wide,
  reorderPreparing = false,
  onChange,
  onSave,
  onCancel,
  onSaveAsNew,
  onOverwriteLatest,
  onUseLatest,
  onCopy,
  onResumeWrite,
  onRetryLatest,
  onRetryWriteRecovery,
  onRetryUnknownCreateList,
  onCheckListWithDraft,
}: {
  editor: EditorState;
  canWrite: boolean;
  /** 一覧の再確認後、現在も書き込み権限がある場合だけ true。 */
  canResumeWrite: boolean;
  /** 一覧の失効後に作成 POST の完了を待っている間は、作成になる操作だけを止める。 */
  createBlocked: boolean;
  /** 作成 POST の応答待ち。一覧取得では保存ロックを解除させない。 */
  createPending: boolean;
  wide: boolean;
  /** 並べ替えの準備中。draft を変更・保存・破棄しない。 */
  reorderPreparing?: boolean;
  onChange: (patch: Partial<EditorState>) => void;
  onSave: () => void;
  onCancel: () => void;
  onSaveAsNew: () => void;
  onOverwriteLatest: () => void;
  onUseLatest: () => void;
  onCopy: () => void;
  onResumeWrite: () => void;
  onRetryLatest: () => void;
  onRetryWriteRecovery?: () => void;
  onRetryUnknownCreateList: () => void;
  onCheckListWithDraft: () => void;
}) {
  const { t } = useTranslation();
  const readOnly = !canWrite || editor.writeLost || editor.saving || reorderPreparing;
  const sendBlocked = editor.unknownCreate === "checking" || editor.unknownCreate === "error";
  const dataChangeDisabled = editor.saving || reorderPreparing;
  // 削除確認中は保存系の操作だけを止める。キャンセルと選択は通常どおり行える。
  const mutationDisabled = dataChangeDisabled || editor.deletedConfirmPending;
  // 既存ノートの PATCH は許可し、新規作成・新規として保存・再送だけを止める。
  const createBlockedHere =
    createBlocked && (editor.mode === "new" || editor.unknownCreate !== null);
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-3">
      <h2 className="text-base font-semibold">
        {editor.mode === "new" ? t("notes.new") : t("notes.edit")}
      </h2>
      {editor.writeLost ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded border border-destructive/40 p-3 text-sm"
        >
          <p className="text-destructive">{t("notes.writePermissionLost")}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={onCopy}>
              <CopyIcon />
              {t("notes.copyDraft")}
            </Button>
            {onRetryWriteRecovery ? (
              <Button
                variant="outline"
                size="sm"
                onClick={onRetryWriteRecovery}
                disabled={reorderPreparing}
              >
                {t("notes.retry")}
              </Button>
            ) : canResumeWrite ? (
              <Button
                variant="outline"
                size="sm"
                onClick={onResumeWrite}
                disabled={reorderPreparing || editor.saving}
              >
                <PencilIcon />
                {t("notes.resumeWriting")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {editor.unknownCreate ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded border border-warning/50 bg-warning/10 p-3 text-sm"
        >
          <p>
            {editor.unknownCreate === "checking"
              ? t("notes.createUnknownChecking")
              : editor.unknownCreate === "error"
                ? t("notes.createUnknownRefreshFailed")
                : t("notes.duplicateWarning")}
          </p>
          {editor.unknownCreate === "error" ? (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={onRetryUnknownCreateList}
              disabled={reorderPreparing || editor.saving || createPending}
            >
              <RefreshCwIcon />
              {t("notes.retry")}
            </Button>
          ) : null}
          {!wide ? (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={onCheckListWithDraft}
            >
              {t("notes.checkListWithDraft")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <Input
        aria-label={t("notes.titleLabel")}
        placeholder={t("notes.titlePlaceholder")}
        value={editor.title}
        readOnly={readOnly}
        onChange={(event) => onChange({ title: event.target.value, validation: null })}
      />
      <Textarea
        aria-label={t("notes.contentLabel")}
        placeholder={t("notes.contentPlaceholder")}
        className="min-h-64 resize-y"
        value={editor.content}
        readOnly={readOnly}
        onChange={(event) => onChange({ content: event.target.value, validation: null })}
      />
      {editor.validation ? (
        <p role="alert" className="text-sm text-destructive">
          {t(`notes.validation.${editor.validation}`)}
        </p>
      ) : null}
      <section aria-label={t("notes.preview")} className="rounded border p-3">
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">{t("notes.preview")}</h3>
        <div className="mfm-body text-sm leading-relaxed break-words whitespace-pre-wrap">
          <MfmContent content={editor.content} clickable="display" />
        </div>
      </section>
      {editor.conflictLatestFetch === "error" && !editor.writeLost ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded border border-destructive/40 p-3 text-sm"
        >
          <p className="text-destructive">{t("notes.conflictLatestLoadError")}</p>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={onRetryLatest}
            disabled={mutationDisabled}
          >
            <RefreshCwIcon />
            {t("notes.retryLatest")}
          </Button>
        </div>
      ) : editor.conflictLatestFetch === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("notes.latestLoading")}
        </p>
      ) : null}
      {editor.deletedConfirmPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("notes.deletedChecking")}
        </p>
      ) : null}
      {editor.error ? (
        <p role="alert" className="text-sm text-destructive">
          {t(`notes.${editor.error}`)}
        </p>
      ) : null}
      {editor.deletedSource && canWrite && editor.unknownCreate === null ? (
        <div className="flex flex-col gap-2 rounded border p-3">
          <p className="text-sm">{t("notes.deletedDuringEdit")}</p>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={onSaveAsNew}
            disabled={mutationDisabled || createBlocked || editor.conflictLatestFetch !== null}
          >
            <SaveIcon />
            {t("notes.saveAsNew")}
          </Button>
        </div>
      ) : null}
      {editor.conflictLatest ? (
        <section
          aria-label={t("notes.latestVersion")}
          className="flex flex-col gap-2 rounded border p-3"
        >
          <h3 className="text-sm font-semibold">{t("notes.latestVersion")}</h3>
          <p className="text-sm font-medium break-words">{editor.conflictLatest.title}</p>
          <div className="mfm-body text-sm leading-relaxed break-words whitespace-pre-wrap">
            <MfmContent content={editor.conflictLatest.content} clickable="display" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={onUseLatest} disabled={mutationDisabled}>
              {t("notes.useLatest")}
            </Button>
            <Button size="sm" onClick={onOverwriteLatest} disabled={mutationDisabled || !canWrite}>
              <SaveIcon />
              {t("notes.overwriteLatest")}
            </Button>
          </div>
        </section>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canWrite ? (
          <Button
            onClick={onSave}
            disabled={
              mutationDisabled ||
              sendBlocked ||
              createBlockedHere ||
              editor.conflictLatestFetch !== null
            }
          >
            <SaveIcon />
            {editor.saving
              ? t("notes.saving")
              : editor.unknownCreate
                ? t("notes.resend")
                : t("notes.save")}
          </Button>
        ) : null}
        <Button variant="outline" onClick={onCancel} disabled={dataChangeDisabled}>
          <XIcon />
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}

function ReorderList({
  reorder,
  reorderDirty,
  canWrite,
  onMove,
  onDrop,
  onDragStart,
  onDragEnd,
  isInternalReorderDrag,
  onSave,
  onRetryReload,
  onCancel,
}: {
  reorder: ReorderState;
  reorderDirty: boolean;
  canWrite: boolean;
  onMove: (index: number, delta: number) => void;
  onDrop: (index: number, event: DragEvent<HTMLElement>) => void;
  onDragStart: (index: number) => void;
  onDragEnd: () => void;
  isInternalReorderDrag: (event: DragEvent<HTMLElement>) => boolean;
  onSave: () => void;
  onRetryReload: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2 p-2">
      <p className="px-1 text-xs text-muted-foreground">{t("notes.reorderHelp")}</p>
      <ul aria-label={t("notes.reorderTitle")} className="flex flex-col">
        {reorder.items.map((note, index) => (
          <li
            key={note.id}
            draggable={canWrite && !reorder.saving && !reorder.reloading}
            onDragStart={(event) => {
              onDragStart(index);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", note.id);
              event.dataTransfer.setData(REORDER_DRAG_TYPE, note.id);
            }}
            onDragEnd={onDragEnd}
            onDragOver={(event) => {
              if (
                canWrite &&
                !reorder.saving &&
                !reorder.reloading &&
                isInternalReorderDrag(event)
              ) {
                event.preventDefault();
              }
            }}
            onDrop={(event) => onDrop(index, event)}
            className="flex items-center gap-1 border-b px-1 py-1"
          >
            <span className="min-w-0 flex-1 truncate text-sm">
              {index + 1}. {summaryTitle(t, note.title)}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("notes.reorderUp", { title: summaryTitle(t, note.title) })}
              disabled={!canWrite || reorder.saving || reorder.reloading || index === 0}
              onClick={() => onMove(index, -1)}
            >
              <ChevronUpIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("notes.reorderDown", { title: summaryTitle(t, note.title) })}
              disabled={
                !canWrite ||
                reorder.saving ||
                reorder.reloading ||
                index === reorder.items.length - 1
              }
              onClick={() => onMove(index, 1)}
            >
              <ChevronDownIcon />
            </Button>
          </li>
        ))}
      </ul>
      {reorder.error ? (
        <p role="alert" className="text-sm text-destructive">
          {t(`notes.${reorder.error}`)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {reorder.needsReload ? (
          <Button
            variant="outline"
            onClick={onRetryReload}
            disabled={!canWrite || reorder.saving || reorder.reloading}
          >
            <RefreshCwIcon />
            {t("notes.retry")}
          </Button>
        ) : null}
        <Button
          onClick={onSave}
          disabled={
            !canWrite || reorder.saving || reorder.reloading || reorder.needsReload || !reorderDirty
          }
        >
          <SaveIcon />
          {reorder.saving
            ? t("notes.saving")
            : reorder.reloading
              ? t("notes.loading")
              : t("notes.reorderSave")}
        </Button>
        <Button variant="outline" onClick={onCancel} disabled={reorder.saving}>
          {t("notes.reorderCancel")}
        </Button>
      </div>
    </div>
  );
}
