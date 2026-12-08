import {
  createContext,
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
  const [revision, setRevision] = useState(0);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const reload = () => {
      if (document.hidden || !navigator.onLine || reading.current || writing.current) return;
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
          if (reading.current === request) reading.current = null;
        });
    };
    reload();
    document.addEventListener("visibilitychange", reload);
    window.addEventListener("online", reload);
    return () => {
      document.removeEventListener("visibilitychange", reload);
      window.removeEventListener("online", reload);
      reading.current?.abort();
      reading.current = null;
    };
  }, [client, enabled, revision]);

  useEffect(() => () => writing.current?.abort(), [client]);

  return (
    <ThemeTopicsContext.Provider
      value={{
        topics,
        loadFailed,
        reload: () => setRevision((previous) => previous + 1),
        save: async (nextTopics) => {
          reading.current?.abort();
          reading.current = null;
          const request = new AbortController();
          writing.current = request;
          try {
            const registry = await client.request<Registry>(PATH, {
              method: "PATCH",
              body: { topics: nextTopics },
              signal: request.signal,
            });
            if (!request.signal.aborted) setTopics(registry.topics);
          } finally {
            if (writing.current === request) writing.current = null;
          }
        },
      }}
    >
      {children}
    </ThemeTopicsContext.Provider>
  );
}
