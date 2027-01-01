import { signal } from "nsh";
import { SipController, normalizeSipDirectory } from "../sip";
import { asString, parseJsonObject } from "../types";
import type { ApiResultInfo, Session, SipDirectoryResult, SipSaveResult } from "./contract";

export interface SipApiMethodsDeps {
  actionError: (error: unknown) => ApiResultInfo;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  isCurrent: () => boolean;
  sipController: SipController;
  unwrapApiData: (raw: unknown) => unknown;
}

export function createSipApiMethods(deps: SipApiMethodsDeps): Pick<Session, "fetchSipDirectory" | "saveSipLine" | "deleteSipLine" | "sipConnect" | "sipDisconnect" | "sipDial" | "sipAnswer" | "sipHangup" | "sipToggleMute" | "sipDtmf"> {
  const {
    actionError,
    apiFetch,
    isCurrent,
    sipController,
    unwrapApiData,
  } = deps;

  return {
    async fetchSipDirectory(signal) {
      try {
        const response = await apiFetch("/api/sip/lines", { signal });
        const directory = normalizeSipDirectory(await response.json());
        if (!directory) throw new Error("Invalid SIP directory");
        if (isCurrent()) {
          const connected = sipController.snapshot().lineId;
          if (connected) {
            const line = directory.lines.find((entry) => entry.id === connected);
            if (!line || !line.can_connect) sipController.disconnect();
          }
        }
        return { ok: true, directory };
      } catch (error) {
        return actionError(error) as SipDirectoryResult;
      }
    },

    async saveSipLine(id, input) {
      try {
        const response = await apiFetch(
          id ? `/api/sip/lines/${encodeURIComponent(id)}` : "/api/sip/lines",
          { method: "POST", body: JSON.stringify(input) },
        );
        const data = parseJsonObject(unwrapApiData(await response.json()));
        const savedId = id ?? asString(data?.id) ?? undefined;
        if (id && sipController.snapshot().lineId === id) {
          sipController.disconnect();
        }
        return { ok: true, id: savedId };
      } catch (error) {
        return actionError(error) as SipSaveResult;
      }
    },

    async deleteSipLine(id) {
      try {
        await apiFetch(`/api/sip/lines/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (sipController.snapshot().lineId === id) {
          sipController.disconnect();
        }
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    sipConnect(lineId) {
      return sipController.connect(lineId);
    },

    sipDisconnect() {
      sipController.disconnect();
    },

    sipDial(number) {
      return sipController.dial(number);
    },

    sipAnswer() {
      return sipController.answer();
    },

    sipHangup() {
      return sipController.hangup();
    },

    sipToggleMute() {
      sipController.toggleMute();
    },

    sipDtmf(tone) {
      return sipController.dtmf(tone);
    },
  };
}
