import { effect, host, signal, View, WebView, windowSize, type WebViewRef } from "nsh";
import { type Session } from "../src/session";
import { RTC_PAGE_HTML } from "../src/mediaPages/rtcPage";
import { MESH_CALL_PAGE_HTML } from "../src/mediaPages/meshCallPage";

export function RtcMediaHost(props: { session: Session }) {
  const web = signal<WebViewRef | null>(null);
  effect(() => {
    const node = web();
    if (!node) return;
    const detach = props.session.attachRtcWebView((data) => {
      try {
        node.postMessage(data);
      } catch {
        // The web view is gone during teardown.
      }
    });
    return () => detach();
  });
  return (
    <View
      testID="rtc-media-host"
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: 1,
        height: 1,
        opacity: 0.01,
        pointerEvents: "none",
      }}
    >
      <WebView
        ref={(node) => web.set(node)}
        html={RTC_PAGE_HTML}
        baseUrl="https://localhost/"
        scrollable={false}
        javaScriptEnabled
        style={{ width: 1, height: 1 }}
        onMessage={(event) => props.session.handleRtcPageMessage(event.data)}
        onError={() => props.session.rtcPageFailed()}
      />
    </View>
  );
}

export function CallMediaHost(props: { session: Session }) {
  const web = signal<WebViewRef | null>(null);
  const active = () => props.session.callState().videoActive;
  const panelWidth = () => (windowSize().width >= 720 ? 320 : 220);
  const panelHeight = () => (windowSize().width >= 720 ? 200 : 150);
  effect(() => {
    const node = web();
    if (!node) return;
    const detach = props.session.attachCallMediaWebView((data) => {
      try {
        node.postMessage(data);
      } catch {
        // The web view is gone during teardown.
      }
    });
    return () => detach();
  });
  return (
    <View
      testID="call-media-host"
      style={
        active()
          ? {
              position: "absolute",
              right: 12,
              top: 120,
              width: panelWidth(),
              height: panelHeight(),
              zIndex: 40,
              borderRadius: 12,
              overflow: "hidden",
              backgroundColor: "#000000",
            }
          : {
              position: "absolute",
              left: 0,
              top: 0,
              width: 1,
              height: 1,
              opacity: 0.01,
              pointerEvents: "none",
            }
      }
    >
      <WebView
        ref={(node) => web.set(node)}
        html={MESH_CALL_PAGE_HTML}
        baseUrl="https://localhost/"
        scrollable={false}
        javaScriptEnabled
        style={
          active()
            ? { width: panelWidth(), height: panelHeight() }
            : { width: 1, height: 1 }
        }
        onMessage={(event) => props.session.handleCallMediaMessage(event.data)}
        onError={() => props.session.callMediaPageFailed()}
      />
    </View>
  );
}
