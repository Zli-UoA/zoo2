import { effect, lifecycle, signal, Text, View, Scroll, Picker, locale } from "nsh";
import { SegmentedTabs, sheetScrollMaxHeight, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { SLACK_IMPORT_RUNNING, applyBulkAction, applyBulkArchive, defaultMappings, isSlackExport, mappingFor, retryableFiles, slackImportsSnapshot, splitSlackImports, targetChoices, type SlackChannelMapping, type SlackChannelSummary, type SlackImport } from "../src/admin";
import { formatTimestamp, parseTimestamp } from "../src/types";
import type { AdminActionResult } from "../admin/AdminPanels";

export function slackImportFailure(result: AdminActionResult): string {
  if (result.status === 403) return t("admin.slackImport.forbidden");
  if (result.status && result.error) return result.error;
  return t("admin.slackImport.failed");
}

export function slackJobTitle(job: SlackImport): string {
  return isSlackExport(job)
    ? job.file_name
    : t("admin.slackImport.runTitle", { name: job.file_name });
}

export function slackImportedToLabel(
  target: NonNullable<SlackChannelSummary["existing_channel"]>,
): string {
  const date = target.imported_at
    ? parseTimestamp(target.imported_at)?.toLocaleDateString(locale() || undefined)
    : null;
  if (target.import_kind && date) {
    return t(
      target.import_kind === "created"
        ? "admin.slackImport.importedToCreated"
        : "admin.slackImport.importedToExisting",
      { name: target.name, date },
    );
  }
  return t("admin.slackImport.importedTo", { name: target.name });
}

export function SlackFileSummary(props: {
  session: Session;
  job: () => SlackImport;
  onChange: (job: SlackImport) => void;
  onError: (result: AdminActionResult) => void;
}) {
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const fetchFiles = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await props.session.fetchSlackImportFiles(props.job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onChange(result.job);
    else props.onError(result);
  };
  return (
    <View class="w-full gap-2 text-sm">
      <If when={props.job().pending_files > 0}>
        <Text class="text-xs text-muted-foreground">
          {t("admin.slackImport.pendingFiles", {
            count: props.job().pending_files,
          })}
        </Text>
      </If>
      <If when={props.job().failed_files > 0}>
        <Text class="text-xs text-destructive">
          {t("admin.slackImport.failedFiles", {
            count: props.job().failed_files,
          })}
        </Text>
      </If>
      <UiButton
        variant="outline"
        size="sm"
        class="self-start"
        testID={`slack-fetch-files-${props.job().id}`}
        disabled={pending()}
        accessibilityLabel={t("admin.slackImport.fetchFilesFor", {
          name: props.job().file_name,
        })}
        onPress={() => void fetchFiles()}
      >
        <Text class="text-xs font-medium text-foreground">
          {t("admin.slackImport.fetchFiles")}
        </Text>
      </UiButton>
    </View>
  );
}

export function SlackMappingForm(props: {
  session: Session;
  jobId: () => string;
  channels: () => SlackChannelSummary[];
  summary: () => string;
  onStarted: (job: SlackImport) => void;
  onError: (result: AdminActionResult) => void;
}) {
  const mappings = signal<SlackChannelMapping[]>(
    defaultMappings(props.channels()),
  );
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const targets = () => {
    return props
      .session.channels()
      .filter((channel) => !channel.is_dm && channel.deleted_at === null)
      .slice()
      .sort((a, b) => a.channel_name.localeCompare(b.channel_name))
      .map((channel) => ({
        id: channel.id,
        channel_name: channel.channel_name,
        is_private: channel.is_private,
      }));
  };
  const mappingAt = (index: number): SlackChannelMapping => {
    const existing = mappings()[index];
    if (existing) return existing;
    const channel = props.channels()[index];
    return channel
      ? { slack_channel_id: channel.slack_channel_id, action: "skip" }
      : { slack_channel_id: "", action: "skip" };
  };
  const update = (index: number, mapping: SlackChannelMapping) => {
    mappings.update((list) =>
      list.map((item, i) => (i === index ? mapping : item)),
    );
  };
  const selectedCount = () =>
    mappings().filter((mapping) => mapping.action !== "skip").length;
  const creating = () =>
    mappings().filter(
      (mapping): mapping is Extract<SlackChannelMapping, { action: "create" }> =>
        mapping.action === "create",
    );
  const allArchive = () => {
    const list = creating();
    return list.length > 0 && list.every((mapping) => mapping.archive === true);
  };
  const submit = async () => {
    if (pending()) return;
    const list = mappings();
    if (list.filter((mapping) => mapping.action !== "skip").length === 0) return;
    pending.set(true);
    const result = await props.session.startSlackImport(props.jobId(), list);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) {
      mappings.set(defaultMappings(props.channels()));
      props.onStarted(result.job);
      return;
    }
    props.onError(result);
  };
  return (
    <View class="gap-2">
      <Text class="text-sm text-muted-foreground">{props.summary()}</Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <UiButton
          variant="outline"
          size="sm"
          testID="slack-bulk-create"
          disabled={pending()}
          onPress={() =>
            mappings.set(
              applyBulkAction(props.channels(), mappings(), "create"),
            )
          }
        >
          <Text class="text-xs font-medium text-foreground">
            {t("admin.slackImport.bulkCreate")}
          </Text>
        </UiButton>
        <UiButton
          variant="outline"
          size="sm"
          testID="slack-bulk-skip"
          disabled={pending()}
          onPress={() =>
            mappings.set(applyBulkAction(props.channels(), mappings(), "skip"))
          }
        >
          <Text class="text-xs font-medium text-foreground">
            {t("admin.slackImport.bulkSkip")}
          </Text>
        </UiButton>
      </View>
      <View class="flex-row items-center gap-2">
        <UiSwitch
          testID="slack-bulk-archive"
          accessibilityLabel={t("admin.slackImport.bulkArchive")}
          checked={allArchive()}
          disabled={pending() || creating().length === 0}
          onChange={(checked) =>
            mappings.set(applyBulkArchive(mappings(), checked))
          }
          class="flex-row items-center"
        />
        <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
          {t("admin.slackImport.bulkArchive")}
        </Text>
      </View>
      <Each
        of={props.channels()}
        key={(channel) => channel.slack_channel_id}
      >
        {(channel, index) => (
          <View
            testID={`slack-channel-${channel().slack_channel_id}`}
            class="gap-2 rounded-xl border border-border p-3"
          >
            <Text class="text-sm font-medium text-foreground">
              #{channel().name}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("admin.slackImport.channelStats", {
                messages: channel().message_count,
                members: channel().members,
              })}
            </Text>
            <If when={channel().is_private}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.slackImport.private")}
              </Text>
            </If>
            <If when={channel().existing_channel !== null}>
              <Text class="text-xs text-muted-foreground">
                {slackImportedToLabel(channel().existing_channel!)}
              </Text>
            </If>
            <If when={channel().existing_hidden}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.slackImport.importedToHidden")}
              </Text>
            </If>
            <If when={channel().deleted_channel !== null}>
              <Text class="text-xs text-destructive">
                {t("admin.slackImport.deletedTarget", {
                  name: channel().deleted_channel ?? "",
                })}
              </Text>
            </If>
            <View>
              <SegmentedTabs
                value={mappingAt(index()).action}
                stretch={false}
                onChange={(value) =>
                  update(
                    index(),
                    mappingFor(
                      channel(),
                      value,
                      targetChoices(channel(), targets()),
                    ),
                  )
                }
                accessibilityLabel={t("admin.slackImport.actionFor", { name: channel().name })}
                options={[
                  {
                    value: "create" as const,
                    testID: `slack-action-${channel().slack_channel_id}-create`,
                    label: t("admin.slackImport.actionCreate"),
                    disabled:
                      pending() ||
                      channel().existing_channel !== null ||
                      channel().existing_hidden ||
                      channel().deleted_channel !== null,
                  },
                  {
                    value: "existing" as const,
                    testID: `slack-action-${channel().slack_channel_id}-existing`,
                    label: t("admin.slackImport.actionExisting"),
                    disabled:
                      pending() ||
                      targetChoices(channel(), targets()).length === 0 ||
                      channel().deleted_channel !== null,
                  },
                  {
                    value: "skip" as const,
                    testID: `slack-action-${channel().slack_channel_id}-skip`,
                    label: t("admin.slackImport.actionSkip"),
                    disabled: pending(),
                  },
                ]}
              />
            </View>
            <If when={mappingAt(index()).action === "create"}>
              <TextField
                testID={`slack-channel-name-${channel().slack_channel_id}`}
                accessibilityLabel={t("admin.slackImport.channelName", {
                  name: channel().name,
                })}
                value={
                  mappingAt(index()).action === "create"
                    ? (mappingAt(index()) as Extract<
                        SlackChannelMapping,
                        { action: "create" }
                      >).name
                    : ""
                }
                disabled={pending()}
                onChange={(event) => {
                  const current = mappingAt(index());
                  if (current.action !== "create") return;
                  update(index(), { ...current, name: event.value });
                }}
              />
              <View class="flex-row items-center gap-2">
                <UiSwitch
                  testID={`slack-archive-${channel().slack_channel_id}`}
                  accessibilityLabel={t("admin.slackImport.archiveFor", {
                    name: channel().name,
                  })}
                  checked={
                    mappingAt(index()).action === "create" &&
                    (mappingAt(index()) as Extract<
                      SlackChannelMapping,
                      { action: "create" }
                    >).archive === true
                  }
                  disabled={pending()}
                  onChange={(checked) => {
                    const current = mappingAt(index());
                    if (current.action !== "create") return;
                    update(index(), { ...current, archive: checked });
                  }}
                />
                <Text class="text-xs text-muted-foreground">
                  {t("admin.slackImport.archive")}
                </Text>
              </View>
            </If>
            <If when={mappingAt(index()).action === "existing"}>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each
                  of={targetChoices(channel(), targets())}
                  key={(choice) => choice.id}
                >
                  {(choice) => (
                    <UiButton
                      variant={
                        mappingAt(index()).action === "existing" &&
                        (mappingAt(index()) as Extract<
                          SlackChannelMapping,
                          { action: "existing" }
                        >).channel_id === choice().id
                          ? "primary"
                          : "secondary"
                      }
                      size="sm"
                      testID={`slack-target-${channel().slack_channel_id}-${choice().id}`}
                      disabled={
                        pending() ||
                        channel().existing_channel !== null ||
                        channel().existing_hidden
                      }
                      onPress={() => {
                        const current = mappingAt(index());
                        if (current.action !== "existing") return;
                        update(index(), {
                          ...current,
                          channel_id: choice().id,
                        });
                      }}
                    >
                      <Text
                        class={
                          mappingAt(index()).action === "existing" &&
                          (mappingAt(index()) as Extract<
                            SlackChannelMapping,
                            { action: "existing" }
                          >).channel_id === choice().id
                            ? "text-xs font-semibold text-primary-foreground"
                            : "text-xs font-medium text-secondary-foreground"
                        }
                      >
                        #{choice().channel_name}
                      </Text>
                    </UiButton>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </Each>
      <UiButton
        variant="primary"
        size="md"
        class="self-start"
        testID="slack-start"
        disabled={pending() || selectedCount() === 0}
        onPress={() => void submit()}
      >
        <Text class="text-sm font-semibold text-primary-foreground">
          {t("admin.slackImport.start", { count: selectedCount() })}
        </Text>
      </UiButton>
    </View>
  );
}

export function SlackImportCard(props: {
  session: Session;
  job: () => SlackImport;
  onReplace: (job: SlackImport) => void;
  onReload: () => void;
  onError: (result: AdminActionResult) => void;
}) {
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const job = () => props.job();
  const cancellableExport = () =>
    isSlackExport(job()) &&
    ["uploading", "ready", "failed"].includes(job().status);
  const cancelExport = async () => {
    if (pending()) return;
    const confirmed = await showConfirm({
      title: t("admin.slackImport.cancelTitle"),
      description: t("admin.slackImport.cancelDescription"),
      actions: [
        {
          id: "cancel",
          label: t("admin.slackImport.cancel"),
          role: "destructive",
        },
        { id: "keep", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "cancel") return;
    pending.set(true);
    const result = await props.session.cancelSlackImport(job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onReplace(result.job);
    else props.onError(result);
  };
  const dismissRun = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await props.session.cancelSlackImport(job().id);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.job) props.onReplace(result.job);
    else props.onError(result);
  };
  return (
    <View
      testID={`slack-import-${job().id}`}
      class="gap-2 rounded-xl border border-border p-3"
    >
      <Text class="text-sm font-semibold text-foreground">
        {slackJobTitle(job())}
      </Text>
      <Text
        testID={`slack-import-status-${job().id}`}
        class="text-xs text-muted-foreground"
      >
        {t(`admin.slackImport.status.${job().status}`)}
      </Text>
      <If
        when={
          isSlackExport(job()) &&
          job().status === "ready" &&
          job().analysis !== null
        }
      >
        <SlackMappingForm
          session={props.session}
          jobId={() => job().id}
          channels={() => job().analysis?.channels ?? []}
          summary={() =>
            t("admin.slackImport.summary", {
              channels: job().analysis?.channels.length ?? 0,
              users: job().analysis?.user_count ?? 0,
            })
          }
          onStarted={(started) => {
            props.onReplace(started);
            props.onReload();
          }}
          onError={props.onError}
        />
      </If>
      <If when={job().status === "importing"}>
        <Text class="text-sm text-muted-foreground">
          {t("admin.slackImport.progressMessages", {
            done: job().processed_messages,
            total: job().total_messages,
          })}
        </Text>
      </If>
      <If when={job().status === "fetching_files"}>
        <Text class="text-sm text-muted-foreground">
          {t("admin.slackImport.progressFiles", {
            done: job().processed_files,
            total: job().total_files,
          })}
        </Text>
      </If>
      <If when={job().status === "completed"}>
        <Text class="text-sm text-foreground">
          {t("admin.slackImport.completed", {
            count: job().processed_messages,
          })}
        </Text>
      </If>
      <If when={job().status === "failed" && job().error !== null}>
        <View role="alert">
          <Text
            testID={`slack-import-error-${job().id}`}
            class="text-sm text-destructive"
          >
            {job().error ?? ""}
          </Text>
        </View>
      </If>
      <If when={job().status === "completed" && retryableFiles(job()) > 0}>
        <SlackFileSummary
          session={props.session}
          job={() => job()}
          onChange={props.onReplace}
          onError={props.onError}
        />
      </If>
      <If when={cancellableExport()}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID={`slack-cancel-${job().id}`}
          disabled={pending()}
          onPress={() => void cancelExport()}
        >
          <Text class="text-xs font-medium text-destructive">
            {t("admin.slackImport.cancel")}
          </Text>
        </UiButton>
      </If>
      <If when={!isSlackExport(job()) && job().status === "failed"}>
        <UiButton
          variant="ghost"
          size="sm"
          class="self-start"
          testID={`slack-dismiss-${job().id}`}
          disabled={pending()}
          onPress={() => void dismissRun()}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("admin.slackImport.dismiss")}
          </Text>
        </UiButton>
      </If>
    </View>
  );
}

export function AdminSlackImportPanel(props: { session: Session }) {
  const session = props.session;
  const imports = signal<SlackImport[] | null>(null);
  const loadError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const uploading = signal(false);
  const uploadProgress = signal<number | null>(null);
  let alive = true;
  let errorSnapshot: string | null = null;
  let uploadController: AbortController | null = null;
  let uploadJobId: string | null = null;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
    uploadController?.abort();
    uploadController = null;
  });
  const load = async () => {
    const seq = ++loadSeq;
    const result = await session.listSlackImports();
    if (!alive || seq !== loadSeq) return;
    if (!result.ok || !result.imports) {
      loadError.set(slackImportFailure(result));
      return;
    }
    loadError.set(null);
    const value = result.imports;
    imports.set(value);
    const snapshot = slackImportsSnapshot(value);
    if (errorSnapshot === "") errorSnapshot = snapshot;
    else if (errorSnapshot !== null && errorSnapshot !== snapshot) {
      errorSnapshot = null;
      actionError.set(null);
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  effect(() => {
    const list = imports();
    const running =
      list?.some((job) => SLACK_IMPORT_RUNNING.includes(job.status)) ?? false;
    if (!running) return;
    const timer = setInterval(() => {
      if (alive && lifecycle() !== "background") void load();
    }, 2000);
    return () => clearInterval(timer);
  });
  const replaceJob = (job: SlackImport) => {
    if (
      job.status === "cancelled" &&
      uploadController !== null &&
      uploadJobId === job.id
    ) {
      uploadController.abort();
      uploadController = null;
      uploadJobId = null;
      uploading.set(false);
      uploadProgress.set(null);
    }
    imports.update((list) => [
      job,
      ...(list ?? []).filter((item) => item.id !== job.id),
    ]);
  };
  const fail = (result: AdminActionResult) => {
    actionError.set(slackImportFailure(result));
    errorSnapshot = "";
    void load();
  };
  const uploadFile = async (file: File) => {
    if (uploading()) return;
    actionError.set(null);
    errorSnapshot = null;
    uploading.set(true);
    uploadProgress.set(null);
    const controller = new AbortController();
    uploadController = controller;
    uploadJobId = null;
    const result = await session.uploadSlackImport(file, {
      signal: controller.signal,
      onCreated: (job) => {
        if (!alive || uploadController !== controller) return;
        uploadJobId = job.id;
        replaceJob(job);
      },
      onProgress: (ratio) => {
        if (alive && uploadController === controller) uploadProgress.set(ratio);
      },
    });
    if (!alive) return;
    if (uploadController === controller) {
      uploadController = null;
      uploadJobId = null;
    }
    uploading.set(false);
    uploadProgress.set(null);
    if (!result.ok || !result.job) {
      if (!controller.signal.aborted) {
        actionError.set(slackImportFailure(result));
        errorSnapshot = "";
      }
      void load();
      return;
    }
    replaceJob(result.job);
  };
  const chooseFile = async () => {
    if (uploading() || busy()) return;
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        limit: 1,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
    } catch (error) {
      if (alive) {
        actionError.set(
          error instanceof Error && error.message
            ? error.message
            : t("admin.slackImport.failed"),
        );
      }
      return;
    }
    if (!alive || picked.length === 0) return;
    const entry = picked[0];
    if (entry.status !== "read" || !entry.file || entry.size <= 0) {
      actionError.set(t("admin.slackImport.invalidFile"));
      return;
    }
    await uploadFile(entry.file);
  };
  const cardList = () => splitSlackImports(imports() ?? []);
  const cards = () => cardList().cards;
  const history = () => cardList().history;
  const busy = () =>
    cards().some(
      (job) =>
        isSlackExport(job) &&
        (job.status === "uploading" || job.status === "analyzing"),
    );
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.slackImport.description")}
      </Text>
      <UiButton
        variant="secondary"
        size="md"
        class="self-start"
        testID="slack-choose-file"
        disabled={uploading() || busy()}
        onPress={() => void chooseFile()}
      >
        <Text class="text-sm font-medium text-secondary-foreground">
          {t("admin.slackImport.chooseFile")}
        </Text>
      </UiButton>
      <If when={uploading()}>
        <Text testID="slack-uploading" class="text-sm text-muted-foreground">
          {uploadProgress() === null
            ? t("admin.slackImport.uploading")
            : `${t("admin.slackImport.uploading")} ${Math.round((uploadProgress() ?? 0) * 100)}%`}
        </Text>
      </If>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="slack-action-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={loadError() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="slack-load-error" class="text-sm text-destructive">
            {loadError() ?? ""}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="slack-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={imports() === null && loadError() === null}>
        <Text testID="slack-loading" class="text-sm text-muted-foreground">
          {t("admin.slackImport.loading")}
        </Text>
      </If>
      <Each of={cards()} key={(job) => job.id}>
        {(job) => (
          <SlackImportCard
            session={props.session}
            job={() => job()}
            onReplace={replaceJob}
            onReload={() => void load()}
            onError={fail}
          />
        )}
      </Each>
      <If when={history().length > 0}>
        <View class="gap-2">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.slackImport.history")}
          </Text>
          <Each of={history()} key={(job) => job.id}>
            {(job) => (
              <View
                testID={`slack-history-${job().id}`}
                class="gap-1 rounded-xl border border-border p-3"
              >
                <Text class="text-sm text-foreground">
                  {slackJobTitle(job())}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t(`admin.slackImport.status.${job().status}`)} ·{" "}
                  {formatTimestamp(job().created_at)}
                </Text>
                <If when={retryableFiles(job()) > 0}>
                  <SlackFileSummary
                    session={props.session}
                    job={() => job()}
                    onChange={replaceJob}
                    onError={fail}
                  />
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}
