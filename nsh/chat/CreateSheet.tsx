import { signal, Scroll, Text, View, type Signal } from "nsh";
import { Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import type { Session } from "../src/session";
import { displayNameOf } from "../src/types";
import {
  CheckboxField,
  SegmentedTabs,
  SheetHeader,
  sheetPopupClass,
  sheetScrollMaxHeight,
  TextField,
  UiButton,
} from "../ui/controls";
import { showConfirm } from "../ui/confirm";

export function CreateSheet(props: { session: Session; open: Signal<boolean> }) {
  const session = props.session;
  const mode = signal<"channel" | "dm">("channel");
  const name = signal("");
  const description = signal("");
  const isPrivate = signal(false);
  const encrypted = signal(false);
  const dmQuery = signal("");
  const selectedUsers = signal<string[]>([]);
  const busy = signal(false);
  const close = () => props.open.set(false);
  const reset = () => {
    name.set("");
    description.set("");
    isPrivate.set(false);
    encrypted.set(false);
    dmQuery.set("");
    selectedUsers.set([]);
  };
  const people = () => {
    const query = dmQuery().trim().toLowerCase();
    const currentMe = session.me();
    return Object.values(session.users())
      .filter((user) => user.id !== currentMe?.id)
      .filter((user) => {
        if (!query) return true;
        return (
          displayNameOf(user).toLowerCase().includes(query) ||
          user.user_name.toLowerCase().includes(query)
        );
      })
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const toggleUser = (id: string) => {
    selectedUsers.update((list) =>
      list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id],
    );
  };
  const submitChannel = async () => {
    const channelName = name().trim();
    if (!channelName || busy()) return;
    busy.set(true);
    const result = await session.createChannel(
      channelName,
      description(),
      isPrivate(),
      encrypted(),
    );
    busy.set(false);
    if (result.ok) {
      reset();
      close();
    }
  };
  const hasEncryptedDmWith = (userId: string): boolean => {
    const meId = session.me()?.id;
    if (!meId) return false;
    return session.channels().some(
      (channel) =>
        channel.is_dm &&
        channel.channel_name.startsWith("edm:") &&
        channel.channel_name.includes(meId) &&
        channel.channel_name.includes(userId),
    );
  };
  const submitDm = async () => {
    if (selectedUsers().length === 0 || busy()) return;
    const targets = selectedUsers();
    if (encrypted() && targets.length === 1 && !hasEncryptedDmWith(targets[0])) {
      const confirmed = await showConfirm({
        title: t("e2ee.convert.titleDm"),
        description: `${t("e2ee.convert.description")}\n\n• ${t("e2ee.convert.points.future")}\n• ${t("e2ee.convert.points.earlier")}\n• ${t("e2ee.convert.points.irreversible")}`,
        actions: [
          { id: "encrypt", label: t("e2ee.convert.confirm"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
      });
      if (confirmed.action !== "encrypt") return;
    }
    busy.set(true);
    const result = await session.createDm(targets, encrypted());
    busy.set(false);
    if (result.ok) {
      reset();
      close();
    }
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("create.title")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <SheetHeader title={t("create.title")} onClose={close} />
      <SegmentedTabs
        value={mode()}
        onChange={(value) => mode.set(value)}
        accessibilityLabel={t("create.title")}
        options={[
          { value: "channel", label: t("create.channel"), testID: "create-tab-channel" },
          { value: "dm", label: t("create.dm"), testID: "create-tab-dm" },
        ]}
      />

      <If when={mode() === "channel"}>
        <View class="gap-4">
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {t("create.channelName")}
            </Text>
            <TextField
              testID="create-channel-name"
              value={name()}
              placeholder={t("create.channelName")}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={(event) => name.set(event.value)}
            />
          </View>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {t("create.channelDescription")}
            </Text>
            <TextField
              testID="create-channel-description"
              value={description()}
              placeholder={t("create.channelDescription")}
              onChange={(event) => description.set(event.value)}
            />
          </View>
          <CheckboxField
            inline
            testID="create-channel-private"
            label={t("create.privateChannel")}
            checked={isPrivate()}
            onChange={(checked) => {
              isPrivate.set(checked);
              if (!checked) encrypted.set(false);
            }}
          />
          <If when={isPrivate()}>
            <CheckboxField
              testID="create-channel-encrypted"
              label={t("create.encryptedChannel")}
              description={t("create.encryptedChannelHelp")}
              checked={encrypted()}
              onChange={(checked) => encrypted.set(checked)}
            />
          </If>
          <UiButton
            testID="create-channel-submit"
            variant="primary"
            size="lg"
            class="w-full"
            onPress={() => void submitChannel()}
            disabled={name().trim() === "" || busy()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {busy() ? t("create.creating") : t("create.createChannel")}
            </Text>
          </UiButton>
        </View>
      </If>

      <If when={mode() === "dm"}>
        <View class="gap-4">
          <TextField
            testID="dm-search"
            value={dmQuery()}
            placeholder={t("create.dmSearch")}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={(event) => dmQuery.set(event.value)}
          />
          <Scroll style={{ maxHeight: sheetScrollMaxHeight(260) }} contentClass="gap-1">
            <If when={people().length === 0}>
              <View class="items-center justify-center py-6">
                <Text class="text-sm text-muted-foreground">{t("create.dmEmpty")}</Text>
              </View>
            </If>
            <Each of={people()} key={(user) => user.id}>
              {(user) => {
                const checked = () => selectedUsers().includes(user().id);
                return (
                  <View
                    testID={`dm-user-${user().id}`}
                    onPress={() => toggleUser(user().id)}
                    role="checkbox"
                    accessibilityState={{ checked: checked() }}
                    class={
                      checked()
                        ? "flex-row items-center gap-3 rounded-lg border border-primary/40 bg-primary/10 px-2 py-2 active:opacity-80"
                        : "flex-row items-center gap-3 rounded-lg px-2 py-2 active:bg-accent"
                    }
                  >
                    <View
                      class={
                        checked()
                          ? "group size-5 shrink-0 items-center justify-center rounded border border-primary bg-primary"
                          : "group size-5 shrink-0 items-center justify-center rounded border border-border bg-card"
                      }
                    >
                      <If when={checked()}>
                        <Text class="text-xs font-semibold text-primary-foreground">✓</Text>
                      </If>
                    </View>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground line-clamp-1">
                        {displayNameOf(user())}
                      </Text>
                      <Text class="text-xs text-muted-foreground">@{user().user_name}</Text>
                    </View>
                  </View>
                );
              }}
            </Each>
          </Scroll>
          <CheckboxField
            testID="create-dm-encrypted"
            label={t("create.encryptDm")}
            description={t("create.encryptDmHelp")}
            checked={encrypted()}
            onChange={(checked) => encrypted.set(checked)}
          />
          <UiButton
            testID="create-dm-submit"
            variant="primary"
            size="lg"
            class="w-full"
            onPress={() => void submitDm()}
            disabled={selectedUsers().length === 0 || busy()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {busy() ? t("create.creating") : t("create.createDm")}
            </Text>
          </UiButton>
        </View>
      </If>
    </Sheet>
  );
}
