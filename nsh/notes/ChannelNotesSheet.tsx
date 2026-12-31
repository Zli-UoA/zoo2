import { effect, lifecycle, signal, Text, View, Scroll, openUrl, type Signal } from "nsh";
import { Button, Sheet } from "nsh/base";
import { sheetPopupClass, sheetScrollMaxHeight, TextField, UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { formatTimestamp, type ChannelNote, type ChannelNoteSummary, type ZeeeCatalogue } from "../src/types";
import { MAX_ACTIVE_NOTES_PER_CHANNEL, NOTES_PAGE_LIMIT, noteAfterCursor, validateNoteInput, type NoteValidationError } from "../src/notes";
import { openExternalUrl } from "../app/prelude";
import { MfmContent } from "../mfm/MfmContent";

export function noteValidationErrorText(error: NoteValidationError): string {
  switch (error) {
    case "titleRequired":
      return t("notes.errorTitleRequired");
    case "titleTooLong":
      return t("notes.errorTitleTooLong");
    case "contentTooLong":
      return t("notes.errorContentTooLong");
    case "nulNotAllowed":
      return t("notes.errorNulNotAllowed");
  }
}

export function noteFailureText(
  result: {
    error?: string;
    status?: number;
    code?: string;
  },
  kind: "load" | "save" | "delete" | "create",
): string {
  if (result.status === 403) return t("notes.errorForbidden");
  if (result.status === 404) return t("notes.errorNotFound");
  if (result.status === 409) {
    return kind === "create" ? t("notes.errorCapacityExceeded") : t("notes.errorConflict");
  }
  if (result.status === undefined || result.status === 408 || result.status >= 500) {
    return t("notes.errorNetwork");
  }
  if (kind === "load") return t("notes.loadError");
  if (kind === "delete") return t("notes.deleteError");
  if (kind === "save") return t("notes.saveError");
  return result.error ?? t("notes.errorUnknown");
}

export function ZeeeNotesPicker(props: {
  session: Session;
  channelId: () => string | null;
  onImported: (note: ChannelNote) => void;
}) {
  const session = props.session;
  const query = signal("");
  const catalogue = signal<ZeeeCatalogue | null>(null);
  const selectedId = signal("");
  const loading = signal(true);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const account = signal<"connect" | "reconnect" | "unknown" | null>(null);
  const revocationWarning = signal(false);
  let alive = true;
  let loadSeq = 0;
  let loadAbort: AbortController | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const pages = () => catalogue()?.pages ?? [];
  const canImport = () => {
    const selected = selectedId();
    return selected !== "" && pages().some((page) => page.id === selected && !page.linked);
  };

  const cancelLoad = () => {
    loadSeq += 1;
    loadAbort?.abort();
    loadAbort = null;
  };

  const load = async (cursor?: string) => {
    const channelId = props.channelId();
    if (!alive || !channelId || busy()) return;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    const seq = ++loadSeq;
    if (!cursor) selectedId.set("");
    loading.set(true);
    error.set(null);
    const result = await session.listZeeeNotes(
      channelId,
      query().trim(),
      cursor ?? null,
      controller.signal,
    );
    if (!alive || seq !== loadSeq || controller.signal.aborted) return;
    loading.set(false);
    if (result.ok && result.catalogue) {
      account.set(null);
      revocationWarning.set(false);
      if (cursor) {
        const previous = catalogue();
        const existing = previous?.pages ?? [];
        const seen = new Set(existing.map((page) => page.id));
        catalogue.set({
          pages: [
            ...existing,
            ...result.catalogue.pages.filter((page) => !seen.has(page.id)),
          ],
          cursor: result.catalogue.cursor,
        });
      } else {
        catalogue.set(result.catalogue);
      }
      return;
    }
    const transient =
      result.status === undefined || result.status >= 500 || result.status === 429;
    if (cursor && transient) {
      error.set(t("notes.zeeeUnavailable"));
      return;
    }
    catalogue.set(null);
    selectedId.set("");
    if (result.code === "ZEEE_ACCOUNT_REQUIRED") {
      account.set(result.connected === true ? "reconnect" : "connect");
    } else {
      account.set(null);
      error.set(t("notes.zeeeUnavailable"));
    }
  };

  const markLinked = (pageId: string, linked: boolean) => {
    const current = catalogue();
    if (!current) return;
    catalogue.set({
      ...current,
      pages: current.pages.map((page) =>
        page.id === pageId ? { ...page, linked } : page,
      ),
    });
  };

  const removePage = (pageId: string) => {
    const current = catalogue();
    if (!current) return;
    catalogue.set({
      ...current,
      pages: current.pages.filter((page) => page.id !== pageId),
    });
  };

  const sayDisconnect = async () => {
    if (busy()) return;
    const dialog = await showConfirm({
      title: t("notes.zeeeDisconnect"),
      description: t("notes.zeeeDisconnectHelp"),
      actions: [
        { id: "disconnect", label: t("notes.zeeeDisconnect"), role: "destructive" },
        { id: "cancel", label: t("notes.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "disconnect") return;
    await changeConnection(false);
  };

  const changeConnection = async (connect: boolean) => {
    const channelId = props.channelId();
    if (busy() || (connect && !channelId)) return;
    busy.set(true);
    error.set(null);
    if (connect) {
      const result = await session.startZeeeOAuth(channelId!);
      if (!alive) return;
      busy.set(false);
      if (result.ok && result.authorizeUrl) {
        void openUrl(result.authorizeUrl).catch(() => {
          error.set(t("notes.zeeeUnavailable"));
        });
      } else {
        error.set(t("notes.zeeeUnavailable"));
      }
      return;
    }
    const outcome = await session.disconnectZeee();
    if (!alive) return;
    busy.set(false);
    if (!outcome.ok) {
      error.set(t("notes.zeeeUnavailable"));
      return;
    }
    catalogue.set(null);
    selectedId.set("");
    revocationWarning.set(outcome.revocationConfirmed !== true);
    if (outcome.statusUnknown) {
      account.set("unknown");
    } else if (outcome.reconnected) {
      account.set(null);
      void load();
    } else {
      account.set("connect");
    }
  };

  const importSelected = async () => {
    const channelId = props.channelId();
    const pageId = selectedId();
    if (!alive || !channelId || !canImport() || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.importZeeeNote(channelId, pageId);
    if (!alive) return;
    busy.set(false);
    if (result.ok && result.note) {
      catalogue.set(null);
      selectedId.set("");
      props.onImported(result.note);
      return;
    }
    if (result.code === "ZEEE_ACCOUNT_REQUIRED") {
      account.set(result.connected === true ? "reconnect" : "connect");
      catalogue.set(null);
      selectedId.set("");
      return;
    }
    if (result.code === "ZEEE_ALREADY_LINKED") {
      markLinked(pageId, true);
      selectedId.set("");
      error.set(t("notes.zeeeDuplicate"));
      return;
    }
    if (result.status === 404) {
      removePage(pageId);
      selectedId.set("");
      error.set(t("notes.zeeeMissing"));
      return;
    }
    if (result.status === 409) error.set(t("notes.errorCapacityExceeded"));
    else if (result.status === 403) error.set(t("notes.errorForbidden"));
    else if (result.status === 400) error.set(t("notes.zeeeLimit"));
    else error.set(t("notes.zeeeUnavailable"));
  };

  effect(() => {
    alive = true;
    return () => {
      alive = false;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelLoad();
    };
  });

  let refreshedMe = false;
  effect(() => {
    if (refreshedMe) return;
    refreshedMe = true;
    void session.refreshMe();
  });

  effect(() => {
    const text = query();
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(
      () => {
        debounceTimer = null;
        if (alive) void load();
      },
      text ? 300 : 0,
    );
    return () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelLoad();
    };
  });

  let previousLifecycle = lifecycle();
  effect(() => {
    const state = lifecycle();
    if (state === "active" && previousLifecycle !== "active" && !busy()) {
      previousLifecycle = state;
      void session.refreshMe().then(() => {
        if (!alive) return;
        selectedId.set("");
        catalogue.set(null);
        revocationWarning.set(false);
        error.set(null);
        void load();
      });
      return;
    }
    previousLifecycle = state;
  });

  return (
    <View class="gap-3">
      <Text class="text-xs text-muted-foreground">{t("notes.zeeeHelp")}</Text>
      <If when={account() === "unknown"}>
        <Text class="text-sm text-muted-foreground">
          {t("notes.zeeeStatusUnknown")}
        </Text>
      </If>
      <If when={account() !== null && account() !== "unknown"}>
        <Text class="text-sm text-muted-foreground">{t("notes.zeeeAccount")}</Text>
      </If>
      <If when={account() !== null}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID="zeee-open"
          onPress={() =>
            openExternalUrl("https://zeee.zli.works", session)
          }
        >
          <Text class="text-xs font-medium text-primary">{t("notes.zeeeOpen")}</Text>
        </UiButton>
      </If>
      <If when={account() === null}>
        <TextField
          testID="zeee-query"
          value={query()}
          placeholder={t("notes.zeeeSearch")}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={120}
          disabled={busy()}
          onChange={(event) => {
            loadAbort?.abort();
            query.set(event.value);
            catalogue.set(null);
            selectedId.set("");
            error.set(null);
            loading.set(true);
          }}
        />
        <If when={loading()}>
          <Text class="text-sm text-muted-foreground">{t("notes.zeeeLoading")}</Text>
        </If>
        <If when={!loading() && catalogue() !== null && pages().length === 0}>
          <Text class="text-sm text-muted-foreground">{t("notes.zeeeEmpty")}</Text>
        </If>
        <Each of={pages()} key={(page) => page.id}>
          {(page) => (
            <Button
              testID={`zeee-page-${page().id}`}
              disabled={busy() || page().linked}
              onPress={() => {
                selectedId.set(page().id);
                error.set(null);
              }}
              accessibilityState={{ selected: selectedId() === page().id }}
              class={
                selectedId() === page().id
                  ? "flex-row items-center gap-3 rounded-xl border border-primary bg-primary/10 px-3 py-2 active:opacity-80 disabled:opacity-50"
                  : "flex-row items-center gap-3 rounded-xl border border-border bg-background px-3 py-2 active:bg-accent disabled:opacity-50"
              }
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground line-clamp-2">
                  {page().title}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("notes.zeeeAuthor", { author: page().author })}
                </Text>
              </View>
              <If when={page().linked}>
                <Text class="text-xs text-muted-foreground">
                  {t("notes.zeeeAlready")}
                </Text>
              </If>
              <If when={!page().linked && selectedId() === page().id}>
                <Text class="text-base text-primary">✓</Text>
              </If>
            </Button>
          )}
        </Each>
        <If when={(catalogue()?.cursor ?? null) !== null}>
          <UiButton
            variant="ghost"
            size="sm"
            class="self-start"
            testID="zeee-load-more"
            disabled={busy() || loading()}
            onPress={() => {
              const cursor = catalogue()?.cursor;
              if (cursor) void load(cursor);
            }}
          >
            <Text class="text-xs font-medium text-primary">{t("notes.loadMore")}</Text>
          </UiButton>
        </If>
        <If when={!loading() && pages().length > 0}>
          <Text class="text-xs text-muted-foreground">
            {t("notes.zeeeShown", { count: pages().length })}
          </Text>
        </If>
      </If>
      <If when={loading() || (account() !== null && busy() && account() !== "unknown")}>
        <Text class="text-sm text-muted-foreground">{t("notes.zeeeLoading")}</Text>
      </If>
      <If when={revocationWarning()}>
        <View role="alert">
          <Text class="text-xs text-destructive">{t("notes.zeeeRevocationUnknown")}</Text>
        </View>
      </If>
      <If when={error() !== null}>
        <View role="alert">
          <Text class="text-sm text-destructive">{error() ?? ""}</Text>
        </View>
      </If>
      <View class="flex-row flex-wrap gap-2">
        <If when={account() !== null && account() !== "unknown"}>
          <UiButton
            variant="primary"
            size="md"
            testID="zeee-connect"
            disabled={busy() || loading()}
            onPress={() => void changeConnection(true)}
          >
            <Text class="text-xs font-semibold text-primary-foreground">
              {t("notes.zeeeManage")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            account() === "reconnect" ||
            (account() === null && (catalogue() !== null || error() !== null))
          }
        >
          <UiButton
            variant="secondary"
            size="md"
            testID="zeee-disconnect"
            disabled={busy()}
            onPress={() => void sayDisconnect()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notes.zeeeDisconnect")}
            </Text>
          </UiButton>
        </If>
        <If when={account() !== null || (catalogue() === null && error() !== null)}>
          <UiButton
            variant="secondary"
            size="md"
            testID="zeee-retry"
            disabled={loading() || busy()}
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notes.retry")}
            </Text>
          </UiButton>
        </If>
        <If when={account() === null && (catalogue() !== null || loading())}>
          <UiButton
            variant="primary"
            size="md"
            testID="zeee-start"
            disabled={!canImport() || busy() || loading()}
            onPress={() => void importSelected()}
          >
            <Text class="text-xs font-semibold text-primary-foreground">
              {busy() ? t("notes.saving") : t("notes.zeeeStart")}
            </Text>
          </UiButton>
        </If>
      </View>
    </View>
  );
}

export function ChannelNotesSheet(props: {
  session: Session;
  channelId: () => string | null;
  open: Signal<boolean>;
}) {
  const session = props.session;
  const mode = signal<"list" | "detail" | "create" | "edit" | "zeee" | "reorder">("list");
  const notes = signal<ChannelNoteSummary[]>([]);
  const notesHasMore = signal(false);
  const notesLoadingMore = signal(false);
  const selected = signal<ChannelNote | null>(null);
  const loading = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const title = signal("");
  const content = signal("");
  const reorderOriginal = signal<string[]>([]);
  const reorderDraft = signal<string[]>([]);
  const reorderTitles = signal<Record<string, string>>({});
  const reorderLoading = signal(false);
  const reorderError = signal<"conflict" | "forbidden" | "failed" | null>(null);
  let reorderSeq = 0;
  let detailRefreshBusy = false;

  const channel = () => {
    const id = props.channelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const isPublicChannel = () => {
    const current = channel();
    return current !== undefined && !current.is_private && !current.is_dm;
  };
  const canEdit = () => {
    const id = props.channelId();
    const current = channel();
    return (
      id !== null &&
      current !== undefined &&
      session.isMember(id) &&
      current.archive_at === null &&
      !session.isChannelEncrypted(current)
    );
  };
  const readOnlyHint = () => {
    const current = channel();
    if (!current) return null;
    if (current.archive_at !== null) return t("notes.readOnlyArchived");
    const id = props.channelId();
    if (id !== null && !session.isMember(id)) return t("notes.readOnlyMembersOnly");
    return null;
  };
  const headerTitle = () => {
    if (mode() === "create") return t("notes.new");
    if (mode() === "zeee") return t("notes.zeeeImport");
    if (mode() === "reorder") return t("notes.reorder");
    if (mode() === "detail" || mode() === "edit") {
      return selected()?.title || t("notes.title");
    }
    return t("notes.title");
  };

  const loadList = async () => {
    const id = props.channelId();
    if (!id) return;
    loading.set(true);
    error.set(null);
    const result = await session.listChannelNotes(id);
    if (!props.open()) return;
    loading.set(false);
    if (result.ok && result.notes) {
      notes.set(result.notes);
      notesHasMore.set(result.notes.length >= 50);
    } else {
      error.set(noteFailureText(result, "load"));
    }
  };

  const loadMoreNotes = async () => {
    const id = props.channelId();
    const current = notes();
    const last = current[current.length - 1];
    if (!id || !last || notesLoadingMore() || loading()) return;
    notesLoadingMore.set(true);
    error.set(null);
    const result = await session.listChannelNotes(id, { after: noteAfterCursor(last) });
    if (!props.open()) return;
    notesLoadingMore.set(false);
    if (result.ok && result.notes) {
      const seen = new Set(notes().map((note) => note.id));
      notes.set([...notes(), ...result.notes.filter((note) => !seen.has(note.id))]);
      notesHasMore.set(result.notes.length >= 50);
      return;
    }
    if (result.status === 409) {
      error.set(t("notes.errorConflict"));
      notesHasMore.set(false);
      void loadList();
    } else {
      error.set(noteFailureText(result, "load"));
    }
  };

  let lastOpen = false;
  effect(() => {
    const open = props.open();
    if (open && !lastOpen) {
      lastOpen = true;
      reorderSeq += 1;
      void Promise.resolve().then(() => {
        mode.set("list");
        selected.set(null);
        notes.set([]);
        notesHasMore.set(false);
        notesLoadingMore.set(false);
        error.set(null);
        title.set("");
        content.set("");
        reorderOriginal.set([]);
        reorderDraft.set([]);
        reorderTitles.set({});
        reorderLoading.set(false);
        reorderError.set(null);
        void session.refreshMe();
        void loadList();
      });
    } else if (!open) {
      lastOpen = false;
      reorderSeq += 1;
    }
  });

  const openNote = async (summary: ChannelNoteSummary) => {
    const id = props.channelId();
    if (!id || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.getChannelNote(id, summary.id);
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok || !result.note) {
      error.set(noteFailureText(result, "load"));
      return;
    }
    selected.set(result.note);
    mode.set("detail");
  };

  const startCreate = () => {
    if (!canEdit()) return;
    selected.set(null);
    title.set("");
    content.set("");
    error.set(null);
    mode.set("create");
  };

  const startEdit = (note: ChannelNote) => {
    if (note.zeee) return;
    title.set(note.title);
    content.set(note.content);
    error.set(null);
    mode.set("edit");
  };

  const cancelReorder = () => {
    reorderSeq += 1;
    reorderLoading.set(false);
    reorderError.set(null);
    reorderOriginal.set([]);
    reorderDraft.set([]);
    reorderTitles.set({});
    mode.set("list");
  };

  const goBack = () => {
    error.set(null);
    if (mode() === "edit") {
      mode.set("detail");
      return;
    }
    if (mode() === "reorder") {
      cancelReorder();
      return;
    }
    if (mode() === "detail") {
      error.set(null);
      mode.set("list");
      void loadList();
      return;
    }
    mode.set("list");
  };

  const save = async () => {
    const id = props.channelId();
    if (!id || busy() || !canEdit()) return;
    const validation = validateNoteInput({ title: title(), content: content() });
    if (!validation.ok) {
      error.set(noteValidationErrorText(validation.error));
      return;
    }
    busy.set(true);
    error.set(null);
    const result =
      mode() === "create"
        ? await session.createChannelNote(id, validation.trimmedTitle, content())
        : await session.updateChannelNote(
            id,
            selected()!.id,
            validation.trimmedTitle,
            content(),
            selected()!.version,
          );
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok || !result.note) {
      error.set(noteFailureText(result, mode() === "create" ? "create" : "save"));
      return;
    }
    selected.set(result.note);
    mode.set("detail");
    void loadList();
  };

  const remove = async () => {
    const id = props.channelId();
    const note = selected();
    if (!id || !note || busy() || !canEdit()) return;
    const dialog = await showConfirm({
      title: t("notes.deleteConfirmTitle"),
      description: t("notes.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("notes.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "delete") return;
    busy.set(true);
    error.set(null);
    const result = await session.deleteChannelNote(id, note.id, note.version);
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok) {
      error.set(noteFailureText(result, "delete"));
      return;
    }
    selected.set(null);
    mode.set("list");
    void loadList();
  };

  const refreshSelectedNote = async () => {
    const id = props.channelId();
    const note = selected();
    if (
      detailRefreshBusy ||
      !id ||
      !note ||
      !note.zeee ||
      busy() ||
      mode() !== "detail" ||
      !props.open()
    ) {
      return;
    }
    detailRefreshBusy = true;
    try {
      const result = await session.getChannelNote(id, note.id);
      if (
        result.ok &&
        result.note &&
        props.open() &&
        mode() === "detail" &&
        selected()?.id === note.id &&
        !busy()
      ) {
        selected.set(result.note);
      }
    } finally {
      detailRefreshBusy = false;
    }
  };

  const unlinkSelected = async () => {
    const id = props.channelId();
    const note = selected();
    if (!id || !note || !note.zeee || busy() || !canEdit()) return;
    const dialog = await showConfirm({
      title: t("notes.zeeeUnlink"),
      description: t("notes.zeeeUnlinkHelp"),
      actions: [
        { id: "unlink", label: t("notes.zeeeUnlink"), role: "destructive" },
        { id: "cancel", label: t("notes.cancel"), role: "cancel" },
      ],
    });
    if (dialog.action !== "unlink") return;
    busy.set(true);
    error.set(null);
    const result = await session.unlinkZeeeNote(id, note.id, note.version);
    if (!props.open()) return;
    if (result.ok && result.note) {
      busy.set(false);
      selected.set(result.note);
      void loadList();
      return;
    }
    if (result.status === 409) error.set(t("notes.errorConflict"));
    else error.set(t("notes.zeeeUnavailable"));
    const latest = await session.getChannelNote(id, note.id);
    busy.set(false);
    if (
      latest.ok &&
      latest.note &&
      props.open() &&
      mode() === "detail" &&
      selected()?.id === note.id
    ) {
      selected.set(latest.note);
    }
  };

  const prepareReorder = async () => {
    const id = props.channelId();
    if (!id || !canEdit()) return;
    const seq = ++reorderSeq;
    reorderLoading.set(true);
    reorderError.set(null);
    const collected: ChannelNoteSummary[] = [];
    let after: string | undefined;
    let finished = false;
    for (let page = 0; page < 50 && !finished; page += 1) {
      const result = await session.listChannelNotes(id, {
        limit: NOTES_PAGE_LIMIT,
        after,
      });
      if (seq !== reorderSeq || !props.open()) return;
      if (!result.ok || !result.notes) {
        reorderLoading.set(false);
        reorderError.set(
          result.status === 409
            ? "conflict"
            : result.status === 403
              ? "forbidden"
              : "failed",
        );
        return;
      }
      collected.push(...result.notes);
      if (
        result.notes.length < NOTES_PAGE_LIMIT ||
        collected.length >= MAX_ACTIVE_NOTES_PER_CHANNEL
      ) {
        finished = true;
        break;
      }
      const last = result.notes[result.notes.length - 1];
      if (!last) {
        finished = true;
        break;
      }
      after = noteAfterCursor(last);
    }
    if (seq !== reorderSeq || !props.open()) return;
    if (!finished) {
      reorderLoading.set(false);
      reorderError.set("failed");
      return;
    }
    const titles: Record<string, string> = {};
    const ids: string[] = [];
    for (const note of collected) {
      if (ids.includes(note.id) || ids.length >= MAX_ACTIVE_NOTES_PER_CHANNEL) continue;
      titles[note.id] = note.title;
      ids.push(note.id);
    }
    reorderTitles.set(titles);
    reorderOriginal.set(ids);
    reorderDraft.set([...ids]);
    reorderLoading.set(false);
  };

  const openReorder = () => {
    if (!canEdit()) return;
    reorderOriginal.set([]);
    reorderDraft.set([]);
    reorderTitles.set({});
    reorderError.set(null);
    mode.set("reorder");
    void prepareReorder();
  };

  const moveReorder = (index: number, delta: number) => {
    if (!canEdit() || busy() || reorderLoading()) return;
    const draft = reorderDraft();
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    const next = [...draft];
    const value = next[index];
    next[index] = next[target];
    next[target] = value;
    reorderDraft.set(next);
  };

  const isReorderDirty = () => {
    const draft = reorderDraft();
    const original = reorderOriginal();
    return (
      draft.length !== original.length ||
      draft.some((id, index) => id !== original[index])
    );
  };

  const resetReorder = () => {
    if (!canEdit() || busy() || reorderLoading()) return;
    reorderDraft.set([...reorderOriginal()]);
    reorderError.set(null);
  };

  const saveReorder = async () => {
    const id = props.channelId();
    if (
      !id ||
      !canEdit() ||
      busy() ||
      reorderLoading() ||
      !isReorderDirty()
    ) {
      return;
    }
    busy.set(true);
    reorderError.set(null);
    const result = await session.reorderChannelNotes(
      id,
      [...reorderOriginal()],
      [...reorderDraft()],
    );
    busy.set(false);
    if (!props.open()) return;
    if (!result.ok) {
      reorderError.set(
        result.status === 409
          ? "conflict"
          : result.status === 403
            ? "forbidden"
            : "failed",
      );
      return;
    }
    reorderOriginal.set([...reorderDraft()]);
    reorderError.set(null);
    mode.set("list");
    void loadList();
  };

  effect(() => {
    const linkedId =
      props.open() && mode() === "detail" && selected()?.zeee
        ? selected()?.id ?? null
        : null;
    const current = channel();
    if (linkedId === null || !current || current.is_private || current.is_dm) {
      return;
    }
    const timer = setInterval(() => {
      if (lifecycle() !== "background") void refreshSelectedNote();
    }, 60_000);
    return () => clearInterval(timer);
  });

  let previousLifecycle = lifecycle();
  effect(() => {
    const state = lifecycle();
    if (
      state === "active" &&
      previousLifecycle !== "active" &&
      props.open() &&
      mode() === "detail" &&
      selected()?.zeee
    ) {
      previousLifecycle = state;
      void refreshSelectedNote();
      return;
    }
    previousLifecycle = state;
  });

  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("notes.title")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <If when={mode() !== "list"}>
            <UiButton
              variant="ghost"
              size="icon"
              onPress={goBack}
              accessibilityLabel={t("notes.back")}
            >
              <Text class="text-2xl text-foreground">‹</Text>
            </UiButton>
          </If>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {headerTitle()}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.open.set(false)}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={session.isChannelEncrypted(channel())}>
        <Text class="text-sm text-muted-foreground">
          {t("notes.encryptedUnavailable")}
        </Text>
      </If>
      <If when={!session.isChannelEncrypted(channel())}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(480) }} contentClass="gap-3">
          <If when={mode() !== "reorder" && error() !== null}>
            <View role="alert">
              <Text class="text-sm text-destructive">{error() ?? ""}</Text>
            </View>
          </If>
          <If when={mode() === "list"}>
            <View class="gap-2">
              <If when={canEdit()}>
                <View class="flex-row flex-wrap gap-2">
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="note-new"
                    onPress={startCreate}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {t("notes.new")}
                    </Text>
                  </UiButton>
                  <If when={isPublicChannel() && session.me()?.zeee_enabled === true}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="note-zeee-import"
                      onPress={() => {
                        error.set(null);
                        mode.set("zeee");
                      }}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.zeeeImport")}
                      </Text>
                    </UiButton>
                  </If>
                  <If when={notes().length > 1}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="note-reorder"
                      onPress={openReorder}
                      disabled={busy()}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.reorder")}
                      </Text>
                    </UiButton>
                  </If>
                </View>
              </If>
              <If when={readOnlyHint() !== null}>
                <Text class="text-xs text-muted-foreground">{readOnlyHint() ?? ""}</Text>
              </If>
              <If when={loading()}>
                <Text class="text-sm text-muted-foreground">
                  {t("notes.loading")}
                </Text>
              </If>
              <If when={!loading() && notes().length === 0}>
                <Text class="text-sm text-muted-foreground">
                  {t("notes.empty")}
                </Text>
              </If>
              <Each of={notes()} key={(note) => note.id}>
                {(note) => (
                  <UiButton
                    variant="outline"
                    size="md"
                    class="justify-between gap-2"
                    testID={`note-row-${note().id}`}
                    onPress={() => void openNote(note())}
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-semibold text-foreground line-clamp-1">
                        {note().title}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {t("notes.updatedAt", {
                          time: formatTimestamp(note().updated_at),
                        })}
                      </Text>
                    </View>
                    <Text class="text-sm text-muted-foreground">›</Text>
                  </UiButton>
                )}
              </Each>
              <If when={notesHasMore()}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  testID="note-load-more"
                  disabled={notesLoadingMore() || loading()}
                  onPress={() => void loadMoreNotes()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("notes.loadMore")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={mode() === "zeee"}>
            <ZeeeNotesPicker
              session={session}
              channelId={props.channelId}
              onImported={(note) => {
                selected.set(note);
                error.set(null);
                mode.set("detail");
                void loadList();
              }}
            />
          </If>
          <If when={mode() === "reorder"}>
            <View class="gap-3">
              <Text class="text-lg font-semibold text-foreground">
                {t("notes.reorderHeading")}
              </Text>
              <Text class="text-xs text-muted-foreground">{t("notes.reorderHint")}</Text>
              <If when={!canEdit() && readOnlyHint() !== null}>
                <View role="alert">
                  <Text class="text-sm text-destructive">{readOnlyHint() ?? ""}</Text>
                </View>
              </If>
              <If when={reorderError() === "conflict"}>
                <View class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border bg-secondary/40 p-3">
                  <Text class="min-w-0 flex-1 text-sm text-foreground">
                    {t("notes.reorderConflict")}
                  </Text>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="note-reorder-reload"
                    disabled={!canEdit() || reorderLoading() || busy()}
                    onPress={() => void prepareReorder()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("notes.reload")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={reorderError() !== null && reorderError() !== "conflict"}>
                <View role="alert">
                  <Text class="text-sm text-destructive">
                    {reorderError() === "forbidden"
                      ? t("notes.errorForbidden")
                      : t("notes.reorderError")}
                  </Text>
                </View>
              </If>
              <If when={reorderLoading()}>
                <Text class="text-sm text-muted-foreground">{t("notes.loading")}</Text>
              </If>
              <If when={!reorderLoading() && reorderError() === null}>
                <View class="gap-1">
                  <Each of={reorderDraft()} key={(id) => id}>
                    {(id, index) => (
                      <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-2">
                        <Text class="min-w-0 flex-1 text-sm text-foreground line-clamp-1">
                          {reorderTitles()[id()] ?? id()}
                        </Text>
                        <View class="flex-row gap-1">
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID={`note-move-up-${id()}`}
                            accessibilityLabel={t("notes.moveUpNote", {
                              title: reorderTitles()[id()] ?? id(),
                            })}
                            disabled={!canEdit() || busy() || index() === 0}
                            onPress={() => moveReorder(index(), -1)}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("notes.moveUp")}
                            </Text>
                          </UiButton>
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID={`note-move-down-${id()}`}
                            accessibilityLabel={t("notes.moveDownNote", {
                              title: reorderTitles()[id()] ?? id(),
                            })}
                            disabled={
                              !canEdit() ||
                              busy() ||
                              index() === reorderDraft().length - 1
                            }
                            onPress={() => moveReorder(index(), 1)}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("notes.moveDown")}
                            </Text>
                          </UiButton>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
                <View class="flex-row flex-wrap gap-2">
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="note-reorder-save"
                    disabled={!canEdit() || busy() || !isReorderDirty()}
                    onPress={() => void saveReorder()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {busy() ? t("notes.saving") : t("notes.saveOrder")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="note-reorder-reset"
                    disabled={!canEdit() || busy() || !isReorderDirty()}
                    onPress={resetReorder}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("notes.reset")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="secondary"
                    size="md"
                    onPress={cancelReorder}
                    disabled={busy()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("notes.cancel")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={reorderLoading() || reorderError() !== null}>
                <UiButton
                  variant="secondary"
                  size="md"
                  class="self-start"
                  onPress={cancelReorder}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("notes.cancel")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={mode() === "detail" && selected() !== null}>
            <View class="gap-3">
              <Text class="text-xl font-semibold text-foreground">
                {selected()?.title ?? ""}
              </Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-xs text-muted-foreground">
                  {t("notes.updatedAt", {
                    time: formatTimestamp(selected()?.updated_at ?? ""),
                  })}
                </Text>
              </View>
              <If when={selected()?.zeee !== null && selected()?.zeee !== undefined}>
                <View
                  testID="note-zeee-link"
                  class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
                >
                  <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
                    {isPublicChannel()
                      ? selected()?.zeee?.failed
                        ? t("notes.zeeeFailed")
                        : t("notes.zeeeLinked")
                      : t("notes.zeeePrivate")}
                  </Text>
                  <If when={isPublicChannel()}>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      testID="note-zeee-open"
                      onPress={() =>
                        openExternalUrl(
                          `https://zeee.zli.works/pages/${encodeURIComponent(
                            selected()?.zeee?.page_id ?? "",
                          )}`,
                          session,
                        )
                      }
                    >
                      <Text class="text-xs font-medium text-primary">
                        {t("notes.zeeeOpen")}
                      </Text>
                    </UiButton>
                  </If>
                  <If when={canEdit()}>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      testID="note-zeee-unlink"
                      disabled={busy()}
                      onPress={() => void unlinkSelected()}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("notes.zeeeUnlink")}
                      </Text>
                    </UiButton>
                  </If>
                </View>
              </If>
              <If when={(selected()?.content.trim() ?? "") !== ""}>
                <View class="rounded-xl border border-border bg-background p-3">
                  <MfmContent
                    content={() => selected()?.content ?? ""}
                    session={session}
                    interactive={false}
                  />
                </View>
              </If>
              <If when={canEdit()}>
                <View class="flex-row gap-2">
                  <If when={selected()?.zeee === null || selected()?.zeee === undefined}>
                    <UiButton
                      variant="secondary"
                      size="md"
                      class="flex-1"
                      testID="note-edit"
                      onPress={() => selected() && startEdit(selected()!)}
                      disabled={busy()}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("notes.edit")}
                      </Text>
                    </UiButton>
                  </If>
                  <UiButton
                    variant="danger"
                    size="md"
                    class="flex-1"
                    testID="note-delete"
                    onPress={() => void remove()}
                    disabled={busy()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {t("notes.delete")}
                    </Text>
                  </UiButton>
                </View>
              </If>
            </View>
          </If>
          <If when={mode() === "create" || mode() === "edit"}>
            <View class="gap-3">
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.titleLabel")}
                </Text>
                <TextField
                  testID="note-title-input"
                  value={title()}
                  onChange={(event) => title.set(event.value)}
                  placeholder={t("notes.titlePlaceholder")}
                  maxLength={200}
                />
              </View>
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.contentLabel")}
                </Text>
                <TextField
                  testID="note-content-input"
                  value={content()}
                  onChange={(event) => content.set(event.value)}
                  placeholder={t("notes.contentPlaceholder")}
                  multiline
                  maxLength={100000}
                  style={{ minHeight: 200, maxHeight: 320 }}
                />
              </View>
              <If when={readOnlyHint() !== null && !canEdit()}>
                <View role="alert">
                  <Text class="text-sm text-destructive">{readOnlyHint() ?? ""}</Text>
                </View>
              </If>
              <View class="flex-row justify-end gap-2">
                <UiButton
                  variant="secondary"
                  size="md"
                  onPress={goBack}
                  disabled={busy()}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="note-save"
                  onPress={() => void save()}
                  disabled={busy() || !canEdit() || title().trim() === ""}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {busy() ? t("notes.saving") : t("notes.save")}
                  </Text>
                </UiButton>
              </View>
            </View>
          </If>
        </Scroll>
      </If>
    </Sheet>
  );
}
