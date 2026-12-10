import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useCall } from "../../lib/call/call-context";
import { openCallWindow, syncCallWindow } from "./call-window";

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
  /** 通話の画面を出している別のウィンドウ。開いている間は、メインのウィンドウには通話の画面を出さない。 */
  popout: Window | null;
  /** 別のウィンドウを開く。クリックの中で呼ぶ。 */
  openPopout: (title: string) => void;
  /** 別のウィンドウを閉じ、メインのウィンドウに戻す。 */
  closePopout: () => void;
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

  const [popout, setPopout] = useState<Window | null>(null);
  // 外れた後に開けたウィンドウと、外れるときに開いているウィンドウは閉じる（空のまま残さない）
  const mountedRef = useRef(true);
  const popoutRef = useRef<Window | null>(null);
  useEffect(() => {
    popoutRef.current = popout;
  }, [popout]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      popoutRef.current?.close();
    };
  }, []);
  const openPopout = useCallback((title: string) => {
    void openCallWindow(title).then((win) => {
      if (!win) return;
      if (mountedRef.current) setPopout(win);
      else win.close();
    });
  }, []);
  const closePopout = useCallback(() => {
    setPopout((prev) => {
      prev?.close();
      return null;
    });
  }, []);

  const inCall = Boolean(currentChannelId && connectionState !== "idle");
  // 別のウィンドウは、閉じられたら（利用者が閉じる・Document PiP の「タブに戻る」）メインに戻す。
  // メインのウィンドウを閉じる・読み込み直すときと、通話が終わったときは閉じる。
  useEffect(() => {
    if (!popout) return;
    const stopSync = syncCallWindow(popout);
    const onClosed = () => setPopout((prev) => (prev === popout ? null : prev));
    const onMainHide = () => popout.close();
    popout.addEventListener("pagehide", onClosed);
    window.addEventListener("pagehide", onMainHide);
    // `window.open` のウィンドウは、閉じても pagehide が届かないことがあるので、閉じたかも確かめる
    const timer = window.setInterval(() => {
      if (popout.closed) onClosed();
    }, 1000);
    return () => {
      stopSync();
      popout.removeEventListener("pagehide", onClosed);
      window.removeEventListener("pagehide", onMainHide);
      window.clearInterval(timer);
    };
  }, [popout]);
  useEffect(() => {
    if (!inCall && popout) closePopout();
  }, [closePopout, inCall, popout]);

  const open = Boolean(
    inCall &&
    !popout &&
    state.element &&
    state.viewingChannelId === currentChannelId &&
    state.minimizedChannelId !== currentChannelId,
  );

  const value = useMemo<CallScreenContextValue>(
    () => ({
      ...state,
      open,
      setViewing,
      setElement,
      setChatOpen,
      minimize,
      restore,
      popout,
      openPopout,
      closePopout,
    }),
    [
      state,
      open,
      setViewing,
      setElement,
      setChatOpen,
      minimize,
      restore,
      popout,
      openPopout,
      closePopout,
    ],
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
  popout: null,
  openPopout: () => {},
  closePopout: () => {},
};

/** プロバイダーの外（Story の単体の画面など）では、通話の画面を出さない。 */
export function useCallScreen(): CallScreenContextValue {
  return useContext(CallScreenContext) ?? fallback;
}

/**
 * チャンネルの画面で使う。通話中のチャンネルで通話の画面を出すなら、差し込み口の ref と
 * チャットの開閉を返す。
 */
export function useCallScreenSlot(
  channelId: string,
  /**
   * 利用者がチャットの中のもの（メッセージ・スレッド・ノート）を指定して開いたときの、その指定。
   * 指定が変わったら、チャットを開く（格納したままでは、指定したものが見えない）。
   */
  chatTarget?: string,
) {
  const screen = useCallScreen();
  const { currentChannelId, connectionState } = useCall();
  const { setViewing, setChatOpen } = screen;
  useEffect(() => {
    setViewing(channelId, true);
    return () => setViewing(channelId, false);
  }, [channelId, setViewing]);
  const shown =
    currentChannelId === channelId &&
    connectionState !== "idle" &&
    screen.viewingChannelId === channelId &&
    screen.minimizedChannelId !== channelId &&
    !screen.popout;
  useEffect(() => {
    if (shown && chatTarget) setChatOpen(true);
  }, [chatTarget, setChatOpen, shown]);
  return {
    /** 差し込み口を出すか。 */
    shown,
    ref: screen.setElement,
    chatOpen: shown ? screen.chatOpen : true,
  };
}
