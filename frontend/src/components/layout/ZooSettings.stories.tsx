import {
  customEmojiFixture,
  customEmojiImageBase64,
  channelRuleInitialPattern,
  activityPubProfileInitial,
  activityPubProfileSaved,
  activityPubProfileRejectedName,
  channelRuleSavedPattern,
} from "../../../.storybook/preference-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { http, HttpResponse } from "msw";
import { appHandlers } from "../../../.storybook/app-fixtures";
import { translationLabStorageKey } from "../../../.storybook/translation-fixtures";
import { AppShell } from "./AppShell";
import { ZooSettings } from "./ZooSettings";

const readOnlyChannelSettings = http.get("*/api/home/settings", () =>
  HttpResponse.json({ can_manage: false, ltl_channel_pattern: "" }),
);

const meta = {
  title: "Pages/ZooSettings",
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
  },
  component: ZooSettings,
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/settings?channel=00000000-0000-4000-8000-000000000001"] },
    msw: {
      handlers: appHandlers,
    },
  },
  decorators: [
    (Story) => (
      <AppShell>
        <Story />
      </AppShell>
    ),
  ],
} satisfies Meta<typeof ZooSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const General: Story = {
  play: playForImplementation(async () => {
    await waitFor(() => expect(screen.getByRole("heading", { name: "Zoo設定" })).toBeVisible());
    const bounds = screen.getByRole("region", { name: "Zoo設定" }).getBoundingClientRect();
    await expect(bounds.x).toBe(0);
    await expect(bounds.y).toBe(0);
    await expect(bounds.width).toBe(document.documentElement.clientWidth);
    await expect(bounds.height).toBe(window.innerHeight);
    await expect(screen.getByRole("group", { name: "テーマ" })).toBeVisible();
    await expect(screen.getByRole("combobox", { name: "言語" })).toBeVisible();
    await expect(screen.getByRole("combobox", { name: "プッシュ通知" })).toBeDisabled();
  }),
};
/** 通知の既定と、チャンネルごとの設定への導線を一般タブで確認する。 */
export const NotificationSettingsGuide: Story = {
  play: playForImplementation(async () => {
    await waitFor(() => expect(screen.getByRole("heading", { name: "Zoo設定" })).toBeVisible());
    await expect(await screen.findByText("既定はメンションと返信などです。")).toBeVisible();
    await expect(
      await screen.findByRole("heading", { level: 3, name: "チャンネルの通知設定" }),
    ).toBeVisible();
    await expect(await screen.findByRole("button", { name: "チャンネルを開く" })).toBeVisible();
  }),
};

/** OIDC ログイン中は、一般タブにログアウトが出る（左レールにはない）。 */
export const GeneralWithLogout: Story = {
  parameters: {
    collections: {
      config: {
        devUserId: null,
        oidc: {
          issuer: "https://id.example",
          clientId: "zoo",
          redirectUri: null,
          scope: "openid profile",
          resource: null,
          postLogoutRedirectUri: null,
        },
      },
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("button", { name: "ログアウト" })).toBeVisible();
  }),
};
export const Apps: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "App・連携" }));
    await userEvent.click(await screen.findByRole("button", { name: /Echo Bot/ }));
    await expect(screen.getByRole("button", { name: "メッセージ" })).toBeVisible();
  }),
};
/**
 * 暗号化タブ。暗号ストアを開いていない（Worker がない）ときは、その理由を出す。ここでは E2EE の
 * Provider がないので、既定の「準備をしています」になる。
 */
export const Encryption: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "暗号化" }));
    await expect(await screen.findByText("エンドツーエンド暗号化")).toBeVisible();
    // 端末は暗号化タブのセクション。理由は 2 つのセクションで重ねず、1 回だけ出す。
    await expect(screen.queryByRole("tab", { name: "端末" })).not.toBeInTheDocument();
    await expect(screen.getAllByText(/暗号化の準備をしています/)).toHaveLength(1);
  }),
};
/** 通話タブ。効果音、既定のマイク/スピーカー、音声処理（AI ノイズ除去と標準の 3 つ）を並べる。 */
export const Call: Story = {
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    localStorage.removeItem("zoo-call-audio-processing");
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "通話" }));
    await expect(await screen.findByRole("heading", { name: "音声処理" })).toBeVisible();
    await expect(screen.getByLabelText("AI ノイズ除去")).toHaveValue("rnnoise");
    await expect(screen.getByRole("switch", { name: "ノイズ抑制（標準）" })).not.toBeChecked();
    await expect(screen.getByRole("switch", { name: "エコー除去" })).toBeChecked();
    await expect(screen.getByRole("switch", { name: "自動音量調整" })).toBeChecked();
  }),
};
export const EncryptionMobile: Story = {
  ...Encryption,
  globals: { viewport: { value: "mobile" } },
};
/** 「端末」タブだったころのリンク（`?tab=devices`）は、暗号化タブを開く。 */
export const LegacyDevicesLink: Story = {
  parameters: { router: { initialEntries: ["/settings?tab=devices"] } },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("tab", { name: "暗号化" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(await screen.findByText("エンドツーエンド暗号化")).toBeVisible();
  }),
};
export const AppsMobile: Story = { ...Apps, globals: { viewport: { value: "mobile" } } };
export const Management: Story = {
  play: playForImplementation(async (context) => {
    await Apps.play?.(context);
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    await expect(screen.getByRole("button", { name: "App 管理画面を開く" })).toBeVisible();
  }),
};

export const Members: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/users/me", () =>
          HttpResponse.json({
            id: "user-alice",
            user_name: "alice",
            display_name: "Alice",
            is_admin: true,
          }),
        ),
        http.get("*/api/users/admins", () =>
          HttpResponse.json({ user_ids: ["user-alice", "user-admin"], protected_user_ids: [] }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "メンバー" }));
    await expect(screen.getByRole("heading", { level: 2, name: "メンバー" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "管理者にする" }).length).toBeGreaterThan(0),
    );
  }),
};

export const GeneralMobile: Story = { ...General, globals: { viewport: { value: "mobile" } } };

let savedPattern = channelRuleInitialPattern;
export const ChannelRule: Story = {
  beforeEach: () => {
    savedPattern = channelRuleInitialPattern;
  },
  parameters: {
    msw: {
      handlers: [
        ...appHandlers,
        http.get("*/api/activitypub/profile", () =>
          HttpResponse.json({
            display_name: activityPubProfileInitial.display_name,
            default_display_name: "Alice",
            summary: activityPubProfileInitial.summary,
          }),
        ),
        http.get("*/api/home/settings", () =>
          HttpResponse.json({ can_manage: true, ltl_channel_pattern: savedPattern }),
        ),
        http.put("*/api/home/settings", async ({ request }) => {
          const body = (await request.json()) as { ltl_channel_pattern: string };
          savedPattern = body.ltl_channel_pattern;
          return HttpResponse.json({ ltl_channel_pattern: savedPattern });
        }),
      ],
    },
  },
  play: playForImplementation(
    async () => {
      await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
      const field = await screen.findByRole("textbox", { name: "LTLに流すチャンネル名のルール" });
      await userEvent.clear(field);
      await userEvent.type(field, channelRuleSavedPattern);
      await userEvent.click(
        within(
          screen.getByRole("textbox", { name: "LTLに流すチャンネル名のルール" }).closest("form")!,
        ).getByRole("button", { name: "保存" }),
      );
      await waitFor(() => expect(savedPattern).toBe(channelRuleSavedPattern));
      await expect(field).toHaveValue(channelRuleSavedPattern);
    },
    async () => {
      await waitFor(() => expect(savedPattern).toBe(channelRuleSavedPattern));
    },
  ),
};

let ruleLoads = 0;
export const ChannelRuleError: Story = {
  beforeEach: () => {
    ruleLoads = 0;
  },
  parameters: {
    msw: {
      handlers: [
        ...appHandlers,
        http.get("*/api/activitypub/profile", () =>
          HttpResponse.json({
            display_name: activityPubProfileInitial.display_name,
            default_display_name: "Alice",
            summary: activityPubProfileInitial.summary,
          }),
        ),
        http.get("*/api/home/settings", () =>
          ++ruleLoads === 1
            ? new HttpResponse(null, { status: 500 })
            : HttpResponse.json({
                can_manage: true,
                ltl_channel_pattern: channelRuleInitialPattern,
              }),
        ),
        http.put("*/api/home/settings", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(
    async () => {
      await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
      await expect(await screen.findByRole("alert")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "更新" }));
      await expect(
        await screen.findByRole("textbox", { name: "LTLに流すチャンネル名のルール" }),
      ).toBeVisible();
      await userEvent.click(
        within(
          screen.getByRole("textbox", { name: "LTLに流すチャンネル名のルール" }).closest("form")!,
        ).getByRole("button", { name: "保存" }),
      );
      await expect(await screen.findByRole("alert")).toBeVisible();
    },
    async () => {
      await expect(ruleLoads).toBe(2);
    },
  ),
};

let savedProfile = {
  display_name: activityPubProfileInitial.display_name,
  summary: activityPubProfileInitial.summary,
  default_display_name: "Alice",
};
const profileHandlers = [
  ...appHandlers,
  readOnlyChannelSettings,
  http.get("*/api/activitypub/profile", () => HttpResponse.json(savedProfile)),
  http.put("*/api/activitypub/profile", async ({ request }) => {
    const body = (await request.json()) as { display_name: string; summary: string };
    savedProfile = { ...savedProfile, ...body, display_name: body.display_name.trim() };
    return HttpResponse.json(savedProfile);
  }),
];
export const ActivityPub: Story = {
  beforeEach: () => {
    savedProfile = {
      display_name: activityPubProfileInitial.display_name,
      summary: activityPubProfileInitial.summary,
      default_display_name: "Alice",
    };
  },
  parameters: { msw: { handlers: profileHandlers } },
  play: playForImplementation(
    async () => {
      await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
      const field = await screen.findByRole("textbox", { name: "APub表示名" });
      await expect(field).toHaveValue(activityPubProfileInitial.display_name);
      await userEvent.clear(field);
      await userEvent.type(field, activityPubProfileSaved.display_name);
      const bio = screen.getByRole("textbox", { name: "自己紹介" });
      await userEvent.clear(bio);
      await userEvent.type(bio, activityPubProfileSaved.summary);
      await userEvent.click(within(field.closest("form")!).getByRole("button", { name: "保存" }));
      await expect(await screen.findByRole("status")).toHaveTextContent("保存しました");
      await expect(savedProfile.display_name).toBe(activityPubProfileSaved.display_name);
      await expect(savedProfile.summary).toBe(activityPubProfileSaved.summary);
      await userEvent.clear(field);
      await userEvent.click(within(field.closest("form")!).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(savedProfile.display_name).toBe(""));
      await expect(field).toHaveAttribute("placeholder", "Alice");
    },
    async () => {
      await waitFor(() => expect(savedProfile.display_name).toBe(""));
      await expect(savedProfile.summary).toBe(activityPubProfileSaved.summary);
    },
  ),
};
export const ActivityPubMobile: Story = {
  ...ActivityPub,
  globals: { viewport: { value: "mobile" } },
};
export const ActivityPubLoading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/activitypub/profile", () => new Promise(() => {})),
        readOnlyChannelSettings,
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
    await expect(await screen.findByRole("status")).toHaveTextContent("読み込み中");
  }),
};
export const ActivityPubError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/activitypub/profile", () => new HttpResponse(null, { status: 500 })),
        readOnlyChannelSettings,
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
    await expect(await screen.findByRole("alert")).toBeVisible();
  }),
};
export const ActivityPubSaveError: Story = {
  beforeEach: ActivityPub.beforeEach,
  parameters: {
    msw: {
      handlers: [
        http.put("*/api/activitypub/profile", () => new HttpResponse(null, { status: 500 })),
        ...profileHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "ActivityPub" }));
    const field = await screen.findByRole("textbox", { name: "APub表示名" });
    await userEvent.clear(field);
    await userEvent.type(field, activityPubProfileRejectedName);
    await userEvent.click(within(field.closest("form")!).getByRole("button", { name: "保存" }));
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(field).toHaveValue(activityPubProfileRejectedName);
  }),
};

export const SlackImport: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/users/me", () =>
          HttpResponse.json({
            id: "user-alice",
            user_name: "alice",
            display_name: "Alice",
            is_admin: true,
          }),
        ),
        http.get("*/api/admin/slack-imports", () => HttpResponse.json({ imports: [] })),
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "Slack 取り込み" }));
    await expect(
      await screen.findByRole("button", { name: "ZIP を選んでアップロード" }),
    ).toBeVisible();
  }),
};

const integrationAdmin = http.get("*/api/users/me", () =>
  HttpResponse.json({
    id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    is_admin: true,
  }),
);
const integrationStatus = [
  { id: "activitypub", name: "ActivityPub", enabled: false, configured: false, worker_mode: "off" },
  {
    id: "slack",
    name: "Slack",
    enabled: true,
    configured: true,
    worker_mode: "dedicated",
    queue: { due: 100, capped: true },
  },
];

export const Integrations: Story = {
  tags: ["capture"],
  parameters: {
    router: { initialEntries: ["/settings?tab=integrations"] },
    msw: {
      handlers: [
        integrationAdmin,
        http.get("*/api/integrations/status", () => HttpResponse.json(integrationStatus)),
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    const tabs = await screen.findByRole("tablist", { name: "統合の状態" });
    const panel = screen.getByRole("tabpanel", { name: "ActivityPub" });
    await expect(within(panel).getByText("無効", { exact: true })).toBeVisible();
    await expect(within(panel).getByText("取得できません", { exact: true })).toBeVisible();
    await userEvent.click(within(tabs).getByRole("tab", { name: "Slack" }));
    await expect(await screen.findByText("専用プロセス")).toBeVisible();
    await expect(screen.getByText("100件超")).toBeVisible();
  }),
};

export const IntegrationsError: Story = {
  parameters: {
    ...Integrations.parameters,
    msw: {
      handlers: [
        integrationAdmin,
        http.get("*/api/integrations/status", () => new HttpResponse(null, { status: 503 })),
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByText("統合の状態を取得できませんでした。")).toBeVisible();
  }),
};

export const CustomEmojis: Story = {
  beforeEach: () => {
    savedEmoji = { ...customEmojiFixture };
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/emojis", () => HttpResponse.json([savedEmoji])),
        http.post("*/api/emojis/upload", async ({ request }) => {
          const body = (await request.json()) as typeof savedEmoji & { data: string };
          if (body.data !== customEmojiImageBase64) return new HttpResponse(null, { status: 400 });
          savedEmoji = {
            ...savedEmoji,
            name: body.name,
            category: body.category,
            aliases: body.aliases,
          };
          return HttpResponse.json(savedEmoji);
        }),
        http.post("*/api/emojis", async ({ request }) => {
          const body = (await request.json()) as typeof savedEmoji;
          savedEmoji = { ...savedEmoji, ...body };
          return HttpResponse.json(savedEmoji);
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const category = screen.getByRole("textbox", { name: "カテゴリ" });
    await userEvent.clear(category);
    await userEvent.type(category, "Greeting");
    const aliases = screen.getByRole("textbox", { name: "エイリアス（カンマ区切り）" });
    await userEvent.clear(aliases);
    await userEvent.type(aliases, "hello, wave");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText("Greeting · hello, wave")).toBeVisible());
  }),
};
let savedEmoji = { ...customEmojiFixture };
export const CustomEmojisMobile: Story = {
  ...CustomEmojis,
  globals: { viewport: { value: "mobile" } },
};
export const CustomEmojisEmpty: Story = {
  parameters: { msw: { handlers: [http.get("*/api/emojis", () => HttpResponse.json([]))] } },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await expect(await screen.findByText("利用できるカスタム絵文字はありません")).toBeVisible();
  }),
};
export const CustomEmojisError: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/emojis", () => new HttpResponse(null, { status: 500 }))] },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(screen.getByRole("button", { name: "更新" })).toBeVisible();
  }),
};

export const SharedEmojiService: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/emoji-service", () =>
          HttpResponse.json({ url: "https://emoji.example.test" }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await expect(
      await screen.findByRole("link", { name: "絵文字管理サービスを開く" }),
    ).toHaveAttribute("href", "https://emoji.example.test");
    await expect(screen.queryByRole("textbox", { name: "名前" })).not.toBeInTheDocument();
  }),
};
export const SharedEmojiServiceError: Story = {
  parameters: {
    msw: {
      handlers: [http.get("*/api/emoji-service", () => new HttpResponse(null, { status: 500 }))],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await expect(await screen.findByRole("alert")).toBeVisible();
  }),
};

export const SharedEmojiServiceMobile: Story = {
  ...SharedEmojiService,
  globals: { viewport: { value: "mobile" } },
};

/** Labs タブ（#618）。実験的な機能であることを明記し、フラグごとにスイッチを並べる。 */
export const Labs: Story = {
  beforeEach: () => {
    localStorage.removeItem(translationLabStorageKey);
    return () => localStorage.removeItem(translationLabStorageKey);
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "Labs" }));
    const toggle = await screen.findByRole("switch", { name: "メッセージ翻訳" });
    await expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
  }),
};
export const LabsMobile: Story = { ...Labs, globals: { viewport: { value: "mobile" } } };
