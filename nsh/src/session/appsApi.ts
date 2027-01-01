import type { Signal } from "nsh";
import { signal } from "nsh";
import { NEW_APP_MANIFEST, normalizeAppAuditEntries, normalizeAppCollaborators, normalizeAppCredentials, normalizeAppDeliveries, normalizeAppDetail, normalizeAppList, normalizeAppVersions, normalizeAppWebhooks, normalizeChannelWebhook, normalizeEventCatalog } from "../apps";
import { asString, parseJsonObject } from "../types";
import type { Channel } from "../types";
import type { ApiResultInfo, AppAuditResult, AppCollaboratorsResult, AppCreateResult, AppCredentialsResult, AppDeliveriesResult, AppDetailResult, AppEndpointVerifyResult, AppEventCatalogResult, AppListResult, AppSecretResult, AppTokenResult, AppUpdateResult, AppVersionsResult, AppWebhookResult, AppWebhooksResult, Session } from "./contract";

export interface AppsApiDeps {
  actionError: (error: unknown) => ApiResultInfo;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  channels: Signal<Channel[]>;
  unwrapApiData: (raw: unknown) => unknown;
}

export function createAppsApi(deps: AppsApiDeps): Pick<Session, "listApps" | "getAppDetail" | "runAppAction" | "createApp" | "updateApp" | "fetchAppEventCatalog" | "listAppCredentials" | "issueAppToken" | "fetchAppSigningSecret" | "rotateAppSigningSecret" | "revokeAppCredential" | "listAppDeliveries" | "retryAppDelivery" | "listAppCollaborators" | "addAppCollaborator" | "removeAppCollaborator" | "listAppVersions" | "listAppAudit" | "listAppPostAudit" | "listAppWebhooks" | "createChannelWebhook" | "deleteChannelWebhook" | "rotateChannelWebhook" | "setChannelWebhookApp" | "verifyAppEndpoint" | "revokeAppAuthorization"> {
  const {
    actionError,
    apiFetch,
    channels,
    unwrapApiData,
  } = deps;

  return {
    async listApps(signal) {
      try {
        const response = await apiFetch("/api/apps", { signal });
        const apps = normalizeAppList(await response.json());
        if (!apps) throw new Error("Invalid app list");
        return { ok: true, apps };
      } catch (error) {
        return actionError(error) as AppListResult;
      }
    },

    async getAppDetail(id, signal) {
      try {
        const response = await apiFetch(`/api/apps/${encodeURIComponent(id)}`, {
          signal,
        });
        const app = normalizeAppDetail(await response.json());
        if (!app) throw new Error("Invalid app detail");
        return { ok: true, app };
      } catch (error) {
        return actionError(error) as AppDetailResult;
      }
    },

    async runAppAction(id, action, body) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
          {
            method: "POST",
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async createApp(name, description) {
      try {
        const response = await apiFetch("/api/apps", {
          method: "POST",
          body: JSON.stringify({
            name,
            description,
            manifest: NEW_APP_MANIFEST,
          }),
        });
        const object = parseJsonObject(await response.json());
        const id = asString(object?.id);
        if (!id) throw new Error("Invalid app creation response");
        return { ok: true, id };
      } catch (error) {
        return actionError(error) as AppCreateResult;
      }
    },

    async updateApp(id, body) {
      try {
        const response = await apiFetch(`/api/apps/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        const object = parseJsonObject(await response.json());
        return {
          ok: true,
          updatedAt: asString(object?.updated_at) ?? undefined,
        };
      } catch (error) {
        return actionError(error) as AppUpdateResult;
      }
    },

    async fetchAppEventCatalog(signal) {
      try {
        const response = await apiFetch("/api/apps/events", { signal });
        const catalog = normalizeEventCatalog(await response.json());
        if (!catalog) throw new Error("Invalid event catalog");
        return { ok: true, catalog };
      } catch (error) {
        return actionError(error) as AppEventCatalogResult;
      }
    },

    async listAppCredentials(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/credentials`,
          { signal },
        );
        const credentials = normalizeAppCredentials(await response.json());
        if (!credentials) throw new Error("Invalid credential list");
        return { ok: true, credentials };
      } catch (error) {
        return actionError(error) as AppCredentialsResult;
      }
    },

    async issueAppToken(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/token`,
          { method: "POST" },
        );
        const raw: unknown = await response.json();
        const text = JSON.stringify(raw, null, 2);
        if (!text) throw new Error("Invalid token response");
        return { ok: true, token: text };
      } catch (error) {
        return actionError(error) as AppTokenResult;
      }
    },

    async fetchAppSigningSecret(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/connection`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        const secret = asString(object?.signing_secret);
        if (!secret) throw new Error("Invalid signing secret response");
        return { ok: true, secret };
      } catch (error) {
        return actionError(error) as AppSecretResult;
      }
    },

    async rotateAppSigningSecret(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/rotate-signing-secret`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        const secret = asString(object?.signing_secret);
        if (!secret) throw new Error("Invalid signing secret response");
        return { ok: true, secret };
      } catch (error) {
        return actionError(error) as AppSecretResult;
      }
    },

    async revokeAppCredential(id, credentialId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/credentials/${encodeURIComponent(credentialId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppDeliveries(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/deliveries`,
          { signal },
        );
        const deliveries = normalizeAppDeliveries(await response.json());
        if (!deliveries) throw new Error("Invalid delivery list");
        return { ok: true, deliveries };
      } catch (error) {
        return actionError(error) as AppDeliveriesResult;
      }
    },

    async retryAppDelivery(id, deliveryId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
          { method: "POST" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppCollaborators(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators`,
          { signal },
        );
        const collaborators = normalizeAppCollaborators(await response.json());
        if (!collaborators) throw new Error("Invalid collaborator list");
        return { ok: true, collaborators };
      } catch (error) {
        return actionError(error) as AppCollaboratorsResult;
      }
    },

    async addAppCollaborator(id, userId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators/${encodeURIComponent(userId)}`,
          { method: "PUT" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async removeAppCollaborator(id, userId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators/${encodeURIComponent(userId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppVersions(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/versions`,
          { signal },
        );
        const versions = normalizeAppVersions(await response.json());
        if (!versions) throw new Error("Invalid version list");
        return { ok: true, versions };
      } catch (error) {
        return actionError(error) as AppVersionsResult;
      }
    },

    async listAppAudit(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/audit`,
          { signal },
        );
        const entries = normalizeAppAuditEntries(await response.json());
        if (!entries) throw new Error("Invalid audit log");
        return { ok: true, entries };
      } catch (error) {
        return actionError(error) as AppAuditResult;
      }
    },

    async listAppPostAudit(id, options, signal) {
      try {
        const params = new URLSearchParams({ category: "posts" });
        if (options?.beforeAt !== undefined && options.beforeId !== undefined) {
          params.set("before_at", options.beforeAt);
          params.set("before_id", options.beforeId);
        }
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/audit?${params.toString()}`,
          { signal },
        );
        const entries = normalizeAppAuditEntries(await response.json());
        if (!entries) throw new Error("Invalid post audit log");
        return { ok: true, entries };
      } catch (error) {
        return actionError(error) as AppAuditResult;
      }
    },

    async listAppWebhooks(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/webhooks`,
          { signal },
        );
        const webhooks = normalizeAppWebhooks(await response.json());
        if (!webhooks) throw new Error("Invalid webhook list");
        return { ok: true, webhooks };
      } catch (error) {
        return actionError(error) as AppWebhooksResult;
      }
    },

    async createChannelWebhook(channelId, name, appId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks`,
          {
            method: "POST",
            body: JSON.stringify({ name, app_id: appId }),
          },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async deleteChannelWebhook(channelId, webhookId) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async rotateChannelWebhook(channelId, webhookId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
          { method: "POST" },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async setChannelWebhookApp(channelId, webhookId, appId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/app`,
          {
            method: "POST",
            body: JSON.stringify({ app_id: appId }),
          },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async verifyAppEndpoint(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/verify-endpoint`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        return {
          ok: true,
          verifiedAt: asString(object?.verified_at) ?? undefined,
        };
      } catch (error) {
        return actionError(error) as AppEndpointVerifyResult;
      }
    },

    async revokeAppAuthorization(id) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/authorization`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },
  };
}
