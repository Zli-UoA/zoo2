import type { Signal } from "nsh";
import { signal } from "nsh";
import { normalizeAdminUsers, normalizeAppPostingSettings, normalizeDefaultChannelSettings, normalizeHomeSettings, normalizeIntegrationStatuses, normalizeSlackImport, normalizeSlackImportCreateResponse, normalizeSlackImportList, normalizeThemeTopics } from "../admin";
import type { ThemeTopic } from "../admin";
import type { Channel, User } from "../types";
import type { AdminUsersResult, ApiResultInfo, AppPostingSettingsResult, DefaultChannelsResult, HomeSettingsResult, IntegrationStatusResult, Session, SlackImportResult, SlackImportsResult, ThemeTopicsResult } from "./contract";

export interface AdminApiDeps {
  actionError: (error: unknown) => ApiResultInfo;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  channels: Signal<Channel[]>;
  me: Signal<User | null>;
  refreshMeInternal: () => Promise<User | null>;
  refreshThemeTopics: () => Promise<void>;
  schedulePersist: () => void;
  themeTopics: Signal<ThemeTopic[]>;
  users: Signal<Record<string, User>>;
}

export function createAdminApi(deps: AdminApiDeps): Pick<Session, "listWorkspaceAdmins" | "setWorkspaceAdmin" | "getDefaultChannels" | "updateDefaultChannels" | "getThemeTopics" | "refreshThemeTopics" | "updateThemeTopics" | "getHomeSettings" | "updateHomeSettings" | "getAppPostingSettings" | "updateAppPostingSettings" | "fetchIntegrationStatuses" | "listSlackImports" | "getSlackImport" | "uploadSlackImport" | "startSlackImport" | "cancelSlackImport" | "fetchSlackImportFiles"> {
  const {
    actionError,
    apiFetch,
    channels,
    me,
    refreshMeInternal,
    refreshThemeTopics,
    schedulePersist,
    themeTopics,
    users,
  } = deps;

  return {
    async listWorkspaceAdmins(signal) {
      try {
        const response = await apiFetch("/api/users/admins", { signal });
        const admins = normalizeAdminUsers(await response.json());
        if (!admins) throw new Error("Invalid administrator list");
        return { ok: true, admins };
      } catch (error) {
        return actionError(error) as AdminUsersResult;
      }
    },

    async setWorkspaceAdmin(userId, isAdmin) {
      try {
        await apiFetch(`/api/users/${encodeURIComponent(userId)}/admin`, {
          method: "PATCH",
          body: JSON.stringify({ is_admin: isAdmin }),
        });
        if (me()?.id === userId) await refreshMeInternal();
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async getDefaultChannels(signal) {
      try {
        const response = await apiFetch("/api/workspace/default-channels", { signal });
        const settings = normalizeDefaultChannelSettings(await response.json());
        if (!settings) throw new Error("Invalid default channels response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as DefaultChannelsResult;
      }
    },

    async updateDefaultChannels(channelIds) {
      try {
        const response = await apiFetch("/api/workspace/default-channels", {
          method: "PATCH",
          body: JSON.stringify({ channel_ids: channelIds }),
        });
        const settings = normalizeDefaultChannelSettings(await response.json());
        if (!settings) throw new Error("Invalid default channels response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as DefaultChannelsResult;
      }
    },

    async getThemeTopics(signal) {
      try {
        const response = await apiFetch("/api/workspace/theme-topics", { signal });
        const topics = normalizeThemeTopics(await response.json());
        if (!topics) throw new Error("Invalid theme topics response");
        themeTopics.set(topics);
        return { ok: true, topics };
      } catch (error) {
        return actionError(error) as ThemeTopicsResult;
      }
    },

    refreshThemeTopics() {
      return refreshThemeTopics();
    },

    async updateThemeTopics(topics) {
      try {
        const response = await apiFetch("/api/workspace/theme-topics", {
          method: "PATCH",
          body: JSON.stringify({ topics }),
        });
        const updated = normalizeThemeTopics(await response.json());
        if (!updated) throw new Error("Invalid theme topics response");
        themeTopics.set(updated);
        schedulePersist();
        return { ok: true, topics: updated };
      } catch (error) {
        return actionError(error) as ThemeTopicsResult;
      }
    },

    async getHomeSettings(signal) {
      try {
        const response = await apiFetch("/api/home/settings", { signal });
        const settings = normalizeHomeSettings(await response.json());
        if (!settings) throw new Error("Invalid home settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as HomeSettingsResult;
      }
    },

    async updateHomeSettings(pattern) {
      try {
        await apiFetch("/api/home/settings", {
          method: "PUT",
          body: JSON.stringify({ ltl_channel_pattern: pattern }),
        });
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async getAppPostingSettings(signal) {
      try {
        const response = await apiFetch("/api/workspace/app-settings", { signal });
        const settings = normalizeAppPostingSettings(await response.json());
        if (!settings) throw new Error("Invalid app settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as AppPostingSettingsResult;
      }
    },

    async updateAppPostingSettings(enabled) {
      try {
        const response = await apiFetch("/api/workspace/app-settings", {
          method: "PATCH",
          body: JSON.stringify({ unjoined_posts_enabled: enabled }),
        });
        const settings = normalizeAppPostingSettings(await response.json());
        if (!settings) throw new Error("Invalid app settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as AppPostingSettingsResult;
      }
    },

    async fetchIntegrationStatuses(signal) {
      try {
        const response = await apiFetch("/api/integrations/status", { signal });
        const integrations = normalizeIntegrationStatuses(await response.json());
        if (!integrations) throw new Error("Invalid integration status response");
        return { ok: true, integrations };
      } catch (error) {
        return actionError(error) as IntegrationStatusResult;
      }
    },

    async listSlackImports(signal) {
      try {
        const response = await apiFetch("/api/admin/slack-imports", { signal });
        const imports = normalizeSlackImportList(await response.json());
        if (!imports) throw new Error("Invalid Slack import list");
        return { ok: true, imports };
      } catch (error) {
        return actionError(error) as SlackImportsResult;
      }
    },

    async getSlackImport(id, signal) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}`,
          { signal },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async uploadSlackImport(file, options) {
      const signal = options?.signal;
      try {
        const createdResponse = await apiFetch("/api/admin/slack-imports", {
          method: "POST",
          body: JSON.stringify({ file_name: file.name, file_size: file.size }),
          signal,
        });
        const created = normalizeSlackImportCreateResponse(await createdResponse.json());
        if (!created) throw new Error("Invalid Slack import response");
        options?.onCreated?.(created.import);
        options?.onProgress?.(null);
        const uploadResponse = await fetch(created.upload_url, {
          method: "PUT",
          headers: created.upload_headers,
          body: file,
          signal,
        });
        if (!uploadResponse.ok) {
          throw new Error(`Upload failed: HTTP ${uploadResponse.status}`);
        }
        options?.onProgress?.(1);
        const uploadedResponse = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(created.import.id)}/uploaded`,
          { method: "POST", signal },
        );
        const job = normalizeSlackImport(await uploadedResponse.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async startSlackImport(id, mappings) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}/start`,
          { method: "POST", body: JSON.stringify({ mappings }) },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async cancelSlackImport(id) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async fetchSlackImportFiles(id) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}/fetch-files`,
          { method: "POST" },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },
  };
}
