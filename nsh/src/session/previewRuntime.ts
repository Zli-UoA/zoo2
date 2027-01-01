import { host } from "nsh";
import { isSecureTransport, trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import type { LinkPreviewData } from "../types";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface PreviewRuntimeDeps {
  auth: Signal<StoredAuth | null>;
  previewCache: Map<string, LinkPreviewData>;
  previewQueue: (() => void)[];
  previewRequests: Map<string, Promise<LinkPreviewData | null>>;
  sessionState: SessionMutableState;
}

export interface PreviewRuntime {
  readPreviewEndpoint: (base: string, path: string) => Promise<string>;
  loadPreviewEndpoints: (base: string) => Promise<{ summaly: string; media: string } | null>;
  proxyLinkImage: (media: string, raw: string | null) => string | null;
  schedulePreviewSlot: <T>(task: () => Promise<T | null>) => Promise<T | null>;
  fetchPreviewData: (href: string, endpoints: { summaly: string; media: string }) => Promise<LinkPreviewData | null>;
  fetchLinkPreview: (url: string) => Promise<LinkPreviewData | null>;
}

export function createPreviewRuntime(deps: PreviewRuntimeDeps): PreviewRuntime {
  const {
    auth,
    sessionState,
    previewCache,
    previewRequests,
    previewQueue,
  } = deps;

  async function readPreviewEndpoint(base: string, path: string): Promise<string> {
    try {
      const response = await fetch(`${base}${path}`, {
        headers: { Accept: "text/plain" },
      });
      if (!response.ok) return "";
      const text = (await response.text()).trim();
      if (!text || text.length > 4096) return "";
      const target = new URL(text, base);
      if (
        !isSecureTransport(target.href) ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      ) {
        return "";
      }
      return target.href;
    } catch {
      return "";
    }
  }

  async function loadPreviewEndpoints(
    base: string,
  ): Promise<{ summaly: string; media: string } | null> {
    if (sessionState.previewEndpointsBase !== base) {
      sessionState.previewEndpointsBase = base;
      sessionState.previewEndpointsPromise = null;
      sessionState.previewEndpointsFailedAt = 0;
      previewCache.clear();
      previewRequests.clear();
    }
    if (sessionState.previewEndpointsPromise) return sessionState.previewEndpointsPromise;
    if (sessionState.previewEndpointsFailedAt > 0 && Date.now() - sessionState.previewEndpointsFailedAt < 2000) {
      return null;
    }
    const task = (async () => {
      const [summaly, media] = await Promise.all([
        readPreviewEndpoint(base, "/summaly-endpoint"),
        readPreviewEndpoint(base, "/media-proxy-endpoint"),
      ]);
      if (!summaly) {
        sessionState.previewEndpointsFailedAt = Date.now();
        return null;
      }
      sessionState.previewEndpointsFailedAt = 0;
      return { summaly, media };
    })();
    sessionState.previewEndpointsPromise = task.then((result) => {
      if (!result) sessionState.previewEndpointsPromise = null;
      return result;
    });
    return sessionState.previewEndpointsPromise;
  }

  function proxyLinkImage(media: string, raw: string | null): string | null {
    if (!media || !raw) return null;
    try {
      const source = new URL(raw);
      if (!/^https?:$/.test(source.protocol) || source.username || source.password) return null;
      const proxy = new URL(media);
      if (
        !isSecureTransport(proxy.href) ||
        proxy.username ||
        proxy.password
      ) {
        return null;
      }
      proxy.searchParams.set("url", source.href);
      proxy.searchParams.delete("preview");
      proxy.searchParams.delete("static");
      return proxy.href;
    } catch {
      return null;
    }
  }

  function schedulePreviewSlot<T>(task: () => Promise<T | null>): Promise<T | null> {
    return new Promise((resolve) => {
      const run = async () => {
        sessionState.activePreviewFetches += 1;
        try {
          resolve(await task());
        } catch {
          resolve(null);
        } finally {
          sessionState.activePreviewFetches -= 1;
          const next = previewQueue.shift();
          if (next) next();
        }
      };
      if (sessionState.activePreviewFetches < 4) {
        void run();
      } else {
        previewQueue.push(() => void run());
      }
    });
  }

  async function fetchPreviewData(
    href: string,
    endpoints: { summaly: string; media: string },
  ): Promise<LinkPreviewData | null> {
    try {
      const target = new URL(endpoints.summaly);
      target.searchParams.set("url", href);
      const response = await fetch(target.href, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const text = await response.text();
      if (text.length > 65_536) return null;
      const raw: unknown = JSON.parse(text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const object = raw as Record<string, unknown>;
      let host = "";
      try {
        host = new URL(href).hostname;
      } catch {
        // Keep an empty host.
      }
      const title = (
        typeof object.title === "string" && object.title.trim()
          ? object.title.trim()
          : host
      ).slice(0, 300);
      const description =
        typeof object.description === "string" ? object.description.slice(0, 1000) : "";
      const siteName = (
        typeof object.sitename === "string" && object.sitename.trim()
          ? object.sitename.trim()
          : host
      ).slice(0, 300);
      return {
        url: href,
        title,
        description,
        siteName,
        imageSrc: proxyLinkImage(
          endpoints.media,
          typeof object.thumbnail === "string" ? object.thumbnail : null,
        ),
        iconSrc: proxyLinkImage(
          endpoints.media,
          typeof object.icon === "string" ? object.icon : null,
        ),
      };
    } catch {
      return null;
    }
  }

  async function fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
    let href: string;
    try {
      const parsed = new URL(url);
      if (
        !/^https?:$/.test(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.href.length > 4096
      ) {
        return null;
      }
      href = parsed.href;
    } catch {
      return null;
    }
    const current = auth();
    if (!current) return null;
    const base = trimBaseUrl(current.apiBaseUrl);
    if (sessionState.previewEndpointsBase !== null && sessionState.previewEndpointsBase !== base) {
      previewCache.clear();
      previewRequests.clear();
      sessionState.previewEndpointsPromise = null;
      sessionState.previewEndpointsBase = null;
    }
    const cached = previewCache.get(href);
    if (cached) return cached;
    const pending = previewRequests.get(href);
    if (pending) return pending;
    const request = (async () => {
      const endpoints = await loadPreviewEndpoints(base);
      if (!endpoints) return null;
      const data = await schedulePreviewSlot(() => fetchPreviewData(href, endpoints));
      if (data) {
        previewCache.set(href, data);
        if (previewCache.size > 256) {
          const oldest = previewCache.keys().next().value;
          if (oldest !== undefined) previewCache.delete(oldest);
        }
      }
      return data;
    })().finally(() => {
      previewRequests.delete(href);
    });
    previewRequests.set(href, request);
    return request;
  }

  return {
    readPreviewEndpoint,
    loadPreviewEndpoints,
    proxyLinkImage,
    schedulePreviewSlot,
    fetchPreviewData,
    fetchLinkPreview,
  };
}
