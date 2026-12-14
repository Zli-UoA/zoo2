import type { TFunction } from "i18next";
import { ArrowLeftIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import {
  NOTE_CONTENT_MAX_CHARS,
  NOTE_TITLE_MAX_CHARS,
  countCodePoints,
  getDeletedNoteExpiresAt,
  trimRustWhitespace,
  validateNoteInput,
  type ChannelNotesApi,
  type NoteDetail,
  type NoteSummary,
} from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import { getAuthSessionGeneration, subscribeAuthSessionEnded } from "../../../lib/auth";
import { Button } from "../../ui/button";
import { ConfirmActionDialog } from "../../ui/confirm-action-dialog";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { MfmContent } from "../messages/MfmContent";
import type { ChannelNotesTab } from "./channelSearch";
import {
  acquireNotesCreateGuard,
  type NotesScopeKey,
  type NotesCreateGuardSnapshot,
} from "./notesCreateGuard";
import {
  INITIAL_NOTES_DRAFT_STATE,
  canSubmitConflictOverwrite,
  isNotesDraftDirty,
  isNotesDraftSaving,
  notesDraftReducer,
  type NotesDraftError,
  type NotesDraftState,
} from "./notesDraftReducer";
import {
  INITIAL_NOTES_REORDER_STATE,
  isNotesReorderActive,
  isNotesReorderDirty,
  isNotesReorderSaving,
  notesReorderReducer,
  type NotesReorderError,
  type NotesReorderState,
} from "./notesReorderReducer";
import { acquireNotesStore, type NotesStoreError } from "./notesStore";
import { deriveSupportedChannelNotesCapabilities } from "./noteAccess";
import { useNotesNavigationGuard } from "./useNotesNavigationGuard";

export interface ChannelNotesScreenProps {
  channelId: string;
  userId: string;
  apiBaseUrl: string;
  api: ChannelNotesApi;
  tab: ChannelNotesTab;
  selectedNoteId?: string;
  canRead: boolean;
  isMember: boolean;
  isMembershipSyncing?: boolean;
  isEncryptionChecking?: boolean;
  isArchived: boolean;
  onNavigateTab: (
    tab: ChannelNotesTab,
    noteId?: string,
    options?: { internal?: boolean; replace?: boolean },
  ) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onNavigationCancel?: () => void;
}

type ConflictState = Extract<NotesDraftState, { kind: "conflict" }>;

type CreateConfirmResult = { status: "matched"; matches: NoteSummary[] } | { status: "noMatch" };

const LIST_SKELETON_ROWS = [0, 1, 2];

function notesDraftErrorText(t: TFunction, error: NotesDraftError): string {
  switch (error) {
    case "titleRequired":
      return t("notes.errorTitleRequired");
    case "titleTooLong":
      return t("notes.errorTitleTooLong");
    case "contentTooLong":
      return t("notes.errorContentTooLong");
    case "nulNotAllowed":
      return t("notes.errorNulNotAllowed");
    case "capacityExceeded":
      return t("notes.errorCapacityExceeded");
    case "conflict":
      return t("notes.errorConflict");
    case "notFound":
      return t("notes.errorNotFound");
    case "forbidden":
      return t("notes.errorForbidden");
    case "network":
      return t("notes.errorNetwork");
    case "unknown":
      return t("notes.errorUnknown");
  }
}

function notesStoreErrorText(t: TFunction, error: NotesStoreError): string {
  switch (error) {
    case "forbidden":
      return t("notes.errorForbidden");
    case "notFound":
      return t("notes.errorNotFound");
    case "conflict":
      return t("notes.errorConflict");
    case "network":
      return t("notes.errorNetwork");
    case "unknown":
      return t("notes.errorUnknown");
  }
}

function notesReorderErrorText(t: TFunction, error: NotesReorderError): string {
  if (error === "orderConflict") return t("notes.reorderConflict");
  if (error === "forbidden") return t("notes.errorForbidden");
  return t("notes.reorderError");
}

function mapSaveError(error: unknown): NotesDraftError {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 403) return "forbidden";
  if (error.status === 404) return "notFound";
  if (error.status === 408) return "network";
  if (error.status >= 500) return "network";
  return "unknown";
}

function mapDeleteError(error: unknown): NotesDraftError {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 403) return "forbidden";
  if (error.status === 404) return "notFound";
  if (error.status === 409) return "conflict";
  if (error.status === 408) return "network";
  if (error.status >= 500) return "network";
  return "unknown";
}

function mapRestoreError(error: unknown): NotesDraftError {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 403) return "forbidden";
  if (error.status === 404) return "notFound";
  if (error.status === 409) return "capacityExceeded";
  if (error.status === 408) return "network";
  if (error.status >= 500) return "network";
  return "unknown";
}

function mapReorderError(error: unknown): NotesReorderError {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 403) return "forbidden";
  if (error.status === 409) return "orderConflict";
  if (error.status === 408) return "network";
  if (error.status >= 500) return "network";
  return "unknown";
}

function NotesListSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {LIST_SKELETON_ROWS.map((row) => (
        <Skeleton key={row} className="h-9 w-full rounded-lg" />
      ))}
    </div>
  );
}

function NoteEditor({
  heading,
  title,
  content,
  error,
  readOnlyHint,
  saving,
  saveDisabled,
  onChangeTitle,
  onChangeContent,
  onSave,
  onCancel,
}: {
  heading: string;
  title: string;
  content: string;
  error: string | null;
  readOnlyHint?: string | null;
  saving: boolean;
  saveDisabled: boolean;
  onChangeTitle: (value: string) => void;
  onChangeContent: (value: string) => void;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const contentId = useId();
  const titleHintId = `${titleId}-hint`;
  const titleCounter = countCodePoints(trimRustWhitespace(title));
  const contentCounter = countCodePoints(content);
  return (
    <div className="flex flex-col gap-4 p-4">
      <h2 className="text-lg font-semibold">{heading}</h2>
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={titleId} className="text-sm font-medium">
            {t("notes.titleLabel")}
          </label>
          <span className="text-xs text-muted-foreground">
            {t("notes.titleCounter", {
              length: titleCounter,
              max: NOTE_TITLE_MAX_CHARS,
            })}
          </span>
        </div>
        <Input
          id={titleId}
          value={title}
          onChange={(event) => onChangeTitle(event.currentTarget.value)}
          aria-describedby={titleHintId}
          disabled={saving}
        />
        <p id={titleHintId} className="text-xs text-muted-foreground">
          {t("notes.titleHint", { max: NOTE_TITLE_MAX_CHARS })}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={contentId} className="text-sm font-medium">
            {t("notes.contentLabel")}
          </label>
          <span className="text-xs text-muted-foreground">
            {t("notes.contentCounter", {
              length: contentCounter,
              max: NOTE_CONTENT_MAX_CHARS,
            })}
          </span>
        </div>
        <Textarea
          id={contentId}
          value={content}
          onChange={(event) => onChangeContent(event.currentTarget.value)}
          disabled={saving}
        />
      </div>
      {readOnlyHint ? (
        <p role="alert" className="text-sm text-destructive">
          {readOnlyHint}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void onSave()} disabled={saveDisabled}>
          {saving ? t("notes.saving") : t("notes.save")}
        </Button>
        <Button variant="outline" onClick={onCancel} disabled={saving}>
          {t("notes.cancel")}
        </Button>
      </div>
    </div>
  );
}

function ConflictPanel({
  state,
  canRead = true,
  canWrite,
  canReloadLatest = true,
  accessRevoked = false,
  readOnlyHint,
  onOverwrite,
  onApplyLatest,
  onReloadLatest,
  onDiscard,
}: {
  state: ConflictState;
  canRead?: boolean;
  canWrite: boolean;
  canReloadLatest?: boolean;
  accessRevoked?: boolean;
  readOnlyHint?: string | null;
  onOverwrite: () => void | Promise<void>;
  onApplyLatest: () => void;
  onReloadLatest: () => void | Promise<void>;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  const canShowLatest = canRead && !accessRevoked;
  const latest = canShowLatest && state.latestStatus === "ready" ? state.latestNote : null;
  const canOverwrite = canSubmitConflictOverwrite(state) && canWrite && canShowLatest;
  const canApplyLatest = canSubmitConflictOverwrite(state) && canShowLatest;
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">{t("notes.conflictHeading")}</h2>
        <p className="text-sm text-muted-foreground">{t("notes.conflictDescription")}</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <section className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium">{t("notes.yourDraft")}</h3>
          <h4 className="break-words text-sm font-semibold">{state.title}</h4>
          <div className="mfm-body max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm leading-relaxed">
            <MfmContent content={state.content} interactive={false} />
          </div>
        </section>
        <section className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
          <h3 className="text-sm font-medium">{t("notes.latestVersion")}</h3>
          {!canShowLatest ? (
            <p className="text-sm text-muted-foreground">
              {t("notes.conflictStaleAfterAccessLoss")}
            </p>
          ) : state.latestStatus === "loading" ? (
            <p className="text-sm text-muted-foreground">{t("notes.conflictLoading")}</p>
          ) : state.latestStatus === "notFound" ? (
            <p className="text-sm text-muted-foreground">{t("notes.conflictNotFound")}</p>
          ) : state.latestStatus === "staleAfterAccessLoss" ? (
            <p className="text-sm text-muted-foreground">
              {t("notes.conflictStaleAfterAccessLoss")}
            </p>
          ) : latest ? (
            <>
              <h4 className="break-words text-sm font-semibold">{latest.title}</h4>
              <div className="mfm-body max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm leading-relaxed">
                <MfmContent content={latest.content} interactive={false} />
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t("notes.conflictFetchError")}</p>
          )}
        </section>
      </div>
      {readOnlyHint ? (
        <p role="alert" className="text-sm text-destructive">
          {readOnlyHint}
        </p>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {notesDraftErrorText(t, state.error)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void onOverwrite()} disabled={!canOverwrite}>
          {t("notes.overwrite")}
        </Button>
        <Button variant="outline" onClick={onApplyLatest} disabled={!canApplyLatest}>
          {t("notes.applyLatest")}
        </Button>
        {canShowLatest &&
        (state.latestStatus === "staleAfterAccessLoss" || state.latestStatus === "error") ? (
          <Button
            variant="outline"
            disabled={!canReloadLatest}
            onClick={() => void onReloadLatest()}
          >
            {t("notes.reloadLatest")}
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onDiscard}>
          {t("notes.discard")}
        </Button>
      </div>
    </div>
  );
}

function ReorderPanel({
  state,
  canWrite,
  readOnlyHint,
  getTitle,
  onMoveUp,
  onMoveDown,
  onReset,
  onSave,
  onCancel,
  onReload,
}: {
  state: NotesReorderState;
  canWrite: boolean;
  readOnlyHint?: string | null;
  getTitle: (id: string) => string;
  onMoveUp: (index: number) => void;
  onMoveDown: (index: number) => void;
  onReset: () => void;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
  onReload: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  if (state.kind === "idle") return null;
  if (state.kind === "preparing") {
    return (
      <div className="flex flex-col gap-3 p-4">
        <h2 className="text-lg font-semibold">{t("notes.reorderHeading")}</h2>
        {readOnlyHint ? (
          <p role="alert" className="text-sm text-destructive">
            {readOnlyHint}
          </p>
        ) : (
          <NotesListSkeleton />
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" onClick={onCancel}>
            {t("notes.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  const canMove = state.kind === "ready" && canWrite;
  const dirty = isNotesReorderDirty(state);
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">{t("notes.reorderHeading")}</h2>
        <p className="text-sm text-muted-foreground">{t("notes.reorderHint")}</p>
      </div>
      {readOnlyHint ? (
        <p role="alert" className="text-sm text-destructive">
          {readOnlyHint}
        </p>
      ) : null}
      {state.kind === "conflict" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm"
        >
          <span className="min-w-0 flex-1">{t("notes.reorderConflict")}</span>
          <Button variant="outline" size="sm" disabled={!canWrite} onClick={() => void onReload()}>
            {t("notes.reload")}
          </Button>
        </div>
      ) : state.kind === "ready" && state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {notesReorderErrorText(t, state.error)}
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {state.draftIds.map((id, index) => {
          const title = getTitle(id);
          return (
            <li
              key={id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-2"
            >
              <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
              <span className="flex gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={t("notes.moveUpNote", { title })}
                  disabled={!canMove || index === 0}
                  onClick={() => onMoveUp(index)}
                >
                  {t("notes.moveUp")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={t("notes.moveDownNote", { title })}
                  disabled={!canMove || index === state.draftIds.length - 1}
                  onClick={() => onMoveDown(index)}
                >
                  {t("notes.moveDown")}
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={() => void onSave()}
          disabled={!canWrite || state.kind !== "ready" || !dirty}
        >
          {t("notes.saveOrder")}
        </Button>
        <Button
          variant="outline"
          onClick={onReset}
          disabled={!canWrite || state.kind !== "ready" || (!dirty && state.error === null)}
        >
          {t("notes.reset")}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={state.kind === "saving"}>
          {t("notes.cancel")}
        </Button>
      </div>
    </div>
  );
}

function CreateGuardBanner({
  snapshot,
  confirmResult,
  confirmDisabled = false,
  onConfirm,
  onOpenExistingNote,
}: {
  snapshot: NotesCreateGuardSnapshot;
  confirmResult: CreateConfirmResult | null;
  confirmDisabled?: boolean;
  onConfirm: () => void | Promise<void>;
  onOpenExistingNote: (noteId: string) => void;
}) {
  const { t } = useTranslation();
  if (snapshot.needsFullPageConfirm) {
    return (
      <div className="mx-4 mt-3 flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3">
        <p className="text-sm">{t("notes.unknownOutcomeNotice")}</p>
        <Button
          variant="outline"
          size="sm"
          disabled={snapshot.confirming || confirmDisabled}
          onClick={() => void onConfirm()}
        >
          {t("notes.confirmList")}
        </Button>
      </div>
    );
  }
  if (!confirmResult) return null;
  if (confirmResult.status === "matched") {
    return (
      <div
        role="status"
        className="mx-4 mt-3 flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3"
      >
        <p className="text-sm">{t("notes.confirmListMatchFound")}</p>
        <div className="flex flex-wrap gap-2">
          {confirmResult.matches.map((match) => (
            <Button
              key={match.id}
              variant="outline"
              size="sm"
              onClick={() => onOpenExistingNote(match.id)}
            >
              {confirmResult.matches.length === 1
                ? t("notes.openExistingNote")
                : `${t("notes.openExistingNote")}: ${match.title}`}
            </Button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div role="status" className="mx-4 mt-3 rounded-lg border border-border bg-muted/40 p-3">
      <p className="text-sm">{t("notes.confirmListNoMatch")}</p>
    </div>
  );
}

export function ChannelNotesScreen({
  channelId,
  userId,
  apiBaseUrl,
  api,
  tab,
  selectedNoteId,
  canRead,
  isMember,
  isMembershipSyncing = false,
  isEncryptionChecking = false,
  isArchived,
  onNavigateTab,
  onDirtyChange,
  onNavigationCancel,
}: ChannelNotesScreenProps) {
  const { t, i18n } = useTranslation();
  const authSessionGeneration = useSyncExternalStore(
    subscribeAuthSessionEnded,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const scope = useMemo<NotesScopeKey>(
    () => ({
      apiBaseUrl,
      authSessionGeneration,
      userId,
      channelId,
    }),
    [apiBaseUrl, authSessionGeneration, userId, channelId],
  );
  const store = useMemo(() => acquireNotesStore(scope, api), [scope, api]);
  const createGuard = useMemo(() => acquireNotesCreateGuard(scope), [scope]);
  const subscribeStore = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getStoreSnapshot = useCallback(() => store.getSnapshot(), [store]);
  const subscribeCreateGuard = useCallback(
    (listener: () => void) => createGuard.subscribe(listener),
    [createGuard],
  );
  const getCreateGuardSnapshot = useCallback(() => createGuard.getSnapshot(), [createGuard]);
  const snapshot = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);
  const createGuardSnapshot = useSyncExternalStore(
    subscribeCreateGuard,
    getCreateGuardSnapshot,
    getCreateGuardSnapshot,
  );
  const [draft, dispatchDraft] = useReducer(notesDraftReducer, INITIAL_NOTES_DRAFT_STATE);
  const [reorder, dispatchReorder] = useReducer(notesReorderReducer, INITIAL_NOTES_REORDER_STATE);
  const [createConfirmResult, setCreateConfirmResult] = useState<CreateConfirmResult | null>(null);

  const { canViewDeleted, canWrite } = deriveSupportedChannelNotesCapabilities({
    canRead,
    isMember,
    isArchived,
  });
  const effectiveCanWrite = canWrite && !snapshot.accessRevoked;
  const effectiveCanRestore = effectiveCanWrite && !snapshot.deletedAccessRevoked;
  const canSubmitWrite = effectiveCanWrite && !isEncryptionChecking;
  const canSubmitRestore = effectiveCanRestore && !isEncryptionChecking;
  const saving = isNotesDraftSaving(draft) || isNotesReorderSaving(reorder);
  const dirty = isNotesDraftDirty(draft) || isNotesReorderDirty(reorder);
  const navGuard = useNotesNavigationGuard({ canRead, saving, dirty });

  const requestIdRef = useRef<number>(1);
  const mountedRef = useRef(true);
  const redirectedDeletedRef = useRef(false);
  const confirmNavigationRef = useRef(false);
  const reorderPrepareAbortRef = useRef<AbortController | null>(null);
  const selectionRef = useRef<{ tab: ChannelNotesTab; noteId: string | undefined }>({
    tab,
    noteId: selectedNoteId,
  });
  const tabsIdPrefix = useId();
  const activeTabId = `${tabsIdPrefix}-active-tab`;
  const deletedTabId = `${tabsIdPrefix}-deleted-tab`;
  const tabPanelId = `${tabsIdPrefix}-panel`;
  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const deletedTabRef = useRef<HTMLButtonElement | null>(null);
  const pendingTabFocusRef = useRef<ChannelNotesTab | null>(null);
  const detailBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const noteItemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevFocusSelectionRef = useRef<{ tab: ChannelNotesTab; noteId: string | undefined }>({
    tab,
    noteId: selectedNoteId,
  });
  const pendingFocusRef = useRef<
    | { kind: "detail"; noteId: string }
    | { kind: "list"; tab: ChannelNotesTab; noteId: string }
    | null
  >(null);

  const allocateRequestId = () => {
    const id = requestIdRef.current;
    requestIdRef.current += 1;
    return id;
  };

  const abortReorderPrepare = useCallback(() => {
    reorderPrepareAbortRef.current?.abort();
    reorderPrepareAbortRef.current = null;
  }, []);

  const cancelReorder = useCallback(() => {
    abortReorderPrepare();
    dispatchReorder({ type: "CANCEL" });
  }, [abortReorderPrepare]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reorderPrepareAbortRef.current?.abort();
      reorderPrepareAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!navGuard.showConfirmDialog) {
      confirmNavigationRef.current = false;
    }
  }, [navGuard.showConfirmDialog]);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (pendingTabFocusRef.current === tab) {
      pendingTabFocusRef.current = null;
      (tab === "active" ? activeTabRef : deletedTabRef).current?.focus();
    }
  }, [tab]);

  useEffect(() => {
    if (draft.kind !== "creating") {
      setCreateConfirmResult(null);
    }
  }, [draft.kind]);

  useEffect(() => {
    const prev = selectionRef.current;
    if (prev.tab === tab && prev.noteId === selectedNoteId) return;
    selectionRef.current = { tab, noteId: selectedNoteId };
    if (!saving) {
      dispatchDraft({ type: "RESET" });
      cancelReorder();
    }
  }, [tab, selectedNoteId, saving, cancelReorder]);

  useEffect(() => {
    if (!canRead || isEncryptionChecking) return;
    if (tab === "active") {
      void store.refreshActive();
      return;
    }
    if (canViewDeleted) void store.refreshDeleted();
  }, [store, canRead, isEncryptionChecking, tab, canViewDeleted]);

  const autoReloadedDetailVersionRef = useRef<{ noteId: string; version: number } | null>(null);
  const activeSummaryVersion =
    tab === "active" && selectedNoteId !== undefined
      ? store.activeSummaries.get(selectedNoteId)?.version
      : undefined;
  const activeDetailVersion =
    tab === "active" && selectedNoteId !== undefined
      ? store.activeDetails.get(selectedNoteId)?.version
      : undefined;
  const activeDetailLoadStatus =
    tab === "active" && selectedNoteId !== undefined
      ? snapshot.activeDetailStates[selectedNoteId]?.status
      : undefined;

  useEffect(() => {
    if (!canRead || isEncryptionChecking || selectedNoteId === undefined) return;
    if (tab === "active") {
      void store.loadActiveDetail(selectedNoteId);
      return;
    }
    if (canViewDeleted) void store.loadDeletedDetail(selectedNoteId);
  }, [store, canRead, isEncryptionChecking, tab, selectedNoteId, canViewDeleted]);

  useEffect(() => {
    if (
      !canRead ||
      isEncryptionChecking ||
      tab !== "active" ||
      selectedNoteId === undefined ||
      draft.kind !== "idle" ||
      isNotesReorderActive(reorder) ||
      activeSummaryVersion === undefined ||
      activeDetailVersion === undefined
    ) {
      return;
    }
    if (activeSummaryVersion <= activeDetailVersion) {
      if (autoReloadedDetailVersionRef.current?.noteId === selectedNoteId) {
        autoReloadedDetailVersionRef.current = null;
      }
      return;
    }
    if (activeDetailLoadStatus === "loading") return;
    const lastAuto = autoReloadedDetailVersionRef.current;
    if (lastAuto?.noteId === selectedNoteId && lastAuto.version === activeSummaryVersion) {
      return;
    }
    autoReloadedDetailVersionRef.current = {
      noteId: selectedNoteId,
      version: activeSummaryVersion,
    };
    void store.loadActiveDetail(selectedNoteId, { force: true });
  }, [
    store,
    canRead,
    isEncryptionChecking,
    tab,
    selectedNoteId,
    draft.kind,
    reorder,
    activeSummaryVersion,
    activeDetailVersion,
    activeDetailLoadStatus,
  ]);

  useEffect(() => {
    if (effectiveCanWrite || isMembershipSyncing || isEncryptionChecking) return;
    dispatchDraft({ type: "WRITE_ACCESS_LOST" });
  }, [effectiveCanWrite, isMembershipSyncing, isEncryptionChecking]);

  const viewedActiveNoteId =
    canRead &&
    !isEncryptionChecking &&
    tab === "active" &&
    selectedNoteId !== undefined &&
    draft.kind === "idle" &&
    !isNotesReorderActive(reorder)
      ? selectedNoteId
      : undefined;
  const viewedActiveNoteIdRef = useRef<string | undefined>(viewedActiveNoteId);
  viewedActiveNoteIdRef.current = viewedActiveNoteId;

  useEffect(() => {
    return store.attachVisibilityRefresh({
      canReadDeleted: () => isMember,
      getViewedActiveNoteId: () => viewedActiveNoteIdRef.current,
    });
  }, [store, isMember]);

  useEffect(() => {
    const paused = isNotesReorderActive(reorder) || isEncryptionChecking;
    store.setVisibilityRefreshPaused(paused);
    return () => store.setVisibilityRefreshPaused(false);
  }, [store, reorder, isEncryptionChecking]);

  useEffect(() => {
    if (tab !== "deleted" || canViewDeleted || isMembershipSyncing || isEncryptionChecking) {
      redirectedDeletedRef.current = false;
      return;
    }
    if (redirectedDeletedRef.current) return;
    redirectedDeletedRef.current = true;
    void navGuard.runInternalNavigation(() =>
      onNavigateTab("active", undefined, { internal: true, replace: true }),
    );
  }, [
    tab,
    canViewDeleted,
    isMembershipSyncing,
    isEncryptionChecking,
    navGuard.runInternalNavigation,
    onNavigateTab,
  ]);

  const openNote = (noteId: string) => {
    if (saving) return;
    void navGuard.runInternalNavigation(() => onNavigateTab(tab, noteId, { internal: true }));
  };

  const closeDetail = () => {
    if (saving) return;
    void navGuard.runInternalNavigation(() => onNavigateTab(tab, undefined, { internal: true }));
  };

  const selectTab = (nextTab: ChannelNotesTab) => {
    if (nextTab === tab || saving) return;
    if (dirty) {
      void onNavigateTab(nextTab, undefined);
      return;
    }
    dispatchDraft({ type: "RESET" });
    cancelReorder();
    void navGuard.runInternalNavigation(() =>
      onNavigateTab(nextTab, undefined, { internal: true }),
    );
  };

  const handleNotesTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canViewDeleted) return;
    let target: ChannelNotesTab | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      target = tab === "active" ? "deleted" : "active";
    } else if (event.key === "Home") {
      target = "active";
    } else if (event.key === "End") {
      target = "deleted";
    }
    if (!target) return;
    event.preventDefault();
    if (target === tab) {
      pendingTabFocusRef.current = null;
      (target === "active" ? activeTabRef : deletedTabRef).current?.focus();
      return;
    }
    if (saving) return;
    if (dirty) {
      pendingTabFocusRef.current = target;
    } else {
      pendingTabFocusRef.current = null;
      (target === "active" ? activeTabRef : deletedTabRef).current?.focus();
    }
    selectTab(target);
  };

  const startCreate = () => {
    if (!canSubmitWrite) return;
    dispatchDraft({ type: "START_CREATE" });
  };

  const resolveConflictLatest = async (noteId: string, requestId: number) => {
    if (isEncryptionChecking) return;
    const latest = await store.loadActiveDetail(noteId, { force: true });
    if (latest) {
      dispatchDraft({ type: "CONFLICT_FETCH_SUCCEEDED", requestId, latestNote: latest });
      return;
    }
    const detailState = store.getSnapshot().activeDetailStates[noteId];
    if (detailState?.status === "notFound") {
      dispatchDraft({ type: "CONFLICT_FETCH_NOT_FOUND", requestId });
      return;
    }
    dispatchDraft({
      type: "CONFLICT_FETCH_FAILED",
      requestId,
      error: detailState?.error ?? "network",
    });
  };

  const submitSave = async () => {
    if (!canSubmitWrite) return;
    if (draft.kind !== "creating" && draft.kind !== "editing" && draft.kind !== "conflict") {
      return;
    }
    if (draft.kind === "conflict" && !canSubmitConflictOverwrite(draft)) {
      return;
    }
    const requestId = allocateRequestId();
    const validation = validateNoteInput({ title: draft.title, content: draft.content });
    if (!validation.ok) {
      dispatchDraft({ type: "SET_ERROR", error: validation.error });
      return;
    }
    if (draft.kind === "creating") {
      if (createGuard.isBlocked()) return;
      const token = createGuard.beginCreate(trimRustWhitespace(draft.title));
      if (token.id === 0) return;
      dispatchDraft({ type: "SUBMIT_SAVE", requestId });
      let created: NoteDetail;
      try {
        created = await api.createNote(
          channelId,
          { title: draft.title, content: draft.content },
          {},
        );
      } catch (error) {
        const known =
          error instanceof ApiError &&
          (error.status === 400 ||
            error.status === 403 ||
            error.status === 404 ||
            error.status === 409 ||
            error.status === 422);
        if (known) {
          createGuard.finishKnown(token);
          const mapped: NotesDraftError =
            error.status === 409
              ? "capacityExceeded"
              : error.status === 403
                ? "forbidden"
                : "unknown";
          dispatchDraft({ type: "SAVE_FAILED", requestId, error: mapped });
        } else {
          createGuard.finishUnknown(token);
          dispatchDraft({ type: "SAVE_FAILED", requestId, error: "network" });
        }
        return;
      }
      createGuard.finishKnown(token);
      const shouldRefreshActive = store.getSnapshot().activeStatus !== "ready";
      store.applyCreatedNote(created);
      if (shouldRefreshActive) {
        void store.refreshActive();
      }
      dispatchDraft({ type: "SAVE_SUCCEEDED", requestId });
      if (mountedRef.current) {
        await navGuard.runInternalNavigation(() =>
          onNavigateTab("active", created.id, { internal: true }),
        );
      }
      return;
    }

    const noteId = draft.noteId;
    const version = draft.kind === "conflict" ? draft.latestNote.version : draft.baseVersion;
    dispatchDraft({ type: "SUBMIT_SAVE", requestId });
    let updated: NoteDetail;
    try {
      updated = await api.updateNote(
        channelId,
        noteId,
        { title: draft.title, content: draft.content, version },
        {},
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const fetchLatestRequestId = allocateRequestId();
        dispatchDraft({
          type: "SAVE_CONFLICT",
          requestId,
          fetchLatestRequestId,
        });
        void resolveConflictLatest(noteId, fetchLatestRequestId);
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        store.applyActiveNoteNotFound(noteId);
      }
      dispatchDraft({ type: "SAVE_FAILED", requestId, error: mapSaveError(error) });
      return;
    }
    store.applyUpdatedNote(updated);
    dispatchDraft({ type: "SAVE_SUCCEEDED", requestId });
  };

  const openDeleteConfirm = () => {
    if (!canSubmitWrite || selectedNoteId === undefined) return;
    const detailState = store.getSnapshot().activeDetailStates[selectedNoteId];
    if (detailState?.status === "loading" || detailState?.status === "error") return;
    const detail = store.activeDetails.get(selectedNoteId);
    if (!detail) return;
    dispatchDraft({
      type: "OPEN_DELETE_CONFIRM",
      noteId: detail.id,
      version: detail.version,
      title: detail.title,
    });
  };

  const confirmDelete = async () => {
    if (
      !canSubmitWrite ||
      draft.kind !== "deleteConfirm" ||
      draft.submitting ||
      draft.error === "conflict"
    ) {
      return;
    }
    const { noteId, pinnedVersion } = draft;
    const requestId = allocateRequestId();
    dispatchDraft({ type: "SUBMIT_DELETE", requestId });
    try {
      await api.deleteNote(channelId, noteId, { version: pinnedVersion }, {});
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        const outcome = await store.verifyActiveNoteDeleted(noteId);
        if (outcome.kind === "revoked") {
          dispatchDraft({ type: "DELETE_SUCCEEDED", requestId });
          return;
        }
        if (outcome.kind === "error") {
          dispatchDraft({
            type: "DELETE_FAILED",
            requestId,
            error: mapDeleteError(outcome.error),
          });
          return;
        }
        dispatchDraft({ type: "DELETE_SUCCEEDED", requestId });
        if (
          mountedRef.current &&
          selectionRef.current.tab === "active" &&
          selectionRef.current.noteId === noteId
        ) {
          await navGuard.runInternalNavigation(() =>
            onNavigateTab("active", undefined, { internal: true }),
          );
        }
        return;
      }
      if (error instanceof ApiError && error.status === 409) {
        dispatchDraft({
          type: "DELETE_FAILED",
          requestId,
          error: "conflict",
        });
        void store.loadActiveDetail(noteId, { force: true });
        return;
      }
      dispatchDraft({
        type: "DELETE_FAILED",
        requestId,
        error: mapDeleteError(error),
      });
      return;
    }
    store.applyDeletedNote(noteId);
    dispatchDraft({ type: "DELETE_SUCCEEDED", requestId });
    if (mountedRef.current) {
      await navGuard.runInternalNavigation(() =>
        onNavigateTab("active", undefined, { internal: true }),
      );
    }
  };

  const restoreNote = async () => {
    if (!canSubmitRestore || selectedNoteId === undefined) return;
    const detail = store.deletedDetails.get(selectedNoteId);
    if (!detail) return;
    const noteId = detail.id;
    const requestId = allocateRequestId();
    dispatchDraft({ type: "START_RESTORE", noteId, requestId });
    let restored: NoteDetail;
    try {
      restored = await api.restoreNote(channelId, noteId, {});
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        try {
          const existingActive = await api.getNote(channelId, noteId, {});
          store.applyRestoredNote(existingActive);
          dispatchDraft({ type: "RESTORE_SUCCEEDED", requestId });
          const selection = selectionRef.current;
          if (mountedRef.current && selection.tab === "deleted" && selection.noteId === noteId) {
            await navGuard.runInternalNavigation(() =>
              onNavigateTab("active", existingActive.id, { internal: true }),
            );
          }
          return;
        } catch (probeError) {
          if (probeError instanceof ApiError && probeError.status === 404) {
            store.applyDeletedNoteNotFound(noteId);
            dispatchDraft({
              type: "RESTORE_FAILED",
              requestId,
              error: "notFound",
            });
          } else {
            dispatchDraft({
              type: "RESTORE_FAILED",
              requestId,
              error: mapSaveError(probeError),
            });
          }
          return;
        }
      }
      dispatchDraft({
        type: "RESTORE_FAILED",
        requestId,
        error: mapRestoreError(error),
      });
      return;
    }
    store.applyRestoredNote(restored);
    dispatchDraft({ type: "RESTORE_SUCCEEDED", requestId });
    const selection = selectionRef.current;
    if (mountedRef.current && selection.tab === "deleted" && selection.noteId === noteId) {
      await navGuard.runInternalNavigation(() =>
        onNavigateTab("active", restored.id, { internal: true }),
      );
    }
  };

  const prepareReorder = async () => {
    if (!canSubmitWrite) return;
    abortReorderPrepare();
    const controller = new AbortController();
    reorderPrepareAbortRef.current = controller;
    const requestId = allocateRequestId();
    dispatchReorder({ type: "START_PREPARE", requestId });
    try {
      const { completed, notes } = await store.collectAllActivePagesWithStatus({
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!completed) {
        dispatchReorder({ type: "PREPARE_FAILED", requestId });
        return;
      }
      dispatchReorder({
        type: "PREPARE_SUCCEEDED",
        requestId,
        noteIds: notes.map((note) => note.id),
      });
    } catch {
      if (controller.signal.aborted) return;
      dispatchReorder({ type: "PREPARE_FAILED", requestId });
    } finally {
      if (reorderPrepareAbortRef.current === controller) {
        reorderPrepareAbortRef.current = null;
      }
    }
  };

  const submitReorder = async () => {
    if (!canSubmitWrite || reorder.kind !== "ready") return;
    const expectedIds = [...reorder.expectedIds];
    const draftIds = [...reorder.draftIds];
    const requestId = allocateRequestId();
    dispatchReorder({ type: "SUBMIT_SAVE", requestId });
    try {
      await api.reorderNotes(channelId, { expected_note_ids: expectedIds, note_ids: draftIds }, {});
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        dispatchReorder({ type: "SAVE_CONFLICT", requestId });
        return;
      }
      dispatchReorder({
        type: "SAVE_FAILED",
        requestId,
        error: mapReorderError(error),
      });
      return;
    }
    store.applyReorderedIds(draftIds);
    dispatchReorder({ type: "SAVE_SUCCEEDED", requestId });
    void store.refreshActive();
  };

  const confirmFullPageList = async () => {
    if (isEncryptionChecking) return;
    const token = createGuard.beginConfirmScan();
    if (!token) return;
    setCreateConfirmResult(null);
    let completed = false;
    let notes: NoteSummary[] = [];
    try {
      const result = await store.collectAllActivePagesWithStatus();
      completed = result.completed;
      notes = result.notes;
    } finally {
      const confirmed = createGuard.completeConfirmScan(token, completed);
      if (confirmed && mountedRef.current && token.unknownTitles.length > 0) {
        const targetTitles = new Set(token.unknownTitles);
        const matches = notes.filter((note) => targetTitles.has(trimRustWhitespace(note.title)));
        setCreateConfirmResult(
          matches.length > 0 ? { status: "matched", matches } : { status: "noMatch" },
        );
      }
    }
  };

  const openExistingNote = (noteId: string) => {
    setCreateConfirmResult(null);
    dispatchDraft({ type: "RESET" });
    void navGuard.runInternalNavigation(() => onNavigateTab("active", noteId, { internal: true }));
  };

  const createBlocked =
    createGuardSnapshot.pendingCount > 0 ||
    createGuardSnapshot.needsFullPageConfirm ||
    isNotesReorderActive(reorder);
  const draftBusy =
    draft.kind === "creating" || draft.kind === "editing" || isNotesDraftSaving(draft);

  const activeDetail =
    tab === "active" && selectedNoteId !== undefined
      ? store.activeDetails.get(selectedNoteId)
      : undefined;
  const deletedDetail =
    tab === "deleted" && selectedNoteId !== undefined
      ? store.deletedDetails.get(selectedNoteId)
      : undefined;
  const activeDetailState =
    selectedNoteId !== undefined ? snapshot.activeDetailStates[selectedNoteId] : undefined;
  const deletedDetailState =
    selectedNoteId !== undefined ? snapshot.deletedDetailStates[selectedNoteId] : undefined;

  useEffect(() => {
    const prev = prevFocusSelectionRef.current;
    if (prev.tab !== tab || prev.noteId !== selectedNoteId) {
      prevFocusSelectionRef.current = { tab, noteId: selectedNoteId };
      if (selectedNoteId !== undefined) {
        pendingFocusRef.current = { kind: "detail", noteId: selectedNoteId };
      } else if (prev.noteId !== undefined && prev.tab === tab) {
        pendingFocusRef.current = { kind: "list", tab, noteId: prev.noteId };
      } else {
        pendingFocusRef.current = null;
      }
    }

    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (draft.kind !== "idle" || isNotesReorderActive(reorder)) {
      pendingFocusRef.current = null;
      return;
    }

    if (pending.kind === "detail") {
      if (detailBackButtonRef.current) {
        detailBackButtonRef.current.focus();
        pendingFocusRef.current = null;
      }
      return;
    }

    const listStillLoading =
      pending.tab === "active"
        ? !snapshot.accessRevoked &&
          snapshot.activeOrderIds.length === 0 &&
          (snapshot.activeStatus === "loading" || snapshot.activeStatus === "idle")
        : !snapshot.deletedAccessRevoked &&
          snapshot.deletedOrderIds.length === 0 &&
          (snapshot.deletedStatus === "loading" || snapshot.deletedStatus === "idle");
    if (listStillLoading) return;

    const target =
      noteItemRefs.current.get(pending.noteId) ??
      (pending.tab === "deleted" ? deletedTabRef.current : activeTabRef.current);
    target?.focus();
    pendingFocusRef.current = null;
  }, [
    tab,
    selectedNoteId,
    activeDetail,
    activeDetailState?.status,
    deletedDetail,
    deletedDetailState?.status,
    snapshot.accessRevoked,
    snapshot.deletedAccessRevoked,
    snapshot.activeOrderIds,
    snapshot.deletedOrderIds,
    snapshot.activeStatus,
    snapshot.deletedStatus,
    draft.kind,
    reorder,
  ]);

  const readOnlyHint = snapshot.accessRevoked
    ? t("notes.accessRevoked")
    : isArchived
      ? t("notes.readOnlyArchived")
      : !canRead && !isMembershipSyncing
        ? t("notes.noAccess")
        : !isMember && !isMembershipSyncing
          ? t("notes.readOnlyMembersOnly")
          : null;
  const editorReadOnlyHint = !effectiveCanWrite
    ? (readOnlyHint ?? (isMembershipSyncing ? null : t("notes.errorForbidden")))
    : null;

  const renderActiveDetail = () => {
    if (selectedNoteId === undefined) return null;
    if (snapshot.accessRevoked) {
      return (
        <div className="flex flex-col gap-3 p-4">
          <Button
            ref={detailBackButtonRef}
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={closeDetail}
            disabled={saving}
          >
            <ArrowLeftIcon aria-hidden="true" />
            {t("notes.backToList")}
          </Button>
          <p role="alert" className="text-sm text-destructive">
            {t("notes.accessRevoked")}
          </p>
        </div>
      );
    }
    if (!activeDetail) {
      if (activeDetailState?.status === "notFound") {
        return (
          <div className="flex flex-col gap-3 p-4">
            <Button
              ref={detailBackButtonRef}
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={closeDetail}
              disabled={saving}
            >
              <ArrowLeftIcon aria-hidden="true" />
              {t("notes.backToList")}
            </Button>
            <p className="text-sm text-muted-foreground">{t("notes.notFound")}</p>
          </div>
        );
      }
      if (activeDetailState?.status === "error") {
        return (
          <div className="flex flex-col gap-3 p-4">
            <Button
              ref={detailBackButtonRef}
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={closeDetail}
              disabled={saving}
            >
              <ArrowLeftIcon aria-hidden="true" />
              {t("notes.backToList")}
            </Button>
            <p role="alert" className="text-sm text-destructive">
              {notesStoreErrorText(t, activeDetailState.error ?? "unknown")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={isEncryptionChecking}
              onClick={() => {
                if (!isEncryptionChecking)
                  void store.loadActiveDetail(selectedNoteId, { force: true });
              }}
            >
              {t("notes.retry")}
            </Button>
          </div>
        );
      }
      return (
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-24 w-full" />
        </div>
      );
    }
    const detailReloading = activeDetailState?.status === "loading";
    const detailReloadFailed = activeDetailState?.status === "error";
    const detailActionDisabled =
      saving || detailReloading || detailReloadFailed || isEncryptionChecking;
    return (
      <div className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            ref={detailBackButtonRef}
            variant="ghost"
            size="sm"
            onClick={closeDetail}
            disabled={saving}
          >
            <ArrowLeftIcon aria-hidden="true" />
            {t("notes.backToList")}
          </Button>
          {effectiveCanWrite ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (canSubmitWrite) dispatchDraft({ type: "START_EDIT", note: activeDetail });
                }}
                disabled={detailActionDisabled}
              >
                {t("notes.edit")}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={openDeleteConfirm}
                disabled={detailActionDisabled}
              >
                {t("notes.delete")}
              </Button>
            </div>
          ) : null}
        </div>
        {detailReloadFailed ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-3">
            <p role="alert" className="min-w-0 flex-1 text-sm text-destructive">
              {notesStoreErrorText(t, activeDetailState.error ?? "unknown")}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={isEncryptionChecking}
              onClick={() => {
                if (!isEncryptionChecking)
                  void store.loadActiveDetail(selectedNoteId, { force: true });
              }}
            >
              {t("notes.retry")}
            </Button>
          </div>
        ) : null}
        <h2 className="break-words text-lg font-semibold">{activeDetail.title}</h2>
        <div className="mfm-body whitespace-pre-wrap break-words text-sm leading-relaxed">
          <MfmContent content={activeDetail.content} interactive={false} />
        </div>
        {readOnlyHint ? <p className="text-sm text-muted-foreground">{readOnlyHint}</p> : null}
      </div>
    );
  };

  const renderDeletedDetail = () => {
    if (selectedNoteId === undefined) return null;
    if (snapshot.deletedAccessRevoked) {
      return (
        <div className="flex flex-col gap-3 p-4">
          <Button
            ref={detailBackButtonRef}
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={closeDetail}
            disabled={saving}
          >
            <ArrowLeftIcon aria-hidden="true" />
            {t("notes.backToList")}
          </Button>
          <p role="alert" className="text-sm text-destructive">
            {t("notes.deletedAccessRevoked")}
          </p>
        </div>
      );
    }
    if (!deletedDetail) {
      if (deletedDetailState?.status === "notFound") {
        return (
          <div className="flex flex-col gap-3 p-4">
            <Button
              ref={detailBackButtonRef}
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={closeDetail}
              disabled={saving}
            >
              <ArrowLeftIcon aria-hidden="true" />
              {t("notes.backToList")}
            </Button>
            <p className="text-sm text-muted-foreground">{t("notes.notFound")}</p>
          </div>
        );
      }
      if (deletedDetailState?.status === "error") {
        return (
          <div className="flex flex-col gap-3 p-4">
            <Button
              ref={detailBackButtonRef}
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={closeDetail}
              disabled={saving}
            >
              <ArrowLeftIcon aria-hidden="true" />
              {t("notes.backToList")}
            </Button>
            <p role="alert" className="text-sm text-destructive">
              {notesStoreErrorText(t, deletedDetailState.error ?? "unknown")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={isEncryptionChecking}
              onClick={() => {
                if (!isEncryptionChecking)
                  void store.loadDeletedDetail(selectedNoteId, { force: true });
              }}
            >
              {t("notes.retry")}
            </Button>
          </div>
        );
      }
      return (
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-24 w-full" />
        </div>
      );
    }
    const expiresAt = deletedDetail.deleted_at
      ? getDeletedNoteExpiresAt(deletedDetail.deleted_at)
      : null;
    return (
      <div className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            ref={detailBackButtonRef}
            variant="ghost"
            size="sm"
            onClick={closeDetail}
            disabled={saving}
          >
            <ArrowLeftIcon aria-hidden="true" />
            {t("notes.backToList")}
          </Button>
          {effectiveCanRestore ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void restoreNote()}
              disabled={saving || isEncryptionChecking}
            >
              {draft.kind === "restoring" && draft.noteId === deletedDetail.id
                ? t("notes.restoring")
                : t("notes.restore")}
            </Button>
          ) : null}
        </div>
        <h2 className="break-words text-lg font-semibold">{deletedDetail.title}</h2>
        {expiresAt ? (
          <p className="text-sm text-muted-foreground">
            {t("notes.deletedExpires", {
              date: expiresAt.toLocaleString(i18n.language, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}
          </p>
        ) : null}
        <div className="mfm-body whitespace-pre-wrap break-words text-sm leading-relaxed">
          <MfmContent content={deletedDetail.content} interactive={false} />
        </div>
        {readOnlyHint ? <p className="text-sm text-muted-foreground">{readOnlyHint}</p> : null}
        {draft.kind === "restoreError" && draft.noteId === deletedDetail.id ? (
          <p role="alert" className="text-sm text-destructive">
            {notesDraftErrorText(t, draft.error)}
          </p>
        ) : null}
      </div>
    );
  };

  const renderActiveList = () => {
    const showLoading =
      !snapshot.accessRevoked &&
      snapshot.activeOrderIds.length === 0 &&
      (snapshot.activeStatus === "loading" || snapshot.activeStatus === "idle");
    const showLoadMore =
      !snapshot.accessRevoked &&
      snapshot.activeStatus !== "error" &&
      !showLoading &&
      snapshot.activeHasMore;
    return (
      <div className="flex flex-col gap-3 p-4">
        {effectiveCanWrite ? (
          <div className="flex flex-wrap gap-2">
            <Button onClick={startCreate} disabled={createBlocked || isEncryptionChecking}>
              {t("notes.newNote")}
            </Button>
            {snapshot.activeOrderIds.length > 1 ? (
              <Button
                variant="outline"
                onClick={() => void prepareReorder()}
                disabled={draftBusy || isEncryptionChecking}
              >
                {t("notes.reorder")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {snapshot.accessRevoked ? (
          <p role="alert" className="text-sm text-destructive">
            {t("notes.accessRevoked")}
          </p>
        ) : snapshot.activeStatus === "error" ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="min-w-0 flex-1 text-sm text-destructive">
              {notesStoreErrorText(t, snapshot.activeError ?? "unknown")}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={isEncryptionChecking}
              onClick={() => {
                if (!isEncryptionChecking) void store.refreshActive();
              }}
            >
              {t("notes.retry")}
            </Button>
          </div>
        ) : showLoading ? (
          <NotesListSkeleton />
        ) : snapshot.activeOrderIds.length === 0 ? (
          snapshot.activeHasMore ? null : (
            <p className="text-sm text-muted-foreground">{t("notes.empty")}</p>
          )
        ) : (
          <ul className="flex flex-col gap-1">
            {snapshot.activeOrderIds.map((id) => {
              const summary = store.activeSummaries.get(id);
              return (
                <li key={id}>
                  <Button
                    ref={(el) => {
                      if (el) noteItemRefs.current.set(id, el);
                      else noteItemRefs.current.delete(id);
                    }}
                    variant="ghost"
                    className="h-auto w-full justify-start"
                    onClick={() => openNote(id)}
                  >
                    <span className="min-w-0 truncate">{summary?.title ?? id}</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {showLoadMore ? (
          <div className="flex flex-col gap-2">
            {snapshot.activeLoadMoreError ? (
              <p role="alert" className="text-sm text-destructive">
                {notesStoreErrorText(t, snapshot.activeLoadMoreError)}
              </p>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={
                snapshot.activeLoadingMore ||
                snapshot.activeStatus === "loading" ||
                isEncryptionChecking
              }
              onClick={() => {
                if (!isEncryptionChecking) void store.loadMoreActive();
              }}
            >
              {t("notes.loadMore")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderDeletedList = () => {
    const showLoading =
      !snapshot.deletedAccessRevoked &&
      snapshot.deletedOrderIds.length === 0 &&
      (snapshot.deletedStatus === "loading" || snapshot.deletedStatus === "idle");
    const showLoadMore =
      !snapshot.deletedAccessRevoked &&
      snapshot.deletedStatus !== "error" &&
      !showLoading &&
      snapshot.deletedHasMore;
    return (
      <div className="flex flex-col gap-3 p-4">
        {snapshot.deletedAccessRevoked ? (
          <p role="alert" className="text-sm text-destructive">
            {t("notes.deletedAccessRevoked")}
          </p>
        ) : snapshot.deletedStatus === "error" ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="min-w-0 flex-1 text-sm text-destructive">
              {notesStoreErrorText(t, snapshot.deletedError ?? "unknown")}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={isEncryptionChecking}
              onClick={() => {
                if (!isEncryptionChecking) void store.refreshDeleted();
              }}
            >
              {t("notes.retry")}
            </Button>
          </div>
        ) : showLoading ? (
          <NotesListSkeleton />
        ) : snapshot.deletedOrderIds.length === 0 ? (
          snapshot.deletedHasMore ? null : (
            <p className="text-sm text-muted-foreground">{t("notes.deletedEmpty")}</p>
          )
        ) : (
          <ul className="flex flex-col gap-1">
            {snapshot.deletedOrderIds.map((id) => {
              const summary = store.deletedSummaries.get(id);
              return (
                <li key={id}>
                  <Button
                    ref={(el) => {
                      if (el) noteItemRefs.current.set(id, el);
                      else noteItemRefs.current.delete(id);
                    }}
                    variant="ghost"
                    className="h-auto w-full justify-start"
                    onClick={() => openNote(id)}
                  >
                    <span className="min-w-0 truncate">{summary?.title ?? id}</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {showLoadMore ? (
          <div className="flex flex-col gap-2">
            {snapshot.deletedLoadMoreError ? (
              <p role="alert" className="text-sm text-destructive">
                {notesStoreErrorText(t, snapshot.deletedLoadMoreError)}
              </p>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={
                snapshot.deletedLoadingMore ||
                snapshot.deletedStatus === "loading" ||
                isEncryptionChecking
              }
              onClick={() => {
                if (!isEncryptionChecking) void store.loadMoreDeleted();
              }}
            >
              {t("notes.loadMore")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderContent = () => {
    if (isNotesReorderActive(reorder)) {
      if (snapshot.accessRevoked) {
        return (
          <p role="alert" className="p-4 text-sm text-destructive">
            {t("notes.accessRevoked")}
          </p>
        );
      }
      if (!canRead && !isMembershipSyncing) {
        return (
          <p role="alert" className="p-4 text-sm text-destructive">
            {t("notes.noAccess")}
          </p>
        );
      }
      return (
        <ReorderPanel
          state={reorder}
          canWrite={canSubmitWrite}
          readOnlyHint={editorReadOnlyHint}
          getTitle={(id) => store.activeSummaries.get(id)?.title ?? id}
          onMoveUp={(index) => dispatchReorder({ type: "MOVE_UP", index })}
          onMoveDown={(index) => dispatchReorder({ type: "MOVE_DOWN", index })}
          onReset={() => dispatchReorder({ type: "RESET_ORDER" })}
          onSave={submitReorder}
          onCancel={cancelReorder}
          onReload={prepareReorder}
        />
      );
    }
    if (draft.kind === "creating" || (draft.kind === "saving" && draft.origin === "creating")) {
      const isSaving = draft.kind === "saving";
      return (
        <NoteEditor
          heading={t("notes.createHeading")}
          title={draft.title}
          content={draft.content}
          error={
            draft.kind === "creating" && draft.error ? notesDraftErrorText(t, draft.error) : null
          }
          readOnlyHint={editorReadOnlyHint}
          saving={isSaving}
          saveDisabled={isSaving || createBlocked || !canSubmitWrite}
          onChangeTitle={(title) => {
            setCreateConfirmResult(null);
            dispatchDraft({ type: "SET_TITLE", title });
          }}
          onChangeContent={(content) => dispatchDraft({ type: "SET_CONTENT", content })}
          onSave={submitSave}
          onCancel={() => dispatchDraft({ type: "CANCEL" })}
        />
      );
    }
    if (draft.kind === "conflict") {
      return (
        <ConflictPanel
          state={draft}
          canRead={canRead}
          canWrite={canSubmitWrite}
          canReloadLatest={!isEncryptionChecking}
          accessRevoked={snapshot.accessRevoked}
          readOnlyHint={editorReadOnlyHint}
          onOverwrite={submitSave}
          onApplyLatest={() => dispatchDraft({ type: "CONFLICT_APPLY_LATEST" })}
          onReloadLatest={() => {
            if (isEncryptionChecking) return;
            const requestId = allocateRequestId();
            dispatchDraft({ type: "CONFLICT_FETCH_STARTED", requestId });
            void resolveConflictLatest(draft.noteId, requestId);
          }}
          onDiscard={() => dispatchDraft({ type: "CANCEL" })}
        />
      );
    }
    if (draft.kind === "editing" || (draft.kind === "saving" && draft.origin === "editing")) {
      const isSaving = draft.kind === "saving";
      return (
        <NoteEditor
          heading={t("notes.editHeading")}
          title={draft.title}
          content={draft.content}
          error={
            draft.kind === "editing" && draft.error ? notesDraftErrorText(t, draft.error) : null
          }
          readOnlyHint={editorReadOnlyHint}
          saving={isSaving}
          saveDisabled={isSaving || !canSubmitWrite}
          onChangeTitle={(title) => dispatchDraft({ type: "SET_TITLE", title })}
          onChangeContent={(content) => dispatchDraft({ type: "SET_CONTENT", content })}
          onSave={submitSave}
          onCancel={() => dispatchDraft({ type: "CANCEL" })}
        />
      );
    }
    if (!canRead) {
      if (isMembershipSyncing) {
        return selectedNoteId !== undefined ? (
          <div className="flex flex-col gap-2 p-4">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-4">
            <NotesListSkeleton />
          </div>
        );
      }
      return (
        <p role="alert" className="p-4 text-sm text-destructive">
          {t("notes.noAccess")}
        </p>
      );
    }
    if (tab === "deleted" && !canViewDeleted) {
      if (isMembershipSyncing) {
        return selectedNoteId !== undefined ? (
          <div className="flex flex-col gap-2 p-4">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-4">
            <NotesListSkeleton />
          </div>
        );
      }
      return null;
    }
    if (selectedNoteId !== undefined) {
      return tab === "active" ? renderActiveDetail() : renderDeletedDetail();
    }
    return tab === "active" ? renderActiveList() : renderDeletedList();
  };

  const deleteConfirm = draft.kind === "deleteConfirm" ? draft : null;
  const deleteDetailState = deleteConfirm
    ? snapshot.activeDetailStates[deleteConfirm.noteId]
    : undefined;
  const deleteReloadFailed =
    deleteConfirm?.error === "conflict" && deleteDetailState?.status === "error";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="tablist"
        aria-label={t("notes.tabsLabel")}
        className="flex gap-1 border-b border-border px-4 py-2"
        onKeyDown={handleNotesTabKeyDown}
      >
        <Button
          ref={activeTabRef}
          id={activeTabId}
          role="tab"
          aria-selected={tab === "active"}
          aria-controls={tabPanelId}
          tabIndex={tab === "active" || !canViewDeleted ? 0 : -1}
          variant={tab === "active" ? "secondary" : "ghost"}
          size="sm"
          onClick={() => {
            pendingTabFocusRef.current = null;
            selectTab("active");
          }}
        >
          {t("notes.tabActive")}
        </Button>
        {canViewDeleted ? (
          <Button
            ref={deletedTabRef}
            id={deletedTabId}
            role="tab"
            aria-selected={tab === "deleted"}
            aria-controls={tabPanelId}
            tabIndex={tab === "deleted" ? 0 : -1}
            variant={tab === "deleted" ? "secondary" : "ghost"}
            size="sm"
            onClick={() => {
              pendingTabFocusRef.current = null;
              selectTab("deleted");
            }}
          >
            {t("notes.tabDeleted")}
          </Button>
        ) : null}
      </div>
      <CreateGuardBanner
        snapshot={createGuardSnapshot}
        confirmResult={createConfirmResult}
        confirmDisabled={isEncryptionChecking}
        onConfirm={confirmFullPageList}
        onOpenExistingNote={openExistingNote}
      />
      <div
        id={tabPanelId}
        role="tabpanel"
        aria-labelledby={tab === "deleted" && canViewDeleted ? deletedTabId : activeTabId}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {renderContent()}
      </div>
      <ConfirmActionDialog
        open={navGuard.showConfirmDialog}
        onOpenChange={(open) => {
          if (open) {
            confirmNavigationRef.current = false;
            return;
          }
          if (confirmNavigationRef.current) {
            confirmNavigationRef.current = false;
            return;
          }
          pendingTabFocusRef.current = null;
          navGuard.reset();
          onNavigationCancel?.();
        }}
        title={t("notes.unsavedTitle")}
        description={
          isNotesReorderDirty(reorder)
            ? t("notes.unsavedReorderDescription")
            : t("notes.unsavedDescription")
        }
        confirmLabel={t("notes.discard")}
        cancelLabel={t("notes.cancel")}
        onConfirm={() => {
          confirmNavigationRef.current = true;
          dispatchDraft({ type: "RESET" });
          cancelReorder();
          navGuard.proceed();
        }}
      />
      <ConfirmActionDialog
        open={deleteConfirm !== null}
        onOpenChange={(open) => {
          if (!open) dispatchDraft({ type: "CANCEL" });
        }}
        title={t("notes.deleteTitle")}
        description={t("notes.deleteDescription", { title: deleteConfirm?.noteTitle ?? "" })}
        confirmLabel={t("notes.delete")}
        cancelLabel={t("notes.cancel")}
        pending={deleteConfirm?.submitting ?? false}
        confirmDisabled={
          !canSubmitWrite ||
          deleteConfirm?.error === "conflict" ||
          deleteDetailState?.status === "loading" ||
          deleteDetailState?.status === "error"
        }
        error={
          !effectiveCanWrite
            ? (readOnlyHint ?? t("notes.errorForbidden"))
            : deleteReloadFailed
              ? notesStoreErrorText(t, deleteDetailState.error ?? "unknown")
              : deleteConfirm?.error
                ? notesDraftErrorText(t, deleteConfirm.error)
                : undefined
        }
        retryLabel={
          deleteReloadFailed && !snapshot.accessRevoked && !isEncryptionChecking
            ? t("notes.retry")
            : undefined
        }
        onRetry={
          deleteReloadFailed && deleteConfirm && !snapshot.accessRevoked && !isEncryptionChecking
            ? () => void store.loadActiveDetail(deleteConfirm.noteId, { force: true })
            : undefined
        }
        onConfirm={confirmDelete}
      />
    </div>
  );
}
