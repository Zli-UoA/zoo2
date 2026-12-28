import { useEffect, useMemo } from "react";
import { createConfiguredApiClient } from "../lib/api/client";
import { useCollections } from "../lib/electric/collections-context";
import { useCurrentUser } from "./useCurrentUser";
import { apiPath, isUuid } from "../lib/api/path";

export function useConversationView(channelId: string | null) {
  const { config } = useCollections();
  const { currentUserId, isRestored } = useCurrentUser();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  useEffect(() => {
    if (!isUuid(channelId) || !currentUserId || isRestored) return;
    void client
      .request(apiPath`/api/channels/${channelId}/view`, { method: "POST", body: { open: true } })
      .catch(() => {});
    // Closing the screen does not remove membership or channel access.
    return () => {
      void client
        .request(apiPath`/api/channels/${channelId}/view`, {
          method: "POST",
          body: { open: false },
        })
        .catch(() => {});
    };
  }, [channelId, client, currentUserId, isRestored]);
}
