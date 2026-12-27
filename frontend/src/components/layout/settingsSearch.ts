export const SETTINGS_GROUPS = [
  { id: "personal", tabs: ["account", "display", "notifications", "call", "encryption"] },
  { id: "services", tabs: ["workspace", "device", "labs"] },
  { id: "admin", tabs: ["admin"] },
] as const;
export type SettingsTab = (typeof SETTINGS_GROUPS)[number]["tabs"][number];
export const SETTINGS_TABS = SETTINGS_GROUPS.flatMap<SettingsTab>((group) => group.tabs);

export const SETTINGS_SECTIONS = {
  account: ["activitypub"],
  display: [],
  notifications: [],
  call: ["audio", "sip"],
  encryption: ["devices"],
  workspace: ["members", "emojis", "apps", "slack"],
  device: [],
  labs: [],
  admin: [
    "roles",
    "defaults",
    "topics",
    "timeline",
    "posting",
    "shared-sip",
    "slack-import",
    "integrations",
  ],
} as const satisfies Record<SettingsTab, readonly string[]>;
export type SettingsAnchor = (typeof SETTINGS_SECTIONS)[SettingsTab][number];

export interface SettingsSearch {
  tab?: SettingsTab;
  section?: SettingsAnchor;
  channel?: string;
  slack?: string;
  reason?: string;
  code?: string;
  state?: string;
}

/**
 * 設定画面の検索パラメーターを整える。ルートの `validateSearch` と、画面（`ZooSettings`）の両方で
 * 使う（Storybook のルーターは `validateSearch` を通さないため）。
 */
export function normalizeSettingsSearch(search: Record<string, unknown>): SettingsSearch {
  // 管理と利用が混在していた旧タブは、必ず利用者側の詳細へ移す。
  let tab = SETTINGS_TABS.find((id) => id === search.tab) ?? "display";
  let section = (SETTINGS_SECTIONS[tab] as readonly SettingsAnchor[]).find(
    (id) => id === search.section,
  );
  switch (search.tab) {
    case "devices":
      tab = "encryption";
      section = "devices";
      break;
    case "activitypub":
      tab = "account";
      section = "activitypub";
      break;
    case "sip":
      tab = "call";
      section = "sip";
      break;
    case "members":
    case "emojis":
    case "apps":
    case "slack":
      tab = "workspace";
      section = search.tab;
      break;
    case "slack-import":
    case "integrations":
      tab = "admin";
      section = search.tab;
      break;
  }
  return {
    tab,
    section,
    channel: typeof search.channel === "string" ? search.channel : undefined,
    // Slack の OAuth から戻ったときの結果 (SlackLinkPanel が読んで連携を完了し、消す)
    slack: typeof search.slack === "string" ? search.slack : undefined,
    reason: typeof search.reason === "string" ? search.reason : undefined,
    code: typeof search.code === "string" ? search.code : undefined,
    state: typeof search.state === "string" ? search.state : undefined,
  };
}
