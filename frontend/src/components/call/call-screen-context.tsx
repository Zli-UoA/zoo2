import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { useCall } from "../../lib/call/call-context";

/**
 * 通話の画面（通話中のチャンネルで、スレッドの列のように出す画面）の状態。
 *
 * 通話の状態を読む部品は `CallBar` の1つだけにし、通話の画面は `CallBar` が
 * チャンネルの画面の差し込み口（`element`）へポータルで描く。こうすると、招待の候補や
 * ユーザーの一覧を2か所で購読せず、呼び出し音も二重に鳴らない。
 */
interface CallScreenState {
  /** 開いているチャンネルの画面。 */
  viewingChannelId: string | null;
  /** 通話の画面を描く差し込み口。 */
  element: HTMLElement | null;
  /** 「小さくする」で閉じたチャンネル。ほかのチャンネルへ移ると消える。 */
  minimizedChannelId: string | null;
  chatOpen: boolean;
}

interface CallScreenContextValue extends CallScreenState {
  /** 通話の画面を出しているか（通話中のチャンネルを開いていて、小さくしていない）。 */
  open: boolean;
  setViewing: (channelId: string, viewing: boolean) => void;
  setElement: (element: HTMLElement | null) => void;
  setChatOpen: (open: boolean) => void;
  minimize: () => void;
  /** 小さくしていた通話の画面を、もう一度出す。 */
  restore: () => void;
}

const CallScreenContext = createContext<CallScreenContextValue | null>(null);

const initialState: CallScreenState = {
  viewingChannelId: null,
  element: null,
  minimizedChannelId: null,
  chatOpen: false,
};

export function CallScreenProvider({ children }: { children: ReactNode }) {
  const { currentChannelId, connectionState } = useCall();
  const [state, setState] = useState<CallScreenState>(initialState);

  const setViewing = useCallback((channelId: string, viewing: boolean) => {
    setState((prev) => {
      if (viewing) {
        if (prev.viewingChannelId === channelId) return prev;
        // 別のチャンネルへ移ったら、小さくした状態とチャットの開閉を既定に戻す
        return { ...prev, viewingChannelId: channelId, minimizedChannelId: null, chatOpen: false };
      }
      if (prev.viewingChannelId !== channelId) return prev;
      return { ...prev, viewingChannelId: null, minimizedChannelId: null, chatOpen: false };
    });
  }, []);

  const setElement = useCallback((element: HTMLElement | null) => {
    setState((prev) => (prev.element === element ? prev : { ...prev, element }));
  }, []);

  const setChatOpen = useCallback((chatOpen: boolean) => {
    setState((prev) => (prev.chatOpen === chatOpen ? prev : { ...prev, chatOpen }));
  }, []);

  const minimize = useCallback(() => {
    setState((prev) =>
      prev.viewingChannelId
        ? { ...prev, minimizedChannelId: prev.viewingChannelId, chatOpen: false }
        : prev,
    );
  }, []);

  const restore = useCallback(() => {
    setState((prev) =>
      prev.minimizedChannelId === null ? prev : { ...prev, minimizedChannelId: null },
    );
  }, []);

  const inCall = Boolean(currentChannelId && connectionState !== "idle");
  const open = Boolean(
    inCall &&
    state.element &&
    state.viewingChannelId === currentChannelId &&
    state.minimizedChannelId !== currentChannelId,
  );

  const value = useMemo<CallScreenContextValue>(
    () => ({ ...state, open, setViewing, setElement, setChatOpen, minimize, restore }),
    [state, open, setViewing, setElement, setChatOpen, minimize, restore],
  );
  return <CallScreenContext.Provider value={value}>{children}</CallScreenContext.Provider>;
}

const fallback: CallScreenContextValue = {
  ...initialState,
  open: false,
  setViewing: () => {},
  setElement: () => {},
  setChatOpen: () => {},
  minimize: () => {},
  restore: () => {},
};

/** プロバイダーの外（Story の単体の画面など）では、通話の画面を出さない。 */
export function useCallScreen(): CallScreenContextValue {
  return useContext(CallScreenContext) ?? fallback;
}

/**
 * チャンネルの画面で使う。通話中のチャンネルで通話の画面を出すなら、差し込み口の ref と
 * チャットの開閉を返す。
 */
export function useCallScreenSlot(channelId: string) {
  const screen = useCallScreen();
  const { currentChannelId, connectionState } = useCall();
  const { setViewing } = screen;
  useEffect(() => {
    setViewing(channelId, true);
    return () => setViewing(channelId, false);
  }, [channelId, setViewing]);
  const shown =
    currentChannelId === channelId &&
    connectionState !== "idle" &&
    screen.viewingChannelId === channelId &&
    screen.minimizedChannelId !== channelId;
  return {
    /** 差し込み口を出すか。 */
    shown,
    ref: screen.setElement,
    chatOpen: shown ? screen.chatOpen : true,
  };
}
