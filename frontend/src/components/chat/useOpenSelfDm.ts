import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useState } from "react";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { createConfiguredApiClient } from "../../lib/api/client";
import { createOrGetDm } from "../../lib/api/dms";
import { noteEncryptedChannel } from "../../lib/e2ee/encryptionGuard";
import { useCollections } from "../../lib/electric/collections-context";
import { useShell } from "../layout/shell-context";
import { waitForDmAvailability } from "./dm";

/**
 * 自分自身との DM（メモ用）を開く。まだなければ `POST /api/dms`（宛先は自分だけ）で作り、
 * チャンネルと自分の参加行が同期されてから移動する。サイドバーの常設の行が使う（docs/self-dm.md）。
 */
export function useOpenSelfDm() {
  const collections = useCollections();
  const client = useMemo(() => createConfiguredApiClient(collections.config), [collections]);
  const navigate = useNavigate();
  const shell = useShell();
  const { currentUserId } = useCurrentUser();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pendingRef = useRef(false);
  // クエリ（開いているスレッドなど）の変化も、別の画面への移動として扱う。
  const href = useRouterState({ select: (state) => state.location.href });
  const hrefRef = useRef(href);
  hrefRef.current = href;

  const open = useCallback(async () => {
    if (!currentUserId || pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    const startedAt = hrefRef.current;
    setPending(true);
    setFailed(false);
    try {
      const { data } = await createOrGetDm(client, [currentUserId]);
      // 退出した暗号化セルフ DM を再開した場合、Shape の反映を待たずに暗号化チャンネルとして覚える。
      if (data.encrypted === true) {
        noteEncryptedChannel(data.id);
      }
      const ready = await waitForDmAvailability(collections, data.id, currentUserId);
      if (!ready) {
        setFailed(true);
        return;
      }
      // 待っている間に、ほかの画面へ移っていたら、そちらを優先して移動しない。
      if (hrefRef.current !== startedAt) {
        return;
      }
      shell.showChat();
      await navigate({ to: "/channels/$channelId", params: { channelId: data.id } });
    } catch {
      setFailed(true);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }, [client, collections, currentUserId, navigate, shell]);

  return { open, pending, failed };
}
