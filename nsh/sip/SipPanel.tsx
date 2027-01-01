import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  sheetScrollMaxHeight,
  TextField,
  UiButton,
  UiSwitch,
} from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import {
  emptySipLineInput,
  isValidSipDtmfTone,
  sipGatewayAccount,
  sipLineInputFromLine,
  sipPhoneAccount,
  validateSipDialTarget,
  validateSipLineInput,
  type SipDirectory,
  type SipLine,
  type SipLineInput,
  type SipPhone,
} from "../src/sip";
import type { Session } from "../src/session";
import { displayNameOf } from "../src/types";

export function SipSettingsScreen(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="sip-settings-back"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("sip.title")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="sip-settings-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <SipPanel session={props.session} />
    </View>
  );
}

export function SipPanel(props: { session: Session; sharedOnly?: boolean }) {
  const session = props.session;
  const sharedOnly = props.sharedOnly === true;
  const directory = signal<SipDirectory | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const selectedLineId = signal("");
  const editingId = signal<string | null>(null);
  const editingInput = signal<SipLineInput | null>(null);
  const pending = signal(false);
  const writeError = signal(false);
  const formError = signal<string | null>(null);
  const number = signal("");
  const dtmf = signal("");
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const visibleLines = (value: SipDirectory | null) =>
    (value?.lines ?? []).filter((line) =>
      sharedOnly ? line.shared : !line.shared || line.can_connect,
    );
  const connectableLines = () =>
    (directory()?.lines ?? []).filter((line) => line.can_connect);
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.fetchSipDirectory();
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.directory) {
      loadError.set(true);
      return;
    }
    directory.set(result.directory);
    const connectable = result.directory.lines.filter((line) => line.can_connect);
    if (!connectable.some((line) => line.id === selectedLineId())) {
      selectedLineId.set(connectable[0]?.id ?? "");
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const isAdmin = () => session.me()?.is_admin === true;
  const canManage = (line: SipLine) =>
    line.can_manage && line.shared === sharedOnly && (!sharedOnly || isAdmin());
  const openCreate = () => {
    editingId.set(null);
    editingInput.set(emptySipLineInput(sharedOnly));
    formError.set(null);
    writeError.set(false);
  };
  const openEdit = (line: SipLine) => {
    editingId.set(line.id);
    editingInput.set(sipLineInputFromLine(line));
    formError.set(null);
    writeError.set(false);
  };
  const closeForm = () => {
    editingId.set(null);
    editingInput.set(null);
    formError.set(null);
  };
  const updateInput = (update: (current: SipLineInput) => SipLineInput) => {
    const current = editingInput();
    if (!current) return;
    editingInput.set(update(current));
    formError.set(null);
  };
  const patchInput = (patch: Partial<SipLineInput>) => {
    updateInput((current) => ({ ...current, ...patch }));
  };
  const updatePhone = (index: number, patch: Partial<SipPhone>) => {
    updateInput((current) => ({
      ...current,
      phones: current.phones.map((phone, i) =>
        i === index ? { ...phone, ...patch } : phone,
      ),
    }));
  };
  const addPhone = () => {
    updateInput((current) =>
      current.phones.length >= 100
        ? current
        : { ...current, phones: [...current.phones, { name: "", extension: "" }] },
    );
  };
  const removePhone = (index: number) => {
    updateInput((current) => ({
      ...current,
      phones: current.phones.filter((_, i) => i !== index),
    }));
  };
  const toggleMember = (userId: string, checked: boolean) => {
    updateInput((current) => ({
      ...current,
      member_ids: checked
        ? current.member_ids.includes(userId)
          ? current.member_ids
          : [...current.member_ids, userId]
        : current.member_ids.filter((id) => id !== userId),
    }));
  };
  const saveForm = async () => {
    const input = editingInput();
    if (!input || pending()) return;
    const isNew = editingId() === null;
    const validationError = validateSipLineInput(input, isNew);
    if (validationError !== null) {
      formError.set(t(`sip.validation.${validationError}`));
      return;
    }
    pending.set(true);
    formError.set(null);
    writeError.set(false);
    const payload: SipLineInput = {
      ...input,
      name: input.name.trim(),
      phones: input.phones.map((phone) => ({
        ...phone,
        name: phone.name.trim(),
      })),
      member_ids: input.shared ? [...new Set(input.member_ids)] : [],
    };
    const result = await session.saveSipLine(editingId(), payload);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      writeError.set(true);
      return;
    }
    closeForm();
    await load();
  };
  const removeLine = async (line: SipLine) => {
    if (pending()) return;
    const confirmed = await showConfirm({
      title: t("sip.deleteTitle"),
      description: t("sip.deleteHelp"),
      actions: [
        { id: "delete", label: t("sip.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "delete") return;
    pending.set(true);
    writeError.set(false);
    const result = await session.deleteSipLine(line.id);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      writeError.set(true);
      return;
    }
    if (editingId() === line.id) closeForm();
    await load();
  };
  const memberCandidates = () => {
    const map: Record<string, { id: string; name: string }> = {};
    for (const user of Object.values(session.users())) {
      if (user.is_bot) continue;
      map[user.id] = { id: user.id, name: displayNameOf(user) };
    }
    return Object.values(map).sort((a, b) => a.name.localeCompare(b.name));
  };
  const missingMembers = () => {
    const candidates = memberCandidates();
    return (editingInput()?.member_ids ?? []).filter(
      (id) => !candidates.some((user) => user.id === id),
    );
  };
  const selectedLine = () =>
    (directory()?.lines ?? []).find((line) => line.id === selectedLineId()) ??
    null;
  const dialNumber = (value: string) => {
    const target = validateSipDialTarget(value);
    if (target) void session.sipDial(target);
  };
  if (sharedOnly && !isAdmin()) return <View />;
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t(sharedOnly ? "sip.sharedShort" : "sip.description")}
      </Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <UiButton
          variant="secondary"
          size="md"
          testID="sip-refresh"
          disabled={loading()}
          onPress={() => void load()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("sip.refresh")}
          </Text>
        </UiButton>
        <If when={directory()?.enabled === true}>
          <UiButton
            variant="primary"
            size="md"
            testID="sip-add-line"
            disabled={pending()}
            onPress={openCreate}
          >
            <Text class="text-xs font-semibold text-primary-foreground">
              {t("sip.addLine")}
            </Text>
          </UiButton>
        </If>
      </View>
      <If when={loading() && directory() === null}>
        <Text testID="sip-loading" class="text-sm text-muted-foreground">
          {t("sip.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="sip-load-error" class="text-sm text-destructive">
            {t("sip.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="sip-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={directory() !== null && !directory()!.enabled}>
        <Text testID="sip-disabled" class="text-sm text-muted-foreground">
          {t("sip.disabled")}
        </Text>
      </If>
      <If when={writeError()}>
        <View role="alert">
          <Text testID="sip-write-error" class="text-sm text-destructive">
            {t("sip.writeError")}
          </Text>
        </View>
      </If>
      <If when={directory()?.enabled === true && editingInput() !== null}>
        <View testID="sip-form" class="gap-3 rounded-xl border border-border p-3">
          <Text class="text-sm font-semibold text-foreground">
            {t(editingId() !== null ? "sip.edit" : "sip.addLine")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t(sharedOnly ? "sip.shared" : "sip.personal")} ·{" "}
            {t(sharedOnly ? "sip.scopeWorkspace" : "sip.scopeAccount")}
          </Text>
          <Text class="text-xs font-medium text-foreground">
            {t("sip.name")}
          </Text>
          <TextField
            testID="sip-form-name"
            accessibilityLabel={t("sip.name")}
            value={editingInput()?.name ?? ""}
            maxLength={100}
            disabled={pending()}
            onChange={(event) => patchInput({ name: event.value })}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("sip.phone_number")}
          </Text>
          <TextField
            testID="sip-form-phone-number"
            accessibilityLabel={t("sip.phone_number")}
            value={editingInput()?.phone_number ?? ""}
            maxLength={33}
            keyboardType="phone-pad"
            disabled={pending()}
            onChange={(event) => patchInput({ phone_number: event.value })}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("sip.sip_domain")}
          </Text>
          <TextField
            testID="sip-form-sip-domain"
            accessibilityLabel={t("sip.sip_domain")}
            value={editingInput()?.sip_domain ?? ""}
            maxLength={128}
            autoCapitalize="none"
            autoCorrect={false}
            disabled={pending()}
            onChange={(event) => patchInput({ sip_domain: event.value })}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("sip.username")}
          </Text>
          <TextField
            testID="sip-form-username"
            accessibilityLabel={t("sip.username")}
            value={editingInput()?.username ?? ""}
            maxLength={128}
            autoCapitalize="none"
            autoCorrect={false}
            disabled={pending()}
            onChange={(event) => patchInput({ username: event.value })}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("sip.password")}
          </Text>
          <TextField
            testID="sip-form-password"
            accessibilityLabel={t("sip.password")}
            value={editingInput()?.password ?? ""}
            masked
            maxLength={1024}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={editingId() !== null ? t("sip.keepPassword") : ""}
            disabled={pending()}
            onChange={(event) => patchInput({ password: event.value })}
          />
          <If when={editingInput()?.shared === true}>
            <View testID="sip-members" class="gap-2">
              <Text class="text-xs font-medium text-foreground">
                {t("sip.members")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("sip.membersHelp")}
              </Text>
              <Each of={memberCandidates()} key={(user) => user.id}>
                {(user) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 text-xs text-foreground">
                      {user().name}
                    </Text>
                    <UiSwitch
                      testID={`sip-member-${user().id}`}
                      accessibilityLabel={user().name}
                      checked={
                        editingInput()?.member_ids.includes(user().id) ?? false
                      }
                      disabled={pending()}
                      onChange={(checked) =>
                        toggleMember(user().id, checked)
                      }
                      class="flex-row items-center"
                    />
                  </View>
                )}
              </Each>
              <Each of={missingMembers()} key={(id) => id}>
                {(id) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                      {t("sip.unavailableMember")} · {id()}
                    </Text>
                    <UiSwitch
                      testID={`sip-member-${id()}`}
                      checked={true}
                      disabled={pending()}
                      onChange={() => toggleMember(id(), false)}
                      class="flex-row items-center"
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
          <View testID="sip-phones" class="gap-2">
            <Text class="text-xs font-medium text-foreground">
              {t("sip.phones")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("sip.phonesHelp")}
            </Text>
            <Each of={editingInput()?.phones ?? []} key="index">
              {(phone, index) => (
                <View
                  testID={`sip-phone-row-${index()}`}
                  class="gap-2 rounded-xl border border-border p-2"
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("sip.phoneName")}
                  </Text>
                  <TextField
                    testID={`sip-phone-name-${index()}`}
                    accessibilityLabel={t("sip.phoneName")}
                    value={phone().name}
                    maxLength={100}
                    disabled={pending()}
                    onChange={(event) =>
                      updatePhone(index(), { name: event.value })
                    }
                  />
                  <Text class="text-xs font-medium text-foreground">
                    {t("sip.extension")}
                  </Text>
                  <TextField
                    testID={`sip-phone-extension-${index()}`}
                    accessibilityLabel={t("sip.extension")}
                    value={phone().extension}
                    maxLength={33}
                    keyboardType="phone-pad"
                    disabled={pending()}
                    onChange={(event) =>
                      updatePhone(index(), { extension: event.value })
                    }
                  />
                  <UiButton
                    variant="outline"
                    size="sm"
                    class="self-start"
                    testID={`sip-phone-remove-${index()}`}
                    disabled={pending()}
                    onPress={() => removePhone(index())}
                  >
                    <Text class="text-xs font-medium text-foreground">
                      {t("sip.removePhone")}
                    </Text>
                  </UiButton>
                </View>
              )}
            </Each>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="sip-phone-add"
              disabled={pending() || (editingInput()?.phones.length ?? 0) >= 100}
              onPress={addPhone}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("sip.addPhone")}
              </Text>
            </UiButton>
          </View>
          <Text class="text-xs text-muted-foreground">{t("sip.pbxHelp")}</Text>
          <If when={formError() !== null}>
            <View role="alert">
              <Text testID="sip-form-error" class="text-sm text-destructive">
                {formError() ?? ""}
              </Text>
            </View>
          </If>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="primary"
              size="md"
              testID="sip-form-save"
              disabled={pending()}
              onPress={() => void saveForm()}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {pending() ? t("sip.saving") : t("sip.save")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="md"
              testID="sip-form-cancel"
              disabled={pending()}
              onPress={closeForm}
            >
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("sip.cancel")}
              </Text>
            </UiButton>
          </View>
        </View>
      </If>
      <If when={directory()?.enabled === true}>
        <If when={!sharedOnly}>
          <View testID="sip-call-panel" class="gap-3 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("sip.line")}
            </Text>
            <View class="gap-1.5">
              <Each of={connectableLines()} key={(line) => line.id}>
                {(line) => (
                  <UiButton
                    variant={
                      selectedLineId() === line().id ? "primary" : "secondary"
                    }
                    size="sm"
                    testID={`sip-line-select-${line().id}`}
                    disabled={session.sipState().status !== "offline"}
                    onPress={() => selectedLineId.set(line().id)}
                  >
                    <Text
                      class={
                        selectedLineId() === line().id
                          ? "text-xs font-semibold text-primary-foreground"
                          : "text-xs font-medium text-secondary-foreground"
                      }
                    >
                      {line().name} ·{" "}
                      {t(line().shared ? "sip.shared" : "sip.personal")}
                      {line().phone_number ? ` · ${line().phone_number}` : ""}
                    </Text>
                  </UiButton>
                )}
              </Each>
              <If when={connectableLines().length === 0}>
                <Text class="text-sm text-muted-foreground">
                  {t("sip.selectLine")}
                </Text>
              </If>
            </View>
            <View class="flex-row flex-wrap gap-2">
              <If when={session.sipState().status === "offline"}>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="sip-connect"
                  disabled={
                    !selectedLine()?.can_connect || loading() || loadError()
                  }
                  onPress={() => {
                    const line = selectedLine();
                    if (line?.can_connect) void session.sipConnect(line.id);
                  }}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {t("sip.connect")}
                  </Text>
                </UiButton>
              </If>
              <If when={session.sipState().status !== "offline"}>
                <UiButton
                  variant="secondary"
                  size="md"
                  testID="sip-disconnect"
                  onPress={() => session.sipDisconnect()}
                >
                  <Text class="text-sm font-medium text-secondary-foreground">
                    {t("sip.disconnect")}
                  </Text>
                </UiButton>
              </If>
            </View>
            <Text testID="sip-status" class="text-sm font-medium text-foreground">
              {t(`sip.status.${session.sipState().status}`)}
              {session.sipState().peer ? ` · ${session.sipState().peer}` : ""}
            </Text>
            <If when={session.sipState().error !== null}>
              <View role="alert">
                <Text testID="sip-call-error" class="text-sm text-destructive">
                  {t(
                    session.sipState().error === "mediaUnavailable"
                      ? "sip.mediaUnavailable"
                      : "sip.callError",
                  )}
                </Text>
              </View>
            </If>
            <If when={!session.rtcMediaAvailable()}>
              <Text testID="sip-media-notice" class="text-xs text-muted-foreground">
                {t("sip.mediaUnavailable")}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-2">
              <If when={session.sipState().status === "incoming"}>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="sip-answer"
                  disabled={session.sipState().busy || !session.rtcMediaAvailable()}
                  onPress={() => void session.sipAnswer()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {t("sip.answer")}
                  </Text>
                </UiButton>
              </If>
              <If
                when={["dialing", "incoming", "active"].includes(
                  session.sipState().status,
                )}
              >
                <UiButton
                  variant="secondary"
                  size="md"
                  testID="sip-hangup"
                  disabled={session.sipState().busy}
                  onPress={() => void session.sipHangup()}
                >
                  <Text class="text-xs font-medium text-destructive">
                    {t("sip.hangup")}
                  </Text>
                </UiButton>
              </If>
              <If when={session.sipState().status === "active"}>
                <UiButton
                  variant="secondary"
                  size="md"
                  testID="sip-mute"
                  disabled={session.sipState().busy}
                  onPress={() => session.sipToggleMute()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t(
                      session.sipState().muted ? "sip.unmute" : "sip.mute",
                    )}
                  </Text>
                </UiButton>
              </If>
            </View>
            <View class="gap-2">
              <Text class="text-xs font-medium text-foreground">
                {t("sip.number")}
              </Text>
              <View class="flex-row items-end gap-2">
                <TextField
                  testID="sip-number"
                  accessibilityLabel={t("sip.number")}
                  value={number()}
                  maxLength={33}
                  keyboardType="phone-pad"
                  class="min-w-0 flex-1"
                  onChange={(event) => number.set(event.value)}
                />
                <UiButton
                  variant="primary"
                  size="md"
                  testID="sip-dial"
                  disabled={
                    !session.rtcMediaAvailable() ||
                    session.sipState().status !== "ready" ||
                    session.sipState().busy ||
                    validateSipDialTarget(number()) === null
                  }
                  onPress={() => dialNumber(number())}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {t("sip.dial")}
                  </Text>
                </UiButton>
              </View>
            </View>
            <If when={session.sipState().status === "active"}>
              <View class="gap-2">
                <Text class="text-xs font-medium text-foreground">
                  {t("sip.dtmf")}
                </Text>
                <View class="flex-row items-end gap-2">
                  <TextField
                    testID="sip-dtmf"
                    accessibilityLabel={t("sip.dtmf")}
                    value={dtmf()}
                    maxLength={1}
                    class="w-20"
                    onChange={(event) => dtmf.set(event.value)}
                  />
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="sip-send-tone"
                    disabled={
                      session.sipState().busy ||
                      !isValidSipDtmfTone(dtmf())
                    }
                    onPress={() => void session.sipDtmf(dtmf())}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("sip.sendTone")}
                    </Text>
                  </UiButton>
                </View>
              </View>
            </If>
          </View>
        </If>
        <If when={visibleLines(directory()).length === 0}>
          <Text testID="sip-empty" class="text-sm text-muted-foreground">
            {t("sip.empty")}
          </Text>
        </If>
        <Each of={visibleLines(directory())} key={(line) => line.id}>
          {(line) => (
            <View
              testID={`sip-line-${line().id}`}
              class="gap-2 rounded-xl border border-border p-3"
            >
              <View class="flex-row flex-wrap items-start justify-between gap-2">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">
                    {line().name}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t(line().shared ? "sip.shared" : "sip.personal")} ·{" "}
                    {t(
                      line().shared ? "sip.scopeWorkspace" : "sip.scopeAccount",
                    )}
                    {line().phone_number ? ` · ${line().phone_number}` : ""}
                  </Text>
                </View>
                <If when={canManage(line())}>
                  <View class="flex-row flex-wrap gap-2">
                    <UiButton
                      variant="outline"
                      size="sm"
                      testID={`sip-edit-${line().id}`}
                      disabled={pending()}
                      onPress={() => openEdit(line())}
                    >
                      <Text class="text-xs font-medium text-foreground">
                        {t("sip.edit")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="outline"
                      size="sm"
                      testID={`sip-delete-${line().id}`}
                      disabled={pending()}
                      onPress={() => void removeLine(line())}
                    >
                      <Text class="text-xs font-medium text-destructive">
                        {t("sip.delete")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
              </View>
              <If when={canManage(line())}>
                <Text class="text-xs text-muted-foreground">
                  {t("sip.gatewayAccount")}: {sipGatewayAccount(line().id)}
                </Text>
              </If>
              <Each
                of={line().phones}
                key={(phone, index) => phone.id ?? `phone-${index}`}
              >
                {(phone, index) => (
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-xs text-foreground">
                        {phone().name} · {phone().extension}
                      </Text>
                      <If
                        when={
                          canManage(line()) &&
                          sipPhoneAccount(phone()) !== null
                        }
                      >
                        <Text class="text-xs text-muted-foreground">
                          {t("sip.phoneAccount")}:{" "}
                          {sipPhoneAccount(phone()) ?? ""}
                        </Text>
                      </If>
                    </View>
                    <If when={!sharedOnly}>
                      <UiButton
                        variant="secondary"
                        size="sm"
                        testID={`sip-phone-dial-${phone().id ?? index()}`}
                        disabled={
                          !session.rtcMediaAvailable() ||
                          session.sipState().status !== "ready" ||
                          session.sipState().busy ||
                          session.sipState().lineId !== line().id
                        }
                        onPress={() => dialNumber(phone().extension)}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {t("sip.dial")}
                        </Text>
                      </UiButton>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          )}
        </Each>
      </If>
    </Scroll>
  );
}

