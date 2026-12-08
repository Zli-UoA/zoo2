import { createCollection, localOnlyCollectionOptions, type Collection } from "@tanstack/react-db";

import {
  DEFAULT_NOTES_PAGE_LIMIT,
  MAX_ACTIVE_NOTES_PER_CHANNEL,
  MAX_NOTES_PAGE_LIMIT,
  buildActiveCursor,
  buildDeletedCursor,
  isAbortError,
  type ChannelNotesApi,
  type DeletedNoteSummary,
  type NoteDetail,
  type NoteSummary,
} from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import { subscribeAuthSessionEnded } from "../../../lib/auth";
import { serializeNotesScopeKey, type NotesScopeKey } from "./notesCreateGuard";

export const MAX_CACHED_NOTE_DETAILS = 50;
export const MAX_CACHED_NOTES_STORES = 20;

export type NotesStoreError = "forbidden" | "notFound" | "conflict" | "network" | "unknown";

export type NotesListStatus = "idle" | "loading" | "ready" | "error";

export interface DetailLoadState {
  readonly status: "loading" | "ready" | "notFound" | "error";
  readonly error: NotesStoreError | null;
}

export interface NotesStoreSnapshot {
  readonly activeOrderIds: readonly string[];
  readonly deletedOrderIds: readonly string[];
  readonly activeStatus: NotesListStatus;
  readonly activeLoadingMore: boolean;
  readonly activeHasMore: boolean;
  readonly activeError: NotesStoreError | null;
  readonly activeLoadMoreError: NotesStoreError | null;
  readonly deletedStatus: NotesListStatus;
  readonly deletedLoadingMore: boolean;
  readonly deletedHasMore: boolean;
  readonly deletedError: NotesStoreError | null;
  readonly deletedLoadMoreError: NotesStoreError | null;
  readonly activeDetailStates: Readonly<Record<string, DetailLoadState>>;
  readonly deletedDetailStates: Readonly<Record<string, DetailLoadState>>;
  readonly activeEpoch: number;
  readonly deletedEpoch: number;
  readonly accessRevoked: boolean;
  readonly deletedAccessRevoked: boolean;
}

export interface VisibilityRefreshOptions {
  canReadDeleted?: () => boolean;
  getViewedActiveNoteId?: () => string | undefined;
}

export interface CollectAllActivePagesResult {
  readonly completed: boolean;
  readonly notes: NoteSummary[];
}

export type VerifyDeleteNotFoundResult =
  | { readonly kind: "deleted" }
  | { readonly kind: "revoked" }
  | { readonly kind: "error"; readonly error: unknown };

export interface NotesStore {
  readonly activeSummaries: Collection<NoteSummary, string>;
  readonly deletedSummaries: Collection<DeletedNoteSummary, string>;
  readonly activeDetails: Collection<NoteDetail, string>;
  readonly deletedDetails: Collection<NoteDetail, string>;
  getSnapshot(): NotesStoreSnapshot;
  subscribe(listener: () => void): () => void;
  attachVisibilityRefresh(options?: VisibilityRefreshOptions): () => void;
  setVisibilityRefreshPaused(paused: boolean): void;
  refreshActive(): Promise<void>;
  loadMoreActive(): Promise<void>;
  collectAllActivePages(options?: { signal?: AbortSignal }): Promise<NoteSummary[]>;
  collectAllActivePagesWithStatus(options?: {
    signal?: AbortSignal;
  }): Promise<CollectAllActivePagesResult>;
  refreshDeleted(): Promise<void>;
  loadMoreDeleted(): Promise<void>;
  loadActiveDetail(noteId: string, options?: { force?: boolean }): Promise<NoteDetail | null>;
  loadDeletedDetail(noteId: string, options?: { force?: boolean }): Promise<NoteDetail | null>;
  verifyActiveNoteDeleted(noteId: string): Promise<VerifyDeleteNotFoundResult>;
  applyCreatedNote(note: NoteDetail): void;
  applyUpdatedNote(note: NoteDetail): void;
  applyDeletedNote(noteId: string): void;
  applyActiveNoteNotFound(noteId: string): void;
  applyDeletedNoteNotFound(noteId: string): void;
  applyRestoredNote(note: NoteDetail): void;
  applyReorderedIds(orderedIds: readonly string[]): void;
  dispose(): void;
}

interface DetailRequest {
  readonly controller: AbortController;
  readonly promise: Promise<NoteDetail | null>;
}

function toNotesStoreError(error: unknown): NotesStoreError {
  if (!(error instanceof ApiError)) return "network";
  if (error.status === 403) return "forbidden";
  if (error.status === 404) return "notFound";
  if (error.status === 409) return "conflict";
  if (error.status >= 500) return "network";
  return "unknown";
}

function upsertRow<T extends { id: string }>(collection: Collection<T, string>, row: T): void {
  if (collection.has(row.id)) {
    collection.update(row.id, (draft) => {
      Object.assign(draft, row);
    });
    return;
  }
  collection.insert(row);
}

function removeRow<T extends { id: string }>(collection: Collection<T, string>, id: string): void {
  if (collection.has(id)) collection.delete(id);
}

function clearRows<T extends { id: string }>(collection: Collection<T, string>): void {
  for (const key of Array.from(collection.keys())) {
    collection.delete(key);
  }
}

function replaceRows<T extends { id: string }>(
  collection: Collection<T, string>,
  rows: readonly T[],
): void {
  clearRows(collection);
  for (const row of rows) collection.insert(row);
}

function omitKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function toNoteSummary(note: NoteDetail, orderToken: string): NoteSummary {
  return {
    id: note.id,
    channel_id: note.channel_id,
    title: note.title,
    position: note.position,
    version: note.version,
    created_user_id: note.created_user_id,
    created_at: note.created_at,
    updated_at: note.updated_at,
    order_token: orderToken,
  };
}

function linkAbortSignal(source: AbortSignal | undefined, target: AbortController): () => void {
  if (!source) return () => {};
  if (source.aborted) {
    target.abort(source.reason);
    return () => {};
  }
  const onAbort = () => target.abort(source.reason);
  source.addEventListener("abort", onAbort, { once: true });
  return () => source.removeEventListener("abort", onAbort);
}

const notesStores = new Map<string, MutableNotesStore>();

class MutableNotesStore implements NotesStore {
  readonly activeSummaries: Collection<NoteSummary, string>;
  readonly deletedSummaries: Collection<DeletedNoteSummary, string>;
  readonly activeDetails: Collection<NoteDetail, string>;
  readonly deletedDetails: Collection<NoteDetail, string>;

  private api: ChannelNotesApi;
  private readonly scope: NotesScopeKey;
  private readonly key: string;

  private activeOrderIds: string[] = [];
  private deletedOrderIds: string[] = [];
  private activeStatus: NotesListStatus = "idle";
  private deletedStatus: NotesListStatus = "idle";
  private activeLoadingMore = false;
  private deletedLoadingMore = false;
  private activeHasMore = false;
  private deletedHasMore = false;
  private activeError: NotesStoreError | null = null;
  private activeLoadMoreError: NotesStoreError | null = null;
  private deletedError: NotesStoreError | null = null;
  private deletedLoadMoreError: NotesStoreError | null = null;
  private activeDetailStates: Record<string, DetailLoadState> = {};
  private deletedDetailStates: Record<string, DetailLoadState> = {};
  private readonly activeDetailLru: string[] = [];
  private readonly deletedDetailLru: string[] = [];
  private readonly activeDetailStateLru: string[] = [];
  private readonly deletedDetailStateLru: string[] = [];
  private activeEpoch = 0;
  private deletedEpoch = 0;
  private activeListGeneration = 0;
  private deletedListGeneration = 0;
  private accessRevoked = false;
  private deletedAccessRevoked = false;
  private activeCursor: string | null = null;
  private activeCursorStale = false;
  private deletedCursor: string | null = null;

  private activeRefreshRunning = false;
  private activeFollowUpRunning = false;
  private activeResyncNeeded = false;
  private activeQueuedPromise: Promise<void> | null = null;
  private activeQueuedResolve: (() => void) | null = null;
  private deletedRefreshRunning = false;
  private deletedFollowUpRunning = false;
  private deletedResyncNeeded = false;
  private deletedQueuedPromise: Promise<void> | null = null;
  private deletedQueuedResolve: (() => void) | null = null;

  private readonly activeControllers = new Set<AbortController>();
  private readonly deletedControllers = new Set<AbortController>();
  private activeLoadMoreController: AbortController | null = null;
  private deletedLoadMoreController: AbortController | null = null;
  private readonly activeDetailRequests = new Map<string, DetailRequest>();
  private readonly deletedDetailRequests = new Map<string, DetailRequest>();

  private visibilityAttachCount = 0;
  private visibilityPaused = false;
  private visibilityOptions: VisibilityRefreshOptions = {};
  private visibilityListenerAttached = false;
  private disposed = false;

  private readonly listeners = new Set<() => void>();
  private snapshot: NotesStoreSnapshot;

  constructor(scope: NotesScopeKey, api: ChannelNotesApi) {
    this.scope = scope;
    this.api = api;
    this.key = serializeNotesScopeKey(scope);
    this.activeSummaries = createCollection(
      localOnlyCollectionOptions<NoteSummary, string>({
        getKey: (row) => row.id,
        initialData: [],
      }),
    );
    this.deletedSummaries = createCollection(
      localOnlyCollectionOptions<DeletedNoteSummary, string>({
        getKey: (row) => row.id,
        initialData: [],
      }),
    );
    this.activeDetails = createCollection(
      localOnlyCollectionOptions<NoteDetail, string>({ getKey: (row) => row.id, initialData: [] }),
    );
    this.deletedDetails = createCollection(
      localOnlyCollectionOptions<NoteDetail, string>({ getKey: (row) => row.id, initialData: [] }),
    );
    this.snapshot = this.buildSnapshot();
  }

  setApi(api: ChannelNotesApi): void {
    this.api = api;
  }

  isIdleForEviction(): boolean {
    return (
      this.listeners.size === 0 &&
      this.visibilityAttachCount === 0 &&
      !this.activeRefreshRunning &&
      !this.deletedRefreshRunning &&
      !this.activeLoadingMore &&
      !this.deletedLoadingMore &&
      this.activeDetailRequests.size === 0 &&
      this.deletedDetailRequests.size === 0
    );
  }

  getSnapshot = (): NotesStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  attachVisibilityRefresh = (options: VisibilityRefreshOptions = {}): (() => void) => {
    this.visibilityOptions = options;
    this.visibilityAttachCount += 1;
    if (this.visibilityAttachCount === 1) this.addVisibilityListener();
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.visibilityAttachCount = Math.max(0, this.visibilityAttachCount - 1);
      if (this.visibilityAttachCount === 0) this.removeVisibilityListener();
    };
  };

  setVisibilityRefreshPaused = (paused: boolean): void => {
    this.visibilityPaused = paused;
  };

  refreshActive = (): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (!this.activeRefreshRunning) {
      this.activeRefreshRunning = true;
      return this.performActiveRefresh().finally(() => {
        this.activeRefreshRunning = false;
        if (this.activeQueuedPromise || this.activeResyncNeeded) {
          this.activeResyncNeeded = false;
          this.startQueuedActiveRefresh();
        }
      });
    }
    if (this.activeFollowUpRunning) {
      return this.activeQueuedPromise ?? Promise.resolve();
    }
    if (!this.activeQueuedPromise) {
      this.activeQueuedPromise = new Promise<void>((resolve) => {
        this.activeQueuedResolve = resolve;
      });
    }
    return this.activeQueuedPromise;
  };

  loadMoreActive = async (): Promise<void> => {
    if (
      this.disposed ||
      !this.activeHasMore ||
      (!this.activeCursor && !this.activeCursorStale) ||
      this.activeLoadingMore
    ) {
      return;
    }
    const epoch = this.activeEpoch;
    const listGeneration = this.activeListGeneration;
    const requestCursor = this.activeCursor;
    const controller = this.track(this.activeControllers);
    this.activeLoadMoreController = controller;
    this.activeLoadingMore = true;
    this.activeError = null;
    this.activeLoadMoreError = null;
    this.publish();
    try {
      if (this.activeCursorStale) {
        const maxPages = Math.ceil(MAX_ACTIVE_NOTES_PER_CHANNEL / DEFAULT_NOTES_PAGE_LIMIT);
        const targetPages = Math.min(
          maxPages,
          Math.max(2, Math.ceil(this.activeOrderIds.length / DEFAULT_NOTES_PAGE_LIMIT) + 1),
        );
        const collected: NoteSummary[] = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        let lastPageLength = 0;
        for (let pageIndex = 0; pageIndex < targetPages; pageIndex += 1) {
          const page = await this.api.listNotes(this.scope.channelId, {
            limit: DEFAULT_NOTES_PAGE_LIMIT,
            ...(cursor === null ? {} : { after: cursor }),
            signal: controller.signal,
          });
          if (epoch !== this.activeEpoch || listGeneration !== this.activeListGeneration) return;
          lastPageLength = page.length;
          for (const item of page) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          if (
            page.length < DEFAULT_NOTES_PAGE_LIMIT ||
            collected.length >= MAX_ACTIVE_NOTES_PER_CHANNEL
          ) {
            break;
          }
          cursor = buildActiveCursor(page[page.length - 1]!);
        }
        if (epoch !== this.activeEpoch || listGeneration !== this.activeListGeneration) return;
        const bounded = collected.slice(0, MAX_ACTIVE_NOTES_PER_CHANNEL);
        replaceRows(this.activeSummaries, bounded);
        this.activeOrderIds = bounded.map((item) => item.id);
        this.activeCursor =
          bounded.length > 0 ? buildActiveCursor(bounded[bounded.length - 1]!) : null;
        this.activeHasMore =
          lastPageLength === DEFAULT_NOTES_PAGE_LIMIT &&
          bounded.length < MAX_ACTIVE_NOTES_PER_CHANNEL;
        this.activeCursorStale = false;
        this.activeStatus = "ready";
        this.activeError = null;
        this.activeLoadMoreError = null;
        this.publish();
        return;
      }

      const page = await this.api.listNotes(this.scope.channelId, {
        limit: DEFAULT_NOTES_PAGE_LIMIT,
        after: requestCursor!,
        signal: controller.signal,
      });
      if (
        epoch !== this.activeEpoch ||
        listGeneration !== this.activeListGeneration ||
        requestCursor !== this.activeCursor
      ) {
        return;
      }
      const knownIds = new Set(this.activeOrderIds);
      for (const item of page) {
        upsertRow(this.activeSummaries, item);
        if (!knownIds.has(item.id)) {
          knownIds.add(item.id);
          this.activeOrderIds.push(item.id);
        }
      }
      if (page.length > 0) {
        this.activeCursor = buildActiveCursor(page[page.length - 1]!);
      }
      this.activeHasMore = page.length === DEFAULT_NOTES_PAGE_LIMIT;
      this.activeStatus = "ready";
      this.activeError = null;
      this.activeLoadMoreError = null;
      this.publish();
    } catch (error) {
      if (epoch !== this.activeEpoch || listGeneration !== this.activeListGeneration) return;
      if (isAbortError(error)) return;
      if (error instanceof ApiError && error.status === 409) {
        if (this.activeLoadMoreController === controller) {
          this.activeLoadMoreController = null;
        }
        this.activeLoadingMore = false;
        this.activeLoadMoreError = null;
        this.publish();
        await this.refreshActive();
        return;
      }
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        this.handleActiveAccessRevoked(error.status);
        return;
      }
      const mapped = toNotesStoreError(error);
      this.activeError = mapped;
      this.activeLoadMoreError = mapped;
      this.publish();
    } finally {
      this.activeControllers.delete(controller);
      if (this.activeLoadMoreController === controller) {
        this.activeLoadMoreController = null;
        if (epoch === this.activeEpoch && this.activeLoadingMore) {
          this.activeLoadingMore = false;
          this.publish();
        }
      }
    }
  };

  collectAllActivePages = async (options: { signal?: AbortSignal } = {}): Promise<NoteSummary[]> =>
    (await this.collectAllActivePagesWithStatus(options)).notes;

  collectAllActivePagesWithStatus = async (
    options: { signal?: AbortSignal } = {},
  ): Promise<CollectAllActivePagesResult> => {
    if (this.disposed) return { completed: false, notes: [] };
    const epoch = this.activeEpoch;
    const controller = this.track(this.activeControllers);
    const unlink = linkAbortSignal(options.signal, controller);
    try {
      if (controller.signal.aborted) return { completed: false, notes: [] };
      for (let attempt = 0; attempt <= 2; attempt += 1) {
        const listGeneration = this.activeListGeneration;
        const collected: NoteSummary[] = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        let restart = false;
        for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
          let page: NoteSummary[];
          try {
            page = await this.api.listNotes(this.scope.channelId, {
              limit: MAX_NOTES_PAGE_LIMIT,
              ...(cursor === null ? {} : { after: cursor }),
              signal: controller.signal,
            });
          } catch (error) {
            if (epoch !== this.activeEpoch || controller.signal.aborted) {
              return { completed: false, notes: [] };
            }
            if (isAbortError(error)) return { completed: false, notes: [] };
            if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
              this.handleActiveAccessRevoked(error.status);
              return { completed: false, notes: [] };
            }
            if (listGeneration !== this.activeListGeneration) {
              return { completed: false, notes: [] };
            }
            if (error instanceof ApiError && error.status === 409) {
              restart = true;
              break;
            }
            this.activeStatus = "error";
            this.activeError = toNotesStoreError(error);
            this.publish();
            return { completed: false, notes: [] };
          }
          if (
            epoch !== this.activeEpoch ||
            controller.signal.aborted ||
            listGeneration !== this.activeListGeneration
          ) {
            return { completed: false, notes: [] };
          }
          for (const item of page) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          if (
            page.length < MAX_NOTES_PAGE_LIMIT ||
            collected.length >= MAX_ACTIVE_NOTES_PER_CHANNEL
          ) {
            break;
          }
          cursor = buildActiveCursor(page[page.length - 1]!);
        }
        if (restart) continue;
        if (epoch !== this.activeEpoch || listGeneration !== this.activeListGeneration) {
          return { completed: false, notes: [] };
        }
        const all = collected.slice(0, MAX_ACTIVE_NOTES_PER_CHANNEL);
        this.invalidateActiveListRequests();
        replaceRows(this.activeSummaries, all);
        this.activeOrderIds = all.map((item) => item.id);
        this.activeHasMore = false;
        this.activeCursor = all.length > 0 ? buildActiveCursor(all[all.length - 1]!) : null;
        this.activeCursorStale = false;
        this.accessRevoked = false;
        this.activeStatus = "ready";
        this.activeError = null;
        this.publish();
        return { completed: true, notes: all };
      }
      if (epoch === this.activeEpoch) {
        this.activeStatus = "error";
        this.activeError = "conflict";
        this.publish();
      }
      return { completed: false, notes: [] };
    } finally {
      unlink();
      this.activeControllers.delete(controller);
    }
  };

  refreshDeleted = (): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (!this.deletedRefreshRunning) {
      this.deletedRefreshRunning = true;
      return this.performDeletedRefresh().finally(() => {
        this.deletedRefreshRunning = false;
        if (this.deletedQueuedPromise || this.deletedResyncNeeded) {
          this.deletedResyncNeeded = false;
          this.startQueuedDeletedRefresh();
        }
      });
    }
    if (this.deletedFollowUpRunning) {
      return this.deletedQueuedPromise ?? Promise.resolve();
    }
    if (!this.deletedQueuedPromise) {
      this.deletedQueuedPromise = new Promise<void>((resolve) => {
        this.deletedQueuedResolve = resolve;
      });
    }
    return this.deletedQueuedPromise;
  };

  loadMoreDeleted = async (): Promise<void> => {
    if (this.disposed || !this.deletedHasMore || !this.deletedCursor || this.deletedLoadingMore) {
      return;
    }
    const epoch = this.deletedEpoch;
    const listGeneration = this.deletedListGeneration;
    const requestCursor = this.deletedCursor;
    const controller = this.track(this.deletedControllers);
    this.deletedLoadMoreController = controller;
    this.deletedLoadingMore = true;
    this.deletedError = null;
    this.deletedLoadMoreError = null;
    this.publish();
    try {
      const page = await this.api.listDeletedNotes(this.scope.channelId, {
        limit: DEFAULT_NOTES_PAGE_LIMIT,
        after: requestCursor,
        signal: controller.signal,
      });
      if (
        epoch !== this.deletedEpoch ||
        listGeneration !== this.deletedListGeneration ||
        requestCursor !== this.deletedCursor
      ) {
        return;
      }
      const knownIds = new Set(this.deletedOrderIds);
      for (const item of page) {
        upsertRow(this.deletedSummaries, item);
        if (!knownIds.has(item.id)) {
          knownIds.add(item.id);
          this.deletedOrderIds.push(item.id);
        }
      }
      if (page.length > 0) {
        this.deletedCursor = buildDeletedCursor(page[page.length - 1]!);
      }
      this.deletedHasMore = page.length === DEFAULT_NOTES_PAGE_LIMIT;
      this.deletedStatus = "ready";
      this.deletedError = null;
      this.deletedLoadMoreError = null;
      this.publish();
    } catch (error) {
      if (epoch !== this.deletedEpoch || listGeneration !== this.deletedListGeneration) return;
      if (isAbortError(error)) return;
      if (error instanceof ApiError && error.status === 409) {
        if (this.deletedLoadMoreController === controller) {
          this.deletedLoadMoreController = null;
        }
        this.deletedLoadingMore = false;
        this.deletedLoadMoreError = null;
        this.publish();
        await this.refreshDeleted();
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        this.handleActiveAccessRevoked(404);
        return;
      }
      if (error instanceof ApiError && error.status === 403) {
        this.handleDeletedAccessRevoked(403);
        return;
      }
      const mapped = toNotesStoreError(error);
      this.deletedError = mapped;
      this.deletedLoadMoreError = mapped;
      this.publish();
    } finally {
      this.deletedControllers.delete(controller);
      if (this.deletedLoadMoreController === controller) {
        this.deletedLoadMoreController = null;
        if (epoch === this.deletedEpoch && this.deletedLoadingMore) {
          this.deletedLoadingMore = false;
          this.publish();
        }
      }
    }
  };

  loadActiveDetail = (
    noteId: string,
    options: { force?: boolean } = {},
  ): Promise<NoteDetail | null> => {
    if (this.disposed) return Promise.resolve(null);
    const existing = this.activeDetailRequests.get(noteId);
    if (existing) {
      if (!options.force) return existing.promise;
      existing.controller.abort();
    }
    const controller = this.track(this.activeControllers);
    const promise = this.fetchActiveDetail(noteId, options.force === true, controller).finally(
      () => {
        this.activeControllers.delete(controller);
        if (this.activeDetailRequests.get(noteId)?.controller === controller) {
          this.activeDetailRequests.delete(noteId);
        }
      },
    );
    this.activeDetailRequests.set(noteId, { controller, promise });
    return promise;
  };

  loadDeletedDetail = (
    noteId: string,
    options: { force?: boolean } = {},
  ): Promise<NoteDetail | null> => {
    if (this.disposed) return Promise.resolve(null);
    const existing = this.deletedDetailRequests.get(noteId);
    if (existing) {
      if (!options.force) return existing.promise;
      existing.controller.abort();
    }
    const controller = this.track(this.deletedControllers);
    const promise = this.fetchDeletedDetail(noteId, options.force === true, controller).finally(
      () => {
        this.deletedControllers.delete(controller);
        if (this.deletedDetailRequests.get(noteId)?.controller === controller) {
          this.deletedDetailRequests.delete(noteId);
        }
      },
    );
    this.deletedDetailRequests.set(noteId, { controller, promise });
    return promise;
  };

  applyCreatedNote = (note: NoteDetail): void => {
    if (this.disposed) return;
    this.invalidateActiveListRequests();
    this.abortActiveDetailRequest(note.id);
    this.upsertActiveDetail(note);
    const existing = this.activeSummaries.get(note.id);
    if (!this.activeHasMore && this.activeStatus !== "error") {
      upsertRow(this.activeSummaries, toNoteSummary(note, existing?.order_token ?? ""));
      if (!this.activeOrderIds.includes(note.id)) {
        this.activeOrderIds = [...this.activeOrderIds, note.id];
      }
      this.activeCursor = null;
      this.activeCursorStale = false;
    } else {
      if (existing) {
        upsertRow(this.activeSummaries, toNoteSummary(note, existing.order_token));
      }
      this.activeCursorStale = true;
    }
    this.setActiveDetailState(note.id, { status: "ready", error: null });
    this.publish();
  };

  applyUpdatedNote = (note: NoteDetail): void => {
    if (this.disposed) return;
    this.invalidateActiveListRequests();
    this.abortActiveDetailRequest(note.id);
    this.upsertActiveDetail(note);
    const existing = this.activeSummaries.get(note.id);
    if (existing) {
      upsertRow(this.activeSummaries, toNoteSummary(note, existing.order_token));
    }
    this.setActiveDetailState(note.id, { status: "ready", error: null });
    this.publish();
  };

  verifyActiveNoteDeleted = async (noteId: string): Promise<VerifyDeleteNotFoundResult> => {
    if (this.disposed) return { kind: "deleted" };
    const epoch = this.activeEpoch;
    const listGeneration = this.activeListGeneration;
    const controller = this.track(this.activeControllers);
    try {
      await this.api.listNotes(this.scope.channelId, {
        limit: 1,
        signal: controller.signal,
      });
    } catch (verifyError) {
      if (epoch !== this.activeEpoch || controller.signal.aborted) {
        return { kind: "error", error: verifyError };
      }
      if (
        verifyError instanceof ApiError &&
        (verifyError.status === 403 || verifyError.status === 404)
      ) {
        this.handleActiveAccessRevoked(verifyError.status);
        return { kind: "revoked" };
      }
      return { kind: "error", error: verifyError };
    } finally {
      this.activeControllers.delete(controller);
    }
    if (epoch !== this.activeEpoch || this.disposed) {
      return { kind: "deleted" };
    }
    if (listGeneration !== this.activeListGeneration) {
      // 検証中に別の一覧更新・復元・編集が走った場合は古い 404 結果で上書き削除せず再同期する。
      void this.refreshActive();
      return { kind: "deleted" };
    }
    this.applyDeletedNote(noteId);
    return { kind: "deleted" };
  };

  applyDeletedNote = (noteId: string): void => {
    if (this.disposed) return;
    this.invalidateActiveListRequests();
    this.abortActiveDetailRequest(noteId);
    removeRow(this.activeSummaries, noteId);
    this.removeActiveDetail(noteId);
    this.activeOrderIds = this.activeOrderIds.filter((id) => id !== noteId);
    this.deleteActiveDetailState(noteId);
    if (this.activeHasMore) {
      this.activeCursorStale = true;
    }
    this.publish();
  };

  applyActiveNoteNotFound = (noteId: string): void => {
    if (this.disposed) return;
    this.invalidateActiveListRequests();
    this.abortActiveDetailRequest(noteId);
    removeRow(this.activeSummaries, noteId);
    this.removeActiveDetail(noteId);
    this.activeOrderIds = this.activeOrderIds.filter((id) => id !== noteId);
    this.setActiveDetailState(noteId, { status: "notFound", error: "notFound" });
    if (this.activeHasMore) {
      this.activeCursorStale = true;
    }
    this.publish();
  };

  applyDeletedNoteNotFound = (noteId: string): void => {
    if (this.disposed) return;
    this.invalidateDeletedListRequests();
    this.abortDeletedDetailRequest(noteId);
    removeRow(this.deletedSummaries, noteId);
    this.removeDeletedDetail(noteId);
    this.deletedOrderIds = this.deletedOrderIds.filter((id) => id !== noteId);
    this.setDeletedDetailState(noteId, { status: "notFound", error: null });
    this.publish();
  };

  applyRestoredNote = (note: NoteDetail): void => {
    if (this.disposed) return;
    this.invalidateDeletedListRequests();
    this.invalidateActiveListRequests();
    this.abortDeletedDetailRequest(note.id);
    this.abortActiveDetailRequest(note.id);
    removeRow(this.deletedSummaries, note.id);
    this.removeDeletedDetail(note.id);
    this.deletedOrderIds = this.deletedOrderIds.filter((id) => id !== note.id);
    this.deleteDeletedDetailState(note.id);
    this.upsertActiveDetail(note);
    this.setActiveDetailState(note.id, { status: "ready", error: null });
    if (this.activeHasMore) {
      this.activeCursorStale = true;
    }
    this.publish();
  };

  applyReorderedIds = (orderedIds: readonly string[]): void => {
    if (this.disposed) return;
    this.invalidateActiveListRequests();
    this.activeOrderIds = [...orderedIds];
    orderedIds.forEach((id, position) => {
      if (this.activeSummaries.has(id)) {
        this.activeSummaries.update(id, (draft) => {
          draft.position = position;
        });
      }
      if (this.activeDetails.has(id)) {
        this.activeDetails.update(id, (draft) => {
          draft.position = position;
        });
      }
    });
    if (this.activeHasMore) {
      this.activeCursorStale = true;
    }
    this.publish();
  };

  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.activeControllers) controller.abort();
    for (const controller of this.deletedControllers) controller.abort();
    this.activeControllers.clear();
    this.deletedControllers.clear();
    this.activeLoadMoreController = null;
    this.deletedLoadMoreController = null;
    this.activeDetailRequests.clear();
    this.deletedDetailRequests.clear();
    this.removeVisibilityListener();
    this.visibilityAttachCount = 0;
    this.activeEpoch += 1;
    this.deletedEpoch += 1;
    this.activeListGeneration += 1;
    this.deletedListGeneration += 1;
    this.activeResyncNeeded = false;
    this.deletedResyncNeeded = false;
    this.finishQueuedActiveRefresh();
    this.finishQueuedDeletedRefresh();
    this.activeRefreshRunning = false;
    this.activeFollowUpRunning = false;
    this.deletedRefreshRunning = false;
    this.deletedFollowUpRunning = false;
    clearRows(this.activeSummaries);
    clearRows(this.deletedSummaries);
    clearRows(this.activeDetails);
    clearRows(this.deletedDetails);
    this.activeDetailLru.length = 0;
    this.deletedDetailLru.length = 0;
    this.activeDetailStateLru.length = 0;
    this.deletedDetailStateLru.length = 0;
    this.activeOrderIds = [];
    this.deletedOrderIds = [];
    this.activeDetailStates = {};
    this.deletedDetailStates = {};
    this.activeCursor = null;
    this.activeCursorStale = false;
    this.deletedCursor = null;
    this.activeHasMore = false;
    this.deletedHasMore = false;
    this.activeLoadingMore = false;
    this.deletedLoadingMore = false;
    this.activeStatus = "idle";
    this.deletedStatus = "idle";
    this.activeError = null;
    this.activeLoadMoreError = null;
    this.deletedError = null;
    this.deletedLoadMoreError = null;
    this.accessRevoked = false;
    this.deletedAccessRevoked = false;
    if (notesStores.get(this.key) === this) notesStores.delete(this.key);
    this.publish();
    this.listeners.clear();
  };

  private abortActiveDetailRequest(noteId: string): void {
    const existing = this.activeDetailRequests.get(noteId);
    if (!existing) return;
    this.activeDetailRequests.delete(noteId);
    this.activeControllers.delete(existing.controller);
    existing.controller.abort();
  }

  private abortDeletedDetailRequest(noteId: string): void {
    const existing = this.deletedDetailRequests.get(noteId);
    if (!existing) return;
    this.deletedDetailRequests.delete(noteId);
    this.deletedControllers.delete(existing.controller);
    existing.controller.abort();
  }

  private setActiveDetailState(noteId: string, state: DetailLoadState): void {
    this.activeDetailStates = {
      ...this.activeDetailStates,
      [noteId]: state,
    };
    const existingIdx = this.activeDetailStateLru.indexOf(noteId);
    if (existingIdx !== -1) this.activeDetailStateLru.splice(existingIdx, 1);
    this.activeDetailStateLru.push(noteId);
    while (this.activeDetailStateLru.length > MAX_CACHED_NOTE_DETAILS) {
      const evictIdx = this.activeDetailStateLru.findIndex(
        (id) => id !== noteId && !this.activeDetailRequests.has(id),
      );
      if (evictIdx === -1) break;
      const [evictedId] = this.activeDetailStateLru.splice(evictIdx, 1);
      if (evictedId !== undefined) {
        this.activeDetailStates = omitKey(this.activeDetailStates, evictedId);
      }
    }
  }

  private deleteActiveDetailState(noteId: string): void {
    this.activeDetailStates = omitKey(this.activeDetailStates, noteId);
    const idx = this.activeDetailStateLru.indexOf(noteId);
    if (idx !== -1) this.activeDetailStateLru.splice(idx, 1);
  }

  private setDeletedDetailState(noteId: string, state: DetailLoadState): void {
    this.deletedDetailStates = {
      ...this.deletedDetailStates,
      [noteId]: state,
    };
    const existingIdx = this.deletedDetailStateLru.indexOf(noteId);
    if (existingIdx !== -1) this.deletedDetailStateLru.splice(existingIdx, 1);
    this.deletedDetailStateLru.push(noteId);
    while (this.deletedDetailStateLru.length > MAX_CACHED_NOTE_DETAILS) {
      const evictIdx = this.deletedDetailStateLru.findIndex(
        (id) => id !== noteId && !this.deletedDetailRequests.has(id),
      );
      if (evictIdx === -1) break;
      const [evictedId] = this.deletedDetailStateLru.splice(evictIdx, 1);
      if (evictedId !== undefined) {
        this.deletedDetailStates = omitKey(this.deletedDetailStates, evictedId);
      }
    }
  }

  private deleteDeletedDetailState(noteId: string): void {
    this.deletedDetailStates = omitKey(this.deletedDetailStates, noteId);
    const idx = this.deletedDetailStateLru.indexOf(noteId);
    if (idx !== -1) this.deletedDetailStateLru.splice(idx, 1);
  }

  private upsertActiveDetail(note: NoteDetail): void {
    upsertRow(this.activeDetails, note);
    const existingIdx = this.activeDetailLru.indexOf(note.id);
    if (existingIdx !== -1) this.activeDetailLru.splice(existingIdx, 1);
    this.activeDetailLru.push(note.id);
    while (this.activeDetailLru.length > MAX_CACHED_NOTE_DETAILS) {
      const evictIdx = this.activeDetailLru.findIndex(
        (id) => id !== note.id && !this.activeDetailRequests.has(id),
      );
      if (evictIdx === -1) break;
      const [evictedId] = this.activeDetailLru.splice(evictIdx, 1);
      if (evictedId !== undefined) {
        removeRow(this.activeDetails, evictedId);
        this.deleteActiveDetailState(evictedId);
      }
    }
  }

  private removeActiveDetail(noteId: string): void {
    removeRow(this.activeDetails, noteId);
    const idx = this.activeDetailLru.indexOf(noteId);
    if (idx !== -1) this.activeDetailLru.splice(idx, 1);
  }

  private upsertDeletedDetail(note: NoteDetail): void {
    upsertRow(this.deletedDetails, note);
    const existingIdx = this.deletedDetailLru.indexOf(note.id);
    if (existingIdx !== -1) this.deletedDetailLru.splice(existingIdx, 1);
    this.deletedDetailLru.push(note.id);
    while (this.deletedDetailLru.length > MAX_CACHED_NOTE_DETAILS) {
      const evictIdx = this.deletedDetailLru.findIndex(
        (id) => id !== note.id && !this.deletedDetailRequests.has(id),
      );
      if (evictIdx === -1) break;
      const [evictedId] = this.deletedDetailLru.splice(evictIdx, 1);
      if (evictedId !== undefined) {
        removeRow(this.deletedDetails, evictedId);
        this.deleteDeletedDetailState(evictedId);
      }
    }
  }

  private removeDeletedDetail(noteId: string): void {
    removeRow(this.deletedDetails, noteId);
    const idx = this.deletedDetailLru.indexOf(noteId);
    if (idx !== -1) this.deletedDetailLru.splice(idx, 1);
  }

  private buildSnapshot(): NotesStoreSnapshot {
    return {
      activeOrderIds: [...this.activeOrderIds],
      deletedOrderIds: [...this.deletedOrderIds],
      activeStatus: this.activeStatus,
      activeLoadingMore: this.activeLoadingMore,
      activeHasMore: this.activeHasMore,
      activeError: this.activeError,
      activeLoadMoreError: this.activeLoadMoreError,
      deletedStatus: this.deletedStatus,
      deletedLoadingMore: this.deletedLoadingMore,
      deletedHasMore: this.deletedHasMore,
      deletedError: this.deletedError,
      deletedLoadMoreError: this.deletedLoadMoreError,
      activeDetailStates: { ...this.activeDetailStates },
      deletedDetailStates: { ...this.deletedDetailStates },
      activeEpoch: this.activeEpoch,
      deletedEpoch: this.deletedEpoch,
      accessRevoked: this.accessRevoked,
      deletedAccessRevoked: this.deletedAccessRevoked,
    };
  }

  private publish(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of Array.from(this.listeners)) listener();
  }

  private track(controllers: Set<AbortController>): AbortController {
    const controller = new AbortController();
    controllers.add(controller);
    return controller;
  }

  private invalidateActiveListRequests(): void {
    this.activeListGeneration += 1;
    if (this.activeLoadMoreController) {
      const stale = this.activeLoadMoreController;
      this.activeLoadMoreController = null;
      this.activeLoadingMore = false;
      stale.abort();
    }
  }

  private invalidateDeletedListRequests(): void {
    this.deletedListGeneration += 1;
    if (this.deletedLoadMoreController) {
      const stale = this.deletedLoadMoreController;
      this.deletedLoadMoreController = null;
      this.deletedLoadingMore = false;
      stale.abort();
    }
  }

  private startQueuedActiveRefresh(): void {
    if (this.accessRevoked || this.disposed) {
      this.activeResyncNeeded = false;
      this.finishQueuedActiveRefresh();
      return;
    }
    if (!this.activeQueuedPromise) {
      this.activeQueuedPromise = new Promise<void>((resolve) => {
        this.activeQueuedResolve = resolve;
      });
    }
    this.activeFollowUpRunning = true;
    this.activeRefreshRunning = true;
    void this.performActiveRefresh().finally(() => {
      this.activeFollowUpRunning = false;
      this.activeRefreshRunning = false;
      if (this.activeResyncNeeded) {
        this.activeResyncNeeded = false;
        this.startQueuedActiveRefresh();
        return;
      }
      this.finishQueuedActiveRefresh();
    });
  }

  private finishQueuedActiveRefresh(): void {
    const resolve = this.activeQueuedResolve;
    this.activeQueuedResolve = null;
    this.activeQueuedPromise = null;
    resolve?.();
  }

  private startQueuedDeletedRefresh(): void {
    if (this.deletedAccessRevoked || this.disposed) {
      this.deletedResyncNeeded = false;
      this.finishQueuedDeletedRefresh();
      return;
    }
    if (!this.deletedQueuedPromise) {
      this.deletedQueuedPromise = new Promise<void>((resolve) => {
        this.deletedQueuedResolve = resolve;
      });
    }
    this.deletedFollowUpRunning = true;
    this.deletedRefreshRunning = true;
    void this.performDeletedRefresh().finally(() => {
      this.deletedFollowUpRunning = false;
      this.deletedRefreshRunning = false;
      if (this.deletedResyncNeeded) {
        this.deletedResyncNeeded = false;
        this.startQueuedDeletedRefresh();
        return;
      }
      this.finishQueuedDeletedRefresh();
    });
  }

  private finishQueuedDeletedRefresh(): void {
    const resolve = this.deletedQueuedResolve;
    this.deletedQueuedResolve = null;
    this.deletedQueuedPromise = null;
    resolve?.();
  }

  private async performActiveRefresh(): Promise<void> {
    const epoch = this.activeEpoch;
    this.invalidateActiveListRequests();
    const listGeneration = this.activeListGeneration;
    const maxPages = Math.ceil(MAX_ACTIVE_NOTES_PER_CHANNEL / DEFAULT_NOTES_PAGE_LIMIT);
    const targetPages = Math.min(
      maxPages,
      Math.max(1, Math.ceil(this.activeOrderIds.length / DEFAULT_NOTES_PAGE_LIMIT)),
    );
    const controller = this.track(this.activeControllers);
    this.activeStatus = "loading";
    this.activeError = null;
    this.activeLoadMoreError = null;
    this.publish();
    try {
      let collected: NoteSummary[] = [];
      let lastPageLength = 0;
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        collected = [];
        lastPageLength = 0;
        const seen = new Set<string>();
        let cursor: string | null = null;
        let restart = false;
        for (let pageIndex = 0; pageIndex < targetPages; pageIndex += 1) {
          let page: NoteSummary[];
          try {
            page = await this.api.listNotes(this.scope.channelId, {
              limit: DEFAULT_NOTES_PAGE_LIMIT,
              ...(cursor === null ? {} : { after: cursor }),
              signal: controller.signal,
            });
          } catch (error) {
            if (error instanceof ApiError && error.status === 409 && pageIndex > 0 && attempt < 1) {
              restart = true;
              break;
            }
            throw error;
          }
          if (epoch !== this.activeEpoch) return;
          if (listGeneration !== this.activeListGeneration) {
            this.activeResyncNeeded = true;
            this.activeStatus = this.activeOrderIds.length > 0 ? "ready" : "idle";
            this.publish();
            return;
          }
          lastPageLength = page.length;
          for (const item of page) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          if (
            page.length < DEFAULT_NOTES_PAGE_LIMIT ||
            collected.length >= MAX_ACTIVE_NOTES_PER_CHANNEL
          ) {
            break;
          }
          cursor = buildActiveCursor(page[page.length - 1]!);
        }
        if (!restart) break;
      }
      if (epoch !== this.activeEpoch) return;
      if (listGeneration !== this.activeListGeneration) {
        this.activeResyncNeeded = true;
        this.activeStatus = this.activeOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      // Abort any loadMore started while this refresh was in flight and bump generation on commit.
      this.invalidateActiveListRequests();
      const bounded = collected.slice(0, MAX_ACTIVE_NOTES_PER_CHANNEL);
      replaceRows(this.activeSummaries, bounded);
      this.activeOrderIds = bounded.map((item) => item.id);
      this.activeHasMore =
        lastPageLength === DEFAULT_NOTES_PAGE_LIMIT &&
        bounded.length < MAX_ACTIVE_NOTES_PER_CHANNEL;
      this.activeCursor =
        bounded.length > 0 ? buildActiveCursor(bounded[bounded.length - 1]!) : null;
      this.activeCursorStale = false;
      this.accessRevoked = false;
      this.activeStatus = "ready";
      this.activeError = null;
      this.activeLoadMoreError = null;
      this.publish();
    } catch (error) {
      if (epoch !== this.activeEpoch) return;
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        this.handleActiveAccessRevoked(error.status);
        return;
      }
      if (listGeneration !== this.activeListGeneration) {
        this.activeResyncNeeded = true;
        this.activeStatus = this.activeOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      if (isAbortError(error)) {
        this.activeStatus = this.activeOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      this.activeStatus = "error";
      this.activeError = toNotesStoreError(error);
      this.publish();
    } finally {
      this.activeControllers.delete(controller);
    }
  }

  private async performDeletedRefresh(): Promise<void> {
    const epoch = this.deletedEpoch;
    this.invalidateDeletedListRequests();
    const listGeneration = this.deletedListGeneration;
    const maxPages = Math.ceil(MAX_ACTIVE_NOTES_PER_CHANNEL / DEFAULT_NOTES_PAGE_LIMIT);
    const targetPages = Math.min(
      maxPages,
      Math.max(1, Math.ceil(this.deletedOrderIds.length / DEFAULT_NOTES_PAGE_LIMIT)),
    );
    const controller = this.track(this.deletedControllers);
    this.deletedStatus = "loading";
    this.deletedError = null;
    this.deletedLoadMoreError = null;
    this.publish();
    try {
      let collected: DeletedNoteSummary[] = [];
      let lastPageLength = 0;
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        collected = [];
        lastPageLength = 0;
        const seen = new Set<string>();
        let cursor: string | null = null;
        let restart = false;
        for (let pageIndex = 0; pageIndex < targetPages; pageIndex += 1) {
          let page: DeletedNoteSummary[];
          try {
            page = await this.api.listDeletedNotes(this.scope.channelId, {
              limit: DEFAULT_NOTES_PAGE_LIMIT,
              ...(cursor === null ? {} : { after: cursor }),
              signal: controller.signal,
            });
          } catch (error) {
            if (error instanceof ApiError && error.status === 409 && pageIndex > 0 && attempt < 1) {
              restart = true;
              break;
            }
            throw error;
          }
          if (epoch !== this.deletedEpoch) return;
          if (listGeneration !== this.deletedListGeneration) {
            this.deletedResyncNeeded = true;
            this.deletedStatus = this.deletedOrderIds.length > 0 ? "ready" : "idle";
            this.publish();
            return;
          }
          lastPageLength = page.length;
          for (const item of page) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              collected.push(item);
            }
          }
          if (page.length < DEFAULT_NOTES_PAGE_LIMIT) {
            break;
          }
          cursor = buildDeletedCursor(page[page.length - 1]!);
        }
        if (!restart) break;
      }
      if (epoch !== this.deletedEpoch) return;
      if (listGeneration !== this.deletedListGeneration) {
        this.deletedResyncNeeded = true;
        this.deletedStatus = this.deletedOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      // Abort any loadMoreDeleted started while this refresh was in flight and bump generation on commit.
      this.invalidateDeletedListRequests();
      replaceRows(this.deletedSummaries, collected);
      this.deletedOrderIds = collected.map((item) => item.id);
      this.deletedHasMore = lastPageLength === DEFAULT_NOTES_PAGE_LIMIT;
      this.deletedCursor =
        collected.length > 0 ? buildDeletedCursor(collected[collected.length - 1]!) : null;
      this.deletedAccessRevoked = false;
      this.deletedStatus = "ready";
      this.deletedError = null;
      this.deletedLoadMoreError = null;
      this.publish();
    } catch (error) {
      if (epoch !== this.deletedEpoch) return;
      if (error instanceof ApiError && error.status === 404) {
        this.handleActiveAccessRevoked(404);
        return;
      }
      if (error instanceof ApiError && error.status === 403) {
        this.handleDeletedAccessRevoked(403);
        return;
      }
      if (listGeneration !== this.deletedListGeneration) {
        this.deletedResyncNeeded = true;
        this.deletedStatus = this.deletedOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      if (isAbortError(error)) {
        this.deletedStatus = this.deletedOrderIds.length > 0 ? "ready" : "idle";
        this.publish();
        return;
      }
      this.deletedStatus = "error";
      this.deletedError = toNotesStoreError(error);
      this.publish();
    } finally {
      this.deletedControllers.delete(controller);
    }
  }

  private async fetchActiveDetail(
    noteId: string,
    force: boolean,
    controller: AbortController,
  ): Promise<NoteDetail | null> {
    const epoch = this.activeEpoch;
    this.setActiveDetailState(noteId, { status: "loading", error: null });
    this.publish();
    try {
      const detail = await this.api.getNote(this.scope.channelId, noteId, {
        signal: controller.signal,
      });
      if (epoch !== this.activeEpoch || controller.signal.aborted) return null;
      const existing = this.activeDetails.get(noteId);
      if (force || !existing || detail.version >= existing.version) {
        this.upsertActiveDetail(detail);
      }
      const existingSummary = this.activeSummaries.get(noteId);
      if (existingSummary && (force || detail.version >= existingSummary.version)) {
        upsertRow(this.activeSummaries, toNoteSummary(detail, existingSummary.order_token));
      }
      this.setActiveDetailState(noteId, { status: "ready", error: null });
      this.publish();
      return detail;
    } catch (error) {
      if (epoch !== this.activeEpoch || controller.signal.aborted) return null;
      if (isAbortError(error)) {
        this.setActiveDetailState(noteId, { status: "error", error: "network" });
        this.publish();
        return null;
      }
      if (error instanceof ApiError && error.status === 404) {
        try {
          await this.api.listNotes(this.scope.channelId, {
            limit: 1,
            signal: controller.signal,
          });
        } catch (verifyError) {
          if (epoch !== this.activeEpoch || controller.signal.aborted) return null;
          if (isAbortError(verifyError)) {
            this.setActiveDetailState(noteId, { status: "error", error: "network" });
            this.publish();
            return null;
          }
          if (
            verifyError instanceof ApiError &&
            (verifyError.status === 403 || verifyError.status === 404)
          ) {
            this.handleActiveAccessRevoked(verifyError.status);
            return null;
          }
          this.setActiveDetailState(noteId, {
            status: "error",
            error: toNotesStoreError(verifyError),
          });
          this.publish();
          return null;
        }
        if (epoch !== this.activeEpoch || controller.signal.aborted) return null;
        this.invalidateActiveListRequests();
        removeRow(this.activeSummaries, noteId);
        this.removeActiveDetail(noteId);
        this.activeOrderIds = this.activeOrderIds.filter((id) => id !== noteId);
        this.setActiveDetailState(noteId, { status: "notFound", error: "notFound" });
        if (this.activeHasMore) {
          this.activeCursorStale = true;
        }
        this.publish();
        return null;
      }
      if (error instanceof ApiError && error.status === 403) {
        this.handleActiveAccessRevoked(403);
        return null;
      }
      this.setActiveDetailState(noteId, { status: "error", error: toNotesStoreError(error) });
      this.publish();
      return null;
    }
  }

  private async fetchDeletedDetail(
    noteId: string,
    force: boolean,
    controller: AbortController,
  ): Promise<NoteDetail | null> {
    const epoch = this.deletedEpoch;
    this.setDeletedDetailState(noteId, { status: "loading", error: null });
    this.publish();
    try {
      const detail = await this.api.getDeletedNote(this.scope.channelId, noteId, {
        signal: controller.signal,
      });
      if (epoch !== this.deletedEpoch || controller.signal.aborted) return null;
      const existing = this.deletedDetails.get(noteId);
      if (force || !existing || detail.version >= existing.version) {
        this.upsertDeletedDetail(detail);
      }
      const existingSummary = this.deletedSummaries.get(noteId);
      if (existingSummary && (force || detail.version >= existingSummary.version)) {
        upsertRow(this.deletedSummaries, {
          id: detail.id,
          channel_id: detail.channel_id,
          title: detail.title,
          position: detail.position,
          version: detail.version,
          created_user_id: detail.created_user_id,
          created_at: detail.created_at,
          updated_at: detail.updated_at,
          deleted_at: detail.deleted_at ?? existingSummary.deleted_at,
        });
      }
      this.setDeletedDetailState(noteId, { status: "ready", error: null });
      this.publish();
      return detail;
    } catch (error) {
      if (epoch !== this.deletedEpoch || controller.signal.aborted) return null;
      if (isAbortError(error)) {
        this.setDeletedDetailState(noteId, { status: "error", error: "network" });
        this.publish();
        return null;
      }
      if (error instanceof ApiError && error.status === 404) {
        try {
          await this.api.listDeletedNotes(this.scope.channelId, {
            limit: 1,
            signal: controller.signal,
          });
        } catch (verifyError) {
          if (epoch !== this.deletedEpoch || controller.signal.aborted) return null;
          if (isAbortError(verifyError)) {
            this.setDeletedDetailState(noteId, { status: "error", error: "network" });
            this.publish();
            return null;
          }
          if (verifyError instanceof ApiError && verifyError.status === 404) {
            this.handleActiveAccessRevoked(404);
            return null;
          }
          if (verifyError instanceof ApiError && verifyError.status === 403) {
            this.handleDeletedAccessRevoked(403);
            return null;
          }
          this.setDeletedDetailState(noteId, {
            status: "error",
            error: toNotesStoreError(verifyError),
          });
          this.publish();
          return null;
        }
        if (epoch !== this.deletedEpoch || controller.signal.aborted) return null;
        this.invalidateDeletedListRequests();
        removeRow(this.deletedSummaries, noteId);
        this.removeDeletedDetail(noteId);
        this.deletedOrderIds = this.deletedOrderIds.filter((id) => id !== noteId);
        this.setDeletedDetailState(noteId, { status: "notFound", error: "notFound" });
        this.publish();
        return null;
      }
      if (error instanceof ApiError && error.status === 403) {
        this.handleDeletedAccessRevoked(403);
        return null;
      }
      this.setDeletedDetailState(noteId, { status: "error", error: toNotesStoreError(error) });
      this.publish();
      return null;
    }
  }

  private handleActiveAccessRevoked(status: number): void {
    this.activeEpoch += 1;
    this.deletedEpoch += 1;
    this.activeListGeneration += 1;
    this.deletedListGeneration += 1;
    this.activeResyncNeeded = false;
    this.deletedResyncNeeded = false;
    for (const controller of this.activeControllers) controller.abort();
    for (const controller of this.deletedControllers) controller.abort();
    this.activeControllers.clear();
    this.deletedControllers.clear();
    this.activeLoadMoreController = null;
    this.deletedLoadMoreController = null;
    this.activeDetailRequests.clear();
    this.deletedDetailRequests.clear();
    clearRows(this.activeSummaries);
    clearRows(this.deletedSummaries);
    clearRows(this.activeDetails);
    clearRows(this.deletedDetails);
    this.activeDetailLru.length = 0;
    this.deletedDetailLru.length = 0;
    this.activeDetailStateLru.length = 0;
    this.deletedDetailStateLru.length = 0;
    this.activeOrderIds = [];
    this.deletedOrderIds = [];
    this.activeDetailStates = {};
    this.deletedDetailStates = {};
    this.activeCursor = null;
    this.activeCursorStale = false;
    this.deletedCursor = null;
    this.activeHasMore = false;
    this.deletedHasMore = false;
    this.activeLoadingMore = false;
    this.deletedLoadingMore = false;
    this.accessRevoked = true;
    this.deletedAccessRevoked = true;
    this.activeStatus = "error";
    this.activeError = status === 403 ? "forbidden" : "notFound";
    this.activeLoadMoreError = null;
    this.deletedStatus = "error";
    this.deletedError = status === 403 ? "forbidden" : "notFound";
    this.deletedLoadMoreError = null;
    this.publish();
  }

  private handleDeletedAccessRevoked(status: number): void {
    this.deletedEpoch += 1;
    this.deletedListGeneration += 1;
    this.deletedResyncNeeded = false;
    for (const controller of this.deletedControllers) controller.abort();
    this.deletedControllers.clear();
    this.deletedLoadMoreController = null;
    this.deletedDetailRequests.clear();
    clearRows(this.deletedSummaries);
    clearRows(this.deletedDetails);
    this.deletedDetailLru.length = 0;
    this.deletedDetailStateLru.length = 0;
    this.deletedOrderIds = [];
    this.deletedDetailStates = {};
    this.deletedCursor = null;
    this.deletedHasMore = false;
    this.deletedLoadingMore = false;
    this.deletedAccessRevoked = true;
    this.deletedStatus = "error";
    this.deletedError = status === 403 ? "forbidden" : "notFound";
    this.deletedLoadMoreError = null;
    this.publish();
  }

  private addVisibilityListener(): void {
    if (this.disposed || this.visibilityListenerAttached) return;
    if (typeof document === "undefined") return;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.visibilityListenerAttached = true;
  }

  private removeVisibilityListener(): void {
    if (!this.visibilityListenerAttached) return;
    this.visibilityListenerAttached = false;
    if (typeof document === "undefined") return;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
  }

  private onVisibilityChange = (): void => {
    if (this.disposed || this.visibilityPaused) return;
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    const epoch = this.activeEpoch;
    void this.refreshActive().then(() => {
      if (
        this.disposed ||
        this.visibilityPaused ||
        this.accessRevoked ||
        epoch !== this.activeEpoch ||
        this.activeStatus !== "ready" ||
        this.activeError !== null
      ) {
        return;
      }
      const viewedNoteId = this.visibilityOptions.getViewedActiveNoteId?.();
      if (
        viewedNoteId &&
        this.activeDetails.has(viewedNoteId) &&
        !this.activeSummaries.has(viewedNoteId)
      ) {
        void this.loadActiveDetail(viewedNoteId, { force: true });
      }
    });
    if (
      this.deletedStatus === "ready" &&
      !this.deletedAccessRevoked &&
      (this.visibilityOptions.canReadDeleted?.() ?? true)
    ) {
      void this.refreshDeleted();
    }
  };
}

function evictIdleNotesStores(keepStore: MutableNotesStore): void {
  if (notesStores.size <= MAX_CACHED_NOTES_STORES) return;
  for (const candidate of Array.from(notesStores.values())) {
    if (notesStores.size <= MAX_CACHED_NOTES_STORES) break;
    if (candidate === keepStore) continue;
    if (candidate.isIdleForEviction()) {
      candidate.dispose();
    }
  }
}

export function acquireNotesStore(scope: NotesScopeKey, api: ChannelNotesApi): NotesStore {
  const key = serializeNotesScopeKey(scope);
  const existing = notesStores.get(key);
  if (existing) {
    notesStores.delete(key);
    notesStores.set(key, existing);
    existing.setApi(api);
    return existing;
  }
  const store = new MutableNotesStore(scope, api);
  notesStores.set(key, store);
  evictIdleNotesStores(store);
  return store;
}

export function resetAllNotesStores(): void {
  const stores = [...notesStores.values()];
  notesStores.clear();
  for (const store of stores) store.dispose();
}

subscribeAuthSessionEnded((event) => {
  if (event === "logout" || event === "reset" || event === "expired") {
    resetAllNotesStores();
  }
});
