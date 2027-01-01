import { effect, lifecycle, signal, View, windowSize, type Signal } from "nsh";
import { BackHandler } from "nsh/mobile";
import { CallBar } from "../calls/CallBar";
import { ChannelSidebar } from "../chat/ChannelSidebar";
import { type Session } from "../src/session";
import { Conversation, ThreadPane } from "../chat/Conversation";
import { HomePane } from "../home/HomePane";
import { NotificationsPane } from "../notifications/NotificationsPane";
import { unreadNotificationsTotal } from "../notifications/notificationLogic";
import { SearchPane } from "../search/SearchPane";
import { TopBar } from "./LoginScreen";
import { NoticeBanner } from "./Notices";
import type { Pane } from "./prelude";
import type { UpdaterController } from "../src/updater";

export function SignedInApp(props: { session: Session; updater: UpdaterController; settingsOpen: Signal<boolean> }) {
  const session = props.session;
  const pane = signal<Pane>("channels");
  const homeOpenRequest = signal<{
    kind: "post" | "profile";
    id: string;
    nonce: number;
  } | null>(null);
  let homeOpenSeq = 0;
  const openHomePost = (postId: string) => {
    homeOpenRequest.set({ kind: "post", id: postId, nonce: ++homeOpenSeq });
    pane.set("home");
  };
  const openHomeProfile = (actorId: string) => {
    homeOpenRequest.set({ kind: "profile", id: actorId, nonce: ++homeOpenSeq });
    pane.set("home");
  };
  effect(() => {
    const off = BackHandler.on("press", () => {
      if (pane() === "home") return false;
      if (pane() !== "channels") {
        pane.set("channels");
        return true;
      }
      if (session.threadRootId() !== null) {
        session.closeThread();
        return true;
      }
      if (session.activeChannelId() !== null) {
        session.selectChannel(null);
        return true;
      }
      return false;
    });
    return off;
  });
  effect(() => {
    if (lifecycle() === "background") return;
    void Promise.resolve().then(() => {
      session.refreshApubNotifications();
      session.refreshNotificationPermission();
      session.refreshDndUntil();
      props.updater.onForeground();
    });
  });
  effect(() => {
    session.setDeviceNotificationFocus(
      pane() === "channels" && lifecycle() === "active"
        ? session.activeChannelId()
        : null,
    );
  });
  effect(() => {
    session.notificationPermission();
    session.syncNotificationBadge(unreadNotificationsTotal(session));
  });
  let handledLinkNonce = -1;
  let scheduledLinkNonce = -1;
  let linkClearTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const request = session.channelLinkRequest();
    if (!request) return;
    if (pane() !== "channels") pane.set("channels");
    const info = session.channelLinkInfo({
      channelId: request.channelId,
      messageId: request.messageId,
      threadId: null,
    });
    if (
      !request.threadId &&
      request.messageId &&
      info.status === "message" &&
      handledLinkNonce !== request.nonce
    ) {
      handledLinkNonce = request.nonce;
      if (info.message.parentId && session.threadRootId() !== info.message.parentId) {
        session.openThread(info.message.parentId);
      }
    }
    if (info.status === "loading") return;
    if (scheduledLinkNonce === request.nonce) return;
    scheduledLinkNonce = request.nonce;
    if (linkClearTimer !== null) clearTimeout(linkClearTimer);
    const nonce = request.nonce;
    linkClearTimer = setTimeout(() => {
      linkClearTimer = null;
      session.consumeChannelLink(nonce);
    }, 3000);
  });
  const wide = () => windowSize().width >= 720;
  const showSidebar = () => wide() || session.activeChannelId() === null;
  const showConversation = () =>
    (wide() || session.activeChannelId() !== null) &&
    (wide() || session.threadRootId() === null);
  const showThread = () =>
    session.threadRootId() !== null && (wide() || session.activeChannelId() !== null);
  const backVisible = () =>
    pane() !== "channels" || (!wide() && session.activeChannelId() !== null);
  return (
    <View class="flex-1 bg-background">
      <TopBar
        session={session}
        settingsOpen={props.settingsOpen}
        pane={pane}
        backVisible={backVisible}
      />
      <NoticeBanner session={session} />
      <CallBar session={session} />
      <If when={pane() === "notifications"}>
        <NotificationsPane
          session={session}
          close={() => pane.set("channels")}
          onOpenPost={openHomePost}
          onOpenActor={openHomeProfile}
        />
      </If>
      <If when={pane() === "search"}>
        <SearchPane session={session} close={() => pane.set("channels")} />
      </If>
      <If when={pane() === "home"}>
        <HomePane
          session={session}
          openRequest={homeOpenRequest}
          onOpenSettings={() => props.settingsOpen.set(true)}
          onBack={() => pane.set("channels")}
        />
      </If>
      <If when={pane() === "channels"}>
        <View class="flex-1 flex-row">
          <If when={showSidebar()}>
            <View style={{ width: wide() ? 288 : "100%" }}>
              <ChannelSidebar session={session} />
            </View>
          </If>
          <If when={showConversation()}>
            <Conversation
              session={session}
              onOpenSettings={() => props.settingsOpen.set(true)}
            />
          </If>
          <If when={showThread()}>
            <View style={{ width: wide() ? 360 : "100%" }}>
              <ThreadPane
                session={session}
                onOpenSettings={() => props.settingsOpen.set(true)}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
