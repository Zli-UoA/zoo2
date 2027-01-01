import { signal } from "nsh";
import { SseParser } from "../sip";
import type { SipSseEvent } from "../sip";
import type { Channel } from "../types";
import type { Signal } from "nsh";

export interface StreamsRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  channels: Signal<Channel[]>;
}

export interface StreamsRuntime {
  openSipSessionStream: (sessionId: string, onEvent: (eventType: string, data: Record<string, unknown>) => void, signal: AbortSignal) => Promise<void>;
  openCallSessionStream: (channelId: string, sessionId: string, handlers: {
      onOpen(): void;
      onEvent(eventType: string, data: Record<string, unknown>): void;
    }, video: boolean, sfu: boolean, signal: AbortSignal) => Promise<void>;
}

export function createStreamsRuntime(deps: StreamsRuntimeDeps): StreamsRuntime {
  const {
    channels,
    apiFetch,
  } = deps;



  async function openSipSessionStream(
    sessionId: string,
    onEvent: (eventType: string, data: Record<string, unknown>) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await apiFetch(
      `/api/phone/sessions/${encodeURIComponent(sessionId)}/stream`,
      {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        signal,
      },
    );
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const emit = (events: SipSseEvent[]) => {
      for (const event of events) onEvent(event.eventType, event.data);
    };
    if (reader) {
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value) continue;
          emit(parser.push(decoder.decode(part.value, { stream: true })));
          if (signal.aborted) break;
        }
        emit(parser.push(decoder.decode()));
        emit(parser.flush());
      } finally {
        reader.releaseLock();
      }
    } else {
      const text = await response.text();
      emit(parser.push(text));
      emit(parser.flush());
    }
  }

  async function openCallSessionStream(
    channelId: string,
    sessionId: string,
    handlers: {
      onOpen(): void;
      onEvent(eventType: string, data: Record<string, unknown>): void;
    },
    video: boolean,
    sfu: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await apiFetch(
      `/api/channels/${encodeURIComponent(channelId)}/call/stream?session_id=${encodeURIComponent(sessionId)}${sfu ? "&sfu=1" : ""}${video ? "&video=1" : ""}`,
      {
        headers: { Accept: "text/event-stream" },
        signal,
      },
    );
    handlers.onOpen();
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const emit = (events: SipSseEvent[]) => {
      for (const event of events) handlers.onEvent(event.eventType, event.data);
    };
    if (reader) {
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value) continue;
          emit(parser.push(decoder.decode(part.value, { stream: true })));
          if (signal.aborted) break;
        }
        emit(parser.push(decoder.decode()));
        emit(parser.flush());
      } finally {
        reader.releaseLock();
      }
    } else {
      const text = await response.text();
      emit(parser.push(text));
      emit(parser.flush());
    }
  }

  return {
    openSipSessionStream,
    openCallSessionStream,
  };
}
