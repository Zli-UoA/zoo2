import {
  customEmojiFixture,
  customEmojiImageBase64,
  channelRuleInitialPattern,
  activityPubProfileInitial,
  activityPubProfileSaved,
  channelRuleSavedPattern,
} from "../../../.storybook/preference-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { http, HttpResponse } from "msw";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  GetNotificationKeywordsResponseSchema,
  UpdateNotificationKeywordRequestSchema,
  UpdateNotificationKeywordResponseSchema,
} from "../../lib/api/generated/zoo/keywords/v1/keywords_pb";
import { appHandlers } from "../../../.storybook/app-fixtures";
import { translationLabStorageKey } from "../../../.storybook/translation-fixtures";
import { useCollections } from "../../lib/electric/collections-context";
import { SipProvider } from "../sip/SipProvider";
import { AppShell } from "./AppShell";
import { ZooSettings } from "./ZooSettings";
import { HOME_VISIBLE_STORAGE_KEY } from "../../lib/homeVisibility";

const adminIdentity = http.get("*/api/users/me", () =>
  HttpResponse.json({
    id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    is_admin: true,
  }),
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
    function SettingsShell(Story) {
      const { config } = useCollections();
      return (
        <AppShell>
          <SipProvider config={config}>
            <Story />
          </SipProvider>
        </AppShell>
      );
    },
  ],
} satisfies Meta<typeof ZooSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const General: Story = { tags: ["capture"] };
export const SharedSip: Story = {
  tags: ["capture"],
  parameters: {
    router: { initialEntries: ["/settings?tab=admin&section=shared-sip"] },
    msw: {
      handlers: [
        adminIdentity,
        http.get("*/api/sip/lines", () => HttpResponse.json({ enabled: true, lines: [] })),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: "回線を登録" }));
    await expect(await screen.findByRole("group", { name: "利用できるメンバー" })).toBeVisible();
  }),
};
const keywordPath = "*/api/rpc/zoo.keywords.v1.KeywordService/";
const initialKeywords = [
  { keyword: "勉強会", inAppOnly: false },
  { keyword: "リリース", inAppOnly: true },
];
function proto(bytes: Uint8Array) {
  return HttpResponse.arrayBuffer(new Uint8Array(bytes).buffer, {
    headers: { "Content-Type": "application/proto" },
  });
}
const keywordHandlers = [
  http.post(keywordPath + "GetNotificationKeywords", () =>
    proto(
      toBinary(
        GetNotificationKeywordsResponseSchema,
        create(GetNotificationKeywordsResponseSchema, { keywords: initialKeywords }),
      ),
    ),
  ),
  http.post(keywordPath + "UpdateNotificationKeyword", async ({ request }) => {
    const { change } = fromBinary(
      UpdateNotificationKeywordRequestSchema,
      new Uint8Array(await request.arrayBuffer()),
    );
    const keywords =
      change.case === "remove" || !change.case
        ? initialKeywords.filter((row) => row.keyword !== change.value)
        : [...initialKeywords.filter((row) => row.keyword !== change.value.keyword), change.value];
    return proto(
      toBinary(
        UpdateNotificationKeywordResponseSchema,
        create(UpdateNotificationKeywordResponseSchema, { keywords }),
      ),
    );
  }),
  ...appHandlers,
];
export const Notifications: Story = {
  tags: ["capture"],
  parameters: {
    router: { initialEntries: ["/settings?tab=notifications"] },
    msw: { handlers: keywordHandlers },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("switch", { name: "勉強会 · 端末通知" })).toBeChecked();
    await expect(screen.getByRole("switch", { name: "リリース · 端末通知" })).not.toBeChecked();
  }),
};
export const ManageKeywords: Story = {
  tags: ["capture"],
  globals: { viewport: { value: "mobile" } },
  parameters: Notifications.parameters,
  play: playForImplementation(async () => {
    const input = await screen.findByRole("textbox", { name: "キーワード" });
    await userEvent.type(input, "  Zoo2 ");
    const device = screen.getByRole("switch", { name: "端末通知" });
    await expect(device).toBeChecked();
    await userEvent.click(device);
    await userEvent.click(screen.getByRole("button", { name: "追加" }));
    const delivery = await screen.findByRole("switch", { name: "Zoo2 · 端末通知" });
    await expect(delivery).not.toBeChecked();
    await userEvent.type(input, "Zoo2");
    await expect(screen.getByRole("button", { name: "追加" })).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.click(delivery);
    await waitFor(() => expect(delivery).toBeChecked());
    await userEvent.click(screen.getByRole("button", { name: "Zoo2 · 削除" }));
    await waitFor(() => expect(delivery).not.toBeInTheDocument());
  }),
};
export const Device: Story = {
  tags: ["capture"],
  parameters: { router: { initialEntries: ["/settings?tab=device"] } },
};
export const MemberLink: Story = {
  tags: ["capture"],
  parameters: {
    router: { initialEntries: ["/settings?tab=members"] },
    msw: { handlers: [adminIdentity] },
  },
  play: playForImplementation(async () => {
    await screen.findByRole("tab", { name: "管理者向け" });
    await screen.findByText("@alice");
    await expect(screen.queryByRole("button", { name: "管理者にする" })).not.toBeInTheDocument();
  }),
};
export const AdminDenied: Story = {
  parameters: { router: { initialEntries: ["/settings?tab=admin&section=roles"] } },
  play: playForImplementation(async () => {
    await screen.findByRole("switch", { name: "ホームを表示" });
    await expect(screen.queryByRole("tab", { name: "管理者向け" })).not.toBeInTheDocument();
    await expect(screen.queryByRole("button", { name: "管理者にする" })).not.toBeInTheDocument();
  }),
};
/**
 * 「ホームを表示」をオフにすると、設定の公開プロフィールの入口を隠す（左のレールのホームは Pages/Shell の
 * HomeHidden）。端末だけの設定で、オンに戻すとすぐに出る。
 */
export const HomeHidden: Story = {
  tags: ["capture"],
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    localStorage.setItem(HOME_VISIBLE_STORAGE_KEY, "false");
  },
  play: playForImplementation(async () => {
    const toggle = await screen.findByRole("switch", { name: "ホームを表示" });
    await expect(toggle).not.toBeChecked();
    await expect(
      screen.queryByRole("tab", { name: "アカウントとプロフィール" }),
    ).not.toBeInTheDocument();
  }),
};
/** 「ホームを表示」を切り替えると、公開プロフィールの入口がその場で出入りする。 */
export const ToggleHomeVisibility: Story = {
  play: playForImplementation(async () => {
    const toggle = await screen.findByRole("switch", { name: "ホームを表示" });
    await expect(toggle).toBeChecked();
    await expect(screen.getByRole("tab", { name: "アカウントとプロフィール" })).toBeVisible();
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen.queryByRole("tab", { name: "アカウントとプロフィール" }),
      ).not.toBeInTheDocument(),
    );
    await expect(localStorage.getItem(HOME_VISIBLE_STORAGE_KEY)).toBe("false");
    await userEvent.click(toggle);
    await expect(
      await screen.findByRole("tab", { name: "アカウントとプロフィール" }),
    ).toBeVisible();
    await expect(localStorage.getItem(HOME_VISIBLE_STORAGE_KEY)).toBe("true");
  }),
};
/** ホームを隠しているときに公開プロフィールの入口へのリンクを開くと、「表示と操作」を出す。 */
export const HomeHiddenActivityPubLink: Story = {
  beforeEach: HomeHidden.beforeEach,
  parameters: { router: { initialEntries: ["/settings?tab=activitypub"] } },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("switch", { name: "ホームを表示" })).toBeVisible();
    await expect(screen.getByRole("tab", { name: "表示と操作" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // オンに戻しても、操作中の「表示と操作」のままにする。
    await userEvent.click(screen.getByRole("switch", { name: "ホームを表示" }));
    await expect(
      await screen.findByRole("tab", { name: "アカウントとプロフィール" }),
    ).toBeVisible();
    await expect(screen.getByRole("tab", { name: "表示と操作" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  }),
};
/** OIDC ログイン中は、「アカウントとプロフィール」にログアウトが出る（左レールにはない）。 */
export const GeneralWithLogout: Story = {
  tags: ["capture"],
  parameters: {
    router: { initialEntries: ["/settings?tab=account"] },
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
};
export const DisconnectZeee = disconnectZeeeStory(true);
export const UnconfirmedZeeeRevocation = disconnectZeeeStory(false);

export const RetryZeeeDisconnect = disconnectZeeeStory(false, true);

function disconnectZeeeStory(confirmed: boolean, alreadyDisconnected = false): Story {
  return {
    parameters: {
      ...GeneralWithLogout.parameters,
      msw: {
        handlers: [
          http.get("*/api/users/me", () =>
            HttpResponse.json({
              id: "user-alice",
              user_name: "alice",
              display_name: "Alice",
              is_admin: false,
              zeee_enabled: true,
              zeee_connected: true,
            }),
          ),
          http.delete("*/api/zeee/oauth", () =>
            HttpResponse.json({
              connected: false,
              revocation_confirmed: confirmed,
              already_disconnected: alreadyDisconnected,
            }),
          ),
        ],
      },
    },
    play: playForImplementation(async () => {
      const name = "アカウント連携を解除";
      await userEvent.click(await screen.findByRole("button", { name }));
      const dialog = await screen.findByRole("alertdialog");
      await userEvent.click(within(dialog).getByRole("button", { name }));
      const notice = confirmed
        ? "Zeee のアカウント連携を解除しました。"
        : /AuthZ 側の失効を確認できなかった/;
      await expect(await screen.findByText(notice)).toBeVisible();
      await expect(
        await screen.findByRole("link", { name: "AuthZ のサービス接続を開く" }),
      ).toHaveAttribute("href", "https://id.example/settings/services");
      await userEvent.click(screen.getByRole("tab", { name: "表示と操作" }));
      await userEvent.click(screen.getByRole("tab", { name: "アカウントとプロフィール" }));
      await screen.findByRole("button", { name: "ログアウト" });
      await expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
      if (!confirmed) {
        const warning = await screen.findByText(notice);
        await userEvent.click(
          within(warning.parentElement!).getByRole("button", { name: "閉じる" }),
        );
        await expect(screen.queryByText(notice)).not.toBeInTheDocument();
      }
    }),
  };
}

export const Apps: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "ワークスペースと連携" }));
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
  tags: ["capture"],
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "セキュリティと暗号化" }));
    await expect(await screen.findByText("エンドツーエンド暗号化")).toBeVisible();
    // 端末は暗号化タブのセクション。理由は 2 つのセクションで重ねず、1 回だけ出す。
    await expect(screen.queryByRole("tab", { name: "端末" })).not.toBeInTheDocument();
    await expect(screen.getAllByText(/暗号化の準備をしています/)).toHaveLength(1);
  }),
};
/** 通話タブ。効果音、既定のマイク/スピーカー、音声処理（AI ノイズ除去と標準の 3 つ）を並べる。 */
export const Call: Story = {
  tags: ["capture"],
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
};
export const Management: Story = {
  play: playForImplementation(async (context) => {
    await Apps.play?.(context);
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    await expect(screen.getByRole("button", { name: "App 管理画面を開く" })).toBeVisible();
  }),
};

export const Members: Story = {
  tags: ["capture"],
  parameters: {
    msw: {
      handlers: [
        adminIdentity,
        http.get("*/api/users/admins", () =>
          HttpResponse.json({ user_ids: ["user-alice", "user-admin"], protected_user_ids: [] }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "管理者向け" }));
    await expect(screen.getByRole("heading", { level: 2, name: "管理者向け" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "管理者にする" }).length).toBeGreaterThan(0),
    );
  }),
};

export const GeneralMobile: Story = {
  tags: ["capture"],
  globals: { viewport: { value: "mobile" } },
};

let savedPattern = channelRuleInitialPattern;
export const ChannelRule: Story = {
  beforeEach: () => {
    savedPattern = channelRuleInitialPattern;
  },
  parameters: {
    msw: {
      handlers: [
        adminIdentity,
        ...appHandlers,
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
      await userEvent.click(await screen.findByRole("tab", { name: "管理者向け" }));
      await userEvent.click(
        await screen.findByRole("tab", { name: "LTLに流すチャンネル名のルール" }),
      );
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

const initialProfile = {
  federation_enabled: true,
  display_name: activityPubProfileInitial.display_name,
  summary: activityPubProfileInitial.summary,
  default_display_name: "Alice",
};
let savedProfile = initialProfile;
const profileHandlers = [
  ...appHandlers,
  http.get("*/api/activitypub/profile", () => HttpResponse.json(savedProfile)),
  http.put("*/api/activitypub/profile", async ({ request }) => {
    const body = (await request.json()) as { display_name: string; summary: string };
    savedProfile = { ...savedProfile, ...body, display_name: body.display_name.trim() };
    return HttpResponse.json(savedProfile);
  }),
];
export const FederationDisabled: Story = {
  parameters: {
    router: { initialEntries: ["/settings?tab=activitypub"] },
    msw: {
      handlers: [
        http.get("*/api/activitypub/profile", () =>
          HttpResponse.json({ ...initialProfile, federation_enabled: false }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("textbox", { name: "APub表示名" })).toBeEnabled();
    await expect(screen.queryByRole("link", { name: "公開ページ" })).not.toBeInTheDocument();
  }),
};
export const ActivityPub: Story = {
  beforeEach: () => {
    savedProfile = initialProfile;
  },
  parameters: { msw: { handlers: profileHandlers } },
  play: playForImplementation(
    async () => {
      await userEvent.click(await screen.findByRole("tab", { name: "アカウントとプロフィール" }));
      const field = await screen.findByRole("textbox", { name: "APub表示名" });
      await expect(await screen.findByRole("link", { name: "公開ページ" })).toHaveAttribute(
        "href",
        "/public/users/user-alice",
      );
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

export const SlackImport: Story = {
  parameters: {
    msw: {
      handlers: [
        adminIdentity,
        http.get("*/api/admin/slack-imports", () => HttpResponse.json({ imports: [] })),
        ...appHandlers,
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("tab", { name: "管理者向け" }));
    await userEvent.click(await screen.findByRole("tab", { name: "Slack 取り込み" }));
    await expect(
      await screen.findByRole("button", { name: "ZIP を選んでアップロード" }),
    ).toBeVisible();
  }),
};

const integrationStatus = [
  {
    id: "activitypub",
    name: "ActivityPub",
    enabled: false,
    configured: false,
    worker_mode: "off",
  },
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
        adminIdentity,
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
        adminIdentity,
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
    await userEvent.click(await screen.findByRole("tab", { name: "ワークスペースと連携" }));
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
    await userEvent.click(await screen.findByRole("tab", { name: "ワークスペースと連携" }));
    await userEvent.click(await screen.findByRole("tab", { name: "カスタム絵文字" }));
    await expect(
      await screen.findByRole("link", { name: "絵文字管理サービスを開く" }),
    ).toHaveAttribute("href", "https://emoji.example.test");
    await expect(screen.queryByRole("textbox", { name: "名前" })).not.toBeInTheDocument();
  }),
};

/** Labs タブ（#618）。実験的な機能であることを明記し、フラグごとにスイッチを並べる。 */
export const Labs: Story = {
  tags: ["capture"],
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
