import { delay, http, HttpResponse } from "msw";
import { expect, userEvent, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";

import type { ChannelNote, ChannelNoteSummary } from "../../../lib/api/channelNotes";
import { resources } from "../../../lib/i18n";
import { DEFAULT_LOCALE, isLocale } from "../../../lib/i18n/locale";
import { ChannelNotesScreen } from "./ChannelNotesScreen";

const CHANNEL = "00000000-0000-4000-8000-000000000001";

function summary(id: string, title: string, position: number): ChannelNoteSummary {
  return {
    id,
    channel_id: CHANNEL,
    title,
    position,
    version: 1,
    created_user_id: "u-alice",
    created_at: "2026-11-28T01:02:03.000",
    updated_at: "2026-11-28T01:02:03.000",
    order_token: "token-1",
  };
}

function note(id: string, title: string, content: string): ChannelNote {
  return {
    id,
    channel_id: CHANNEL,
    title,
    content,
    position: 0,
    version: 1,
    created_user_id: "u-alice",
    created_at: "2026-11-28T01:02:03.000",
    updated_at: "2026-11-28T01:02:03.000",
  };
}

const summaries = [
  summary("note-runbook", "Runbook", 0),
  summary("note-release", "リリース手順", 1),
  summary("note-oncall", "On-call checklist", 2),
];

const listHandler = http.get("*/api/channels/:channelId/notes", ({ request }) =>
  HttpResponse.json({
    data: new URL(request.url).searchParams.get("after") ? [] : summaries,
    txid: null,
  }),
);

const detailHandler = http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
  HttpResponse.json({
    data: note(
      String(params.noteId),
      summaries.find((item) => item.id === params.noteId)?.title ?? "Note",
      "本文です。\n\n- 手順 1\n- 手順 2\n\n$[clickable.ev=story 表示専用]",
    ),
    txid: null,
  }),
);

/** 409 の後の最新版取得だけ失敗させ、明示的な再取得の Story を作る。 */
function createConflictHandlers() {
  let latestFetchFails = false;
  let patches = 0;
  let holdNextRetry = false;
  let releaseRetryGate: (() => void) | null = null;
  let notifyRetryHeld: (() => void) | null = null;
  const detail = http.get("*/api/channels/:channelId/notes/:noteId", async ({ params }) => {
    if (holdNextRetry) {
      holdNextRetry = false;
      const gate = new Promise<void>((resolve) => {
        releaseRetryGate = resolve;
      });
      notifyRetryHeld?.();
      notifyRetryHeld = null;
      await gate;
    }
    if (latestFetchFails) return new HttpResponse(null, { status: 503 });
    return HttpResponse.json({
      data: note(
        String(params.noteId),
        summaries.find((item) => item.id === params.noteId)?.title ?? "Note",
        "本文です。\n\n- 手順 1\n- 手順 2\n\n$[clickable.ev=story 表示専用]",
      ),
      txid: null,
    });
  });
  const patch = http.patch("*/api/channels/:channelId/notes/:noteId", () => {
    patches += 1;
    latestFetchFails = true;
    return new HttpResponse(null, { status: 409 });
  });
  return {
    handlers: [listHandler, detail, patch],
    /** 次の最新版 GET を保留し、保留に入った時点で解決する。 */
    holdNextRetry: () => {
      holdNextRetry = true;
      return new Promise<void>((resolve) => {
        notifyRetryHeld = resolve;
      });
    },
    releaseRetry: () => {
      releaseRetryGate?.();
      releaseRetryGate = null;
    },
    patchCount: () => patches,
    reset: () => {
      latestFetchFails = false;
      patches = 0;
      holdNextRetry = false;
      releaseRetryGate?.();
      releaseRetryGate = null;
      notifyRetryHeld = null;
    },
  };
}

const conflictLatestLoadError = createConflictHandlers();

function createUnknownCandidateHandlers() {
  const candidates = [summary("note-a", "Runbook", 0), summary("note-b", "Runbook", 1)];
  return [
    http.get("*/api/channels/:channelId/notes", ({ request }) =>
      HttpResponse.json({
        data: new URL(request.url).searchParams.get("after") ? [] : candidates,
        txid: null,
      }),
    ),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
      HttpResponse.json({
        data: note(String(params.noteId), "Runbook", `候補の本文: ${String(params.noteId)}`),
        txid: null,
      }),
    ),
    http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
  ];
}

function notesText(localeValue: unknown) {
  const locale = isLocale(localeValue) ? localeValue : DEFAULT_LOCALE;
  return resources[locale].translation.notes;
}

const meta = {
  title: "Pages/Channel/Notes",
  component: ChannelNotesScreen,
  tags: ["autodocs"],
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [listHandler, detailHandler],
    },
  },
  args: {
    channelId: CHANNEL,
    currentUserId: "u-alice",
    canRead: true,
    canWrite: true,
    isMember: true,
    isArchived: false,
  },
  decorators: [
    (Story) => (
      <div style={{ display: "flex", height: 720, width: "100%" }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ChannelNotesScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = {};

export const Detail: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Runbook" }));
    await expect(await canvas.findByText(/手順 1/)).toBeVisible();
    await expect(await canvas.findByText("表示専用")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "表示専用" })).toBeNull();
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await userEvent.click(await canvas.findByRole("button", { name: "Runbook" }));
    // 本文の取得が終わるまで待ってから、現在のロケールの戻るボタンを探す。
    await expect(await canvas.findByText(/手順 1/)).toBeVisible();
    const backButton = await canvas.findByRole("button", { name: t.backToList });
    await expect(backButton).toBeVisible();
    await userEvent.click(backButton);
    await expect(await canvas.findByRole("button", { name: "Runbook" })).toBeVisible();
  },
};

export const Empty: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/channels/:channelId/notes", () =>
          HttpResponse.json({ data: [], txid: null }),
        ),
      ],
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await expect(await canvas.findByText(t.empty)).toBeVisible();
  },
};

export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/channels/:channelId/notes", async () => {
          await delay("infinite");
        }),
      ],
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await expect(await canvas.findByRole("status", { name: t.loading })).toBeVisible();
  },
};

export const LoadError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
      ],
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await expect(await canvas.findByText(t.loadError)).toBeVisible();
  },
};

export const Saving: Story = {
  parameters: {
    msw: {
      handlers: [
        listHandler,
        detailHandler,
        http.patch("*/api/channels/:channelId/notes/:noteId", async () => {
          await delay("infinite");
        }),
      ],
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await userEvent.click(await canvas.findByRole("button", { name: "Runbook" }));
    await expect(await canvas.findByText(/手順 1/)).toBeVisible();
    await userEvent.click(await canvas.findByRole("button", { name: t.edit }));
    await userEvent.type(await canvas.findByLabelText(t.contentLabel), "\n追記");
    await userEvent.click(canvas.getByRole("button", { name: t.save }));
    const savingButton = await canvas.findByRole("button", { name: t.saving });
    await expect(savingButton).toBeDisabled();
  },
};

export const SaveError: Story = {
  parameters: {
    msw: {
      handlers: [
        listHandler,
        detailHandler,
        http.patch(
          "*/api/channels/:channelId/notes/:noteId",
          () => new HttpResponse(null, { status: 503 }),
        ),
      ],
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await userEvent.click(await canvas.findByRole("button", { name: "Runbook" }));
    await expect(await canvas.findByText(/手順 1/)).toBeVisible();
    await userEvent.click(await canvas.findByRole("button", { name: t.edit }));
    await userEvent.type(await canvas.findByLabelText(t.contentLabel), "\n追記");
    await userEvent.click(canvas.getByRole("button", { name: t.save }));
    await expect(await canvas.findByText(t.saveFailed)).toBeVisible();
  },
};

export const ConflictLatestLoadError: Story = {
  parameters: {
    msw: {
      handlers: conflictLatestLoadError.handlers,
    },
  },
  // Story の再実行や並列描画で、前回の PATCH 状態を初回 GET へ持ち越さない。
  beforeEach: () => {
    conflictLatestLoadError.reset();
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await userEvent.click(await canvas.findByRole("button", { name: "Runbook" }));
    await expect(await canvas.findByText(/手順 1/)).toBeVisible();
    await userEvent.click(await canvas.findByRole("button", { name: t.edit }));
    await userEvent.type(await canvas.findByLabelText(t.contentLabel), "\n追記");
    await userEvent.click(canvas.getByRole("button", { name: t.save }));
    await expect(await canvas.findByText(t.conflictLatestLoadError)).toBeVisible();
    await expect(canvas.getByRole("button", { name: t.retryLatest })).toBeVisible();
    // 取得だけをやり直しても失敗する状態で、下書きと再取得の導線が残ることを確認する。
    const retryHeld = conflictLatestLoadError.holdNextRetry();
    try {
      await userEvent.click(canvas.getByRole("button", { name: t.retryLatest }));
      await expect(await canvas.findByText(t.latestLoading)).toBeVisible();
      await expect(canvas.queryByText(t.conflictLatestLoadError)).toBeNull();
      await retryHeld;
      conflictLatestLoadError.releaseRetry();
      await expect(await canvas.findByText(t.conflictLatestLoadError)).toBeVisible();
      await expect(canvas.getByRole("button", { name: t.retryLatest })).toBeVisible();
      const draft = (await canvas.findByLabelText(t.contentLabel)) as HTMLTextAreaElement;
      await expect(draft.value).toContain("追記");
      await expect(conflictLatestLoadError.patchCount()).toBe(1);
    } finally {
      conflictLatestLoadError.releaseRetry();
    }
  },
};

export const CreateResultCandidate: Story = {
  parameters: {
    msw: {
      handlers: createUnknownCandidateHandlers(),
    },
  },
  play: async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const t = notesText(globals.locale);
    await expect((await canvas.findAllByRole("button", { name: "Runbook" })).length).toBe(2);
    await userEvent.click(await canvas.findByRole("button", { name: t.new }));
    await userEvent.type(await canvas.findByLabelText(t.titleLabel), "Runbook");
    await userEvent.type(await canvas.findByLabelText(t.contentLabel), "下書き本文");
    await userEvent.click(canvas.getByRole("button", { name: t.save }));
    await expect(await canvas.findByRole("button", { name: t.resend })).toBeVisible();

    // 同じタイトルで本文が違う候補を開き、下書きを残したまま本文を確認する。
    const candidates = await canvas.findAllByRole("button", { name: "Runbook" });
    await userEvent.click(candidates[1]!);
    await expect(await canvas.findByText("候補の本文: note-b")).toBeVisible();
    await expect(await canvas.findByText(t.candidatePreview)).toBeVisible();
    await expect(canvas.queryByRole("textbox", { name: t.contentLabel })).toBeNull();
    await expect(canvas.queryByRole("button", { name: t.edit })).toBeNull();
    await expect(canvas.queryByRole("button", { name: t.delete })).toBeNull();

    await userEvent.click(await canvas.findByRole("button", { name: t.returnToDraft }));
    const draft = (await canvas.findByLabelText(t.contentLabel)) as HTMLTextAreaElement;
    await expect(draft.value).toBe("下書き本文");
  },
};
