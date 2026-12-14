import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createConfiguredApiClient } from "../lib/api/client";
import { useCollections } from "../lib/electric/collections-context";
import { useCurrentUser } from "./useCurrentUser";

export type ThemeTopic = { prefix: string; name: string };
type Registry = { topics: ThemeTopic[] };
type ThemeTopicsValue = {
  topics: ThemeTopic[] | null;
  loadFailed: boolean;
  saving: boolean;
  reload: () => void;
  save: (topics: ThemeTopic[]) => Promise<void>;
};

const PATH = "/api/workspace/theme-topics";
const ThemeTopicsContext = createContext<ThemeTopicsValue | null>(null);

export function useThemeTopics() {
  return useContext(ThemeTopicsContext);
}

export function ThemeTopicsProvider({ children }: { children: ReactNode }) {
  const { config } = useCollections();
  const { currentUserId } = useCurrentUser();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  return (
    <ThemeTopicsSession
      key={JSON.stringify([config.apiBaseUrl, currentUserId])}
      client={client}
      enabled={currentUserId !== null}
    >
      {children}
    </ThemeTopicsSession>
  );
}

function ThemeTopicsSession({
  children,
  client,
  enabled,
}: {
  children: ReactNode;
  client: ReturnType<typeof createConfiguredApiClient>;
  enabled: boolean;
}) {
  const [topics, setTopics] = useState<ThemeTopic[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);
  const reloadPending = useRef(false);

  const reload = useCallback(
    function reload() {
      if (!enabled || document.hidden || !navigator.onLine) return;
      if (reading.current || writing.current) {
        reloadPending.current = true;
        return;
      }
      reloadPending.current = false;
      const request = new AbortController();
      reading.current = request;
      setLoadFailed(false);
      void client
        .get<Registry>(PATH, { signal: request.signal })
        .then((registry) => {
          if (!request.signal.aborted) setTopics(registry.topics);
        })
        .catch(() => {
          if (!request.signal.aborted) setLoadFailed(true);
        })
        .finally(() => {
          if (reading.current !== request) return;
          reading.current = null;
          if (reloadPending.current) reload();
        });
    },
    [client, enabled],
  );

  useEffect(() => {
    if (!enabled) return;
    reload();
    document.addEventListener("visibilitychange", reload);
    window.addEventListener("online", reload);
    return () => {
      document.removeEventListener("visibilitychange", reload);
      window.removeEventListener("online", reload);
      reading.current?.abort();
      reading.current = null;
      reloadPending.current = false;
      if (writing.current) {
        writing.current.abort();
        writing.current = null;
        setSaving(false);
      }
    };
  }, [enabled, reload]);

  return (
    <ThemeTopicsContext.Provider
      value={{
        topics,
        loadFailed,
        saving,
        reload,
        save: async (nextTopics) => {
          if (writing.current) throw new Error("Theme topics are already being saved");
          reading.current?.abort();
          reading.current = null;
          const request = new AbortController();
          writing.current = request;
          setSaving(true);
          try {
            const registry = await client.request<Registry>(PATH, {
              method: "PATCH",
              body: { topics: nextTopics },
              signal: request.signal,
            });
            if (!request.signal.aborted) setTopics(registry.topics);
          } finally {
            if (writing.current === request) {
              writing.current = null;
              setSaving(false);
              if (reloadPending.current) reload();
            }
          }
        },
      }}
    >
      {children}
    </ThemeTopicsContext.Provider>
  );
}
