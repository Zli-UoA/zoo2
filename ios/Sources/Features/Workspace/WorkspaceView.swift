import AVFAudio
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct WorkspaceView: View {
    @Bindable var workspace: WorkspaceStore
    let session: AppSession
    @Binding var pendingZapURL: URL?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage(HomeVisibilityPreference.key) private var homeVisible = true
    @State private var zapLink: ZapLink?
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var messageActionSheet: MessageActionSheet?
    /// 開いているアプリのモーダル。閉じる操作（スワイプなど）のときだけ、サーバーの画面も消す。
    @State private var shownModalID: String?

    /// 受けた検証の要求があり、ほかのシートを開いていなければ、検証の画面を出す。
    private func presentPendingVerification() {
        let pending = workspace.e2ee?.verification?.entries.contains { $0.view.phase == .incoming } ?? false
        if pending, case .none = workspace.presentedSheet { workspace.presentedSheet = .verification }
    }

    /// アプリのモーダルが届いていて、ほかのシートを開いていなければ、モーダルを出す。
    private func presentPendingModal() {
        guard let modal = workspace.appSurfaces.modal, case .none = workspace.presentedSheet else { return }
        workspace.presentedSheet = .appModal(modal.id)
    }

    var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                TabletWorkspaceView(workspace: workspace, session: session, homeCovered: zapLink != nil)
            } else {
                compactTabs
            }
        }
        // 設定でホームを隠したら、開いていたホームから既定のタブへ移る。
        .onChange(of: horizontalSizeClass, initial: true) { _, sizeClass in
            workspace.compactNavigation = sizeClass != .regular
        }
        .onChange(of: homeVisible, initial: true) { _, visible in
            if !visible, workspace.profileTab == .home {
                // 設定の「ホームを表示」を切った画面のまま、チャンネルのタブへ移す。
                let settings = workspace.profileSettingsShown
                // チャンネルのタブに会話が積まれていると、一覧に重ねるプロフィールを出せないので一覧へ戻す。
                workspace.channelPath = []
                workspace.selectedTab = .channels
                workspace.profileTab = .channels
                workspace.profileSettingsShown = settings
            }
            if !visible, workspace.selectedTab == .home { workspace.selectedTab = .channels }
            workspace.inbox.setFederationEnabled(visible)
        }
        .onChange(of: pendingZapURL, initial: true) { _, incoming in
            guard let url = incoming else { return }
            pendingZapURL = nil
            guard let server = try? ConnectionSettings.secureURL(workspace.client.serverURL),
                  let link = ZapLink(url, server: server) else { return }
            zapLink = link
        }
        #if DEBUG
        .fullScreenCover(isPresented: $workspace.captureZapCatalog) {
            ZapCatalogView.capture(api: session.captureAPI, workspace: workspace)
                .allowsHitTesting(false)
        }
        #endif
        .fullScreenCover(item: $zapLink) { link in
            if let client = workspace.client as? NativeChatClient {
                ZapCatalogView(api: client.api, user: workspace.user, link: link, workspace: workspace)
            }
        }
        // 相手から検証の要求が届いたら、ほかのシートを開いていなければ、検証の画面を出す。
        .onChange(of: workspace.e2ee?.verification?.entries.filter { $0.view.phase == .incoming }.map(\.id) ?? []) { _, _ in
            presentPendingVerification()
        }
        // 別のシートを開いていて見送った検証の要求は、そのシートを閉じたときに出す。
        // 検証のシート自身を閉じたときは、同じ要求で開き直さない（応答するか、期限が切れるまで、要求は残る）。
        .onChange(of: workspace.presentedSheet?.id) { old, id in
            if id == nil, !AppSession.isUITesting { workspace.checkOmikuji() }
            if id == nil, old != "verification" { presentPendingVerification() }
            // 開いていたモーダルを、送信以外（閉じる・スワイプ）で閉じたときは、すぐ「閉じる途中」にして出し直さず、サーバーの画面も消す。
            if let shown = shownModalID, id != "app-modal-\(shown)" {
                shownModalID = nil
                workspace.appSurfaces.close(shown)
            }
            if id == nil { presentPendingModal() }
        }
        .onChange(of: workspace.appSurfaces.modal?.id) { _, _ in presentPendingModal() }
        // 開閉で一覧や会話が入れ替わっても、入力中のシートを破棄しない。
        .sheet(item: $workspace.presentedSheet, onDismiss: {
            let action = messageActionSheet
            messageActionSheet = nil
            action?.finish(in: workspace)
        }) { sheet in
            switch sheet {
            case .createChannel: CreateChannelView(workspace: workspace)
            case .createDirectMessage: PeopleView(workspace: workspace)
            case .draftDirectMessage(let content): PeopleView(workspace: workspace, draftContent: content)
            case .browseChannels: ChannelBrowser(workspace: workspace)
            case .encryption:
                if let e2ee = workspace.e2ee { EncryptionSetupView(e2ee: e2ee) }
            case .verification:
                if let verification = workspace.e2ee?.verification { VerificationSheet(workspace: workspace, verification: verification) }
            case .channelDetails(let channel): ChannelDetailsView(channel: channel, workspace: workspace)
            case .messageActions(let action):
                if let message = action.store.message(id: action.message.id) {
                    MessageActionsView(store: action.store, workspace: workspace, message: message,
                                       canOpenThread: action.canOpenThread) {
                        action.replyRequested = true
                        var transaction = Transaction()
                        transaction.disablesAnimations = true
                        withTransaction(transaction) { workspace.presentedSheet = nil }
                    }
                    .onAppear { messageActionSheet = action }
                }
            case .userStatus(let current, let baseRev):
                UserStatusEditor(workspace: workspace, current: current, baseRev: baseRev)
            case .appModal(let id):
                if let surface = workspace.appSurfaces.surfaces.first(where: { $0.id == id }) {
                    AppModalView(surface: surface, workspace: workspace, onDone: {
                        // 送信できたら、サーバーの画面は消えているので、手元だけで外して閉じる。
                        shownModalID = nil
                        workspace.appSurfaces.remove(id)
                        workspace.presentedSheet = nil
                    }, onClose: { workspace.presentedSheet = nil })
                    .onAppear { shownModalID = id }
                } else {
                    // 画面が期限切れなどで消えていたら、空のシートを残さず閉じる。
                    Color.clear.onAppear { workspace.presentedSheet = nil }
                }
            case .profile:
                if let profile = workspace.publicProfile {
                    ProfileEditor(profile: profile, workspace: workspace) { updated in
                        workspace.profileLoadRequest = nil
                        workspace.profileLoadError = nil
                        workspace.publicProfile = updated
                    }
                }
            case .omikuji(let presentation):
                OmikujiView(presentation: presentation)
            }
        }
        .fileImporter(isPresented: $workspace.showingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard let target = workspace.attachmentPickerTarget else { return }
            switch result {
            case .success(let urls):
                Task { await target.store.importFiles(urls, parentID: target.parentID) }
            case .failure(let error):
                target.store.sendErrors[target.store.draftKey(target.parentID)] = "ファイルを選択できませんでした。\(error.localizedDescription)"
            }
        }
        .photosPicker(isPresented: $workspace.showingPhotos, selection: $selectedPhotos,
                      maxSelectionCount: max(1, workspace.attachmentPickerTarget?.remainingCount ?? 1),
                      selectionBehavior: .ordered, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .onChange(of: selectedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            workspace.attachmentPickerTarget?.store.importPhotos(photos, parentID: workspace.attachmentPickerTarget?.parentID)
            selectedPhotos = []
        }
        .sheet(isPresented: Binding(get: { workspace.calls.showingCall }, set: { workspace.calls.showingCall = $0 })) {
            CallView(store: workspace.calls, workspace: workspace)
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { notification in
            if let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
               type == AVAudioSession.InterruptionType.began.rawValue,
               workspace.systemCalls?.isManagingCall != true { workspace.calls.finish() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active, workspace.systemCalls == nil { await workspace.calls.runInvitations() }
        }
        .modifier(ConversationSync(workspace: workspace))
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.calls.runActiveCalls() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.run() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.runPins() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.loadThemeTopics() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.channelNotifications.run() }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await workspace.inbox.run() }
        }
        // 前面のまま日付が変わったときも、元日のおみくじを判定し直す。
        .task(id: scenePhase) {
            guard scenePhase == .active, !AppSession.isUITesting else { return }
            while !Task.isCancelled {
                let now = Date()
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = .current
                let nextMidnight = calendar.nextDate(
                    after: now,
                    matching: DateComponents(hour: 0, minute: 0, second: 1),
                    matchingPolicy: .nextTime
                ) ?? now.addingTimeInterval(60)
                let seconds = max(1, nextMidnight.timeIntervalSince(now))
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                if Task.isCancelled { break }
                await MainActor.run { workspace.checkOmikuji() }
            }
        }
        // アプリの画面（モーダル・一時の返信）は、前面にいる間だけ取る。
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active {
                workspace.appSurfaces.resume()
                if !AppSession.isUITesting { workspace.checkOmikuji() }
            } else {
                workspace.appSurfaces.suspend()
            }
            // 停止中に切れたステータスを、復帰した時点で隠す。
            if phase == .active { workspace.refreshStatusClock() }
        }
        .modifier(PresenceLifecycle(workspace: workspace))
        .modifier(TimeZoneLifecycle(store: workspace.timeZone))
    }

    /// iPhone のタブ。Android と同じく ホーム・チャンネル（DM を含む）・検索・通知 の順に並べ、
    /// プロフィールは各タブの右上のアイコンから、そのタブの画面に重ねて開く。
    private var compactTabs: some View {
        TabView(selection: $workspace.selectedTab) {
            if homeVisible {
                Tab("ホーム", systemImage: "house.fill", value: WorkspaceTab.home) {
                    NavigationStack {
                        HomeView(store: workspace.home, workspace: workspace,
                                 // プロフィールを重ねている間は、裏のホームの購読と取得を止める。
                                 isActive: workspace.selectedTab == .home && workspace.profileTab != .home && scenePhase == .active,
                                 noticesCovered: zapLink != nil)
                            .modifier(profileEntry(.home))
                            .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
                    }
                }
            }
            Tab("チャンネル", systemImage: "number", value: WorkspaceTab.channels) {
                NavigationStack(path: $workspace.channelPath) {
                    ConversationDirectory(workspace: workspace, directMessages: false, includesDirectMessages: true)
                        .modifier(profileEntry(.channels))
                        .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
                        .navigationDestination(for: ChatRoute.self) { route in
                            ConversationDestination(workspace: workspace, route: route)
                        }
                }
            }
            Tab("検索", systemImage: "magnifyingglass", value: WorkspaceTab.search) {
                NavigationStack {
                    GlobalSearchContent(workspace: workspace, search: workspace.search) { item in
                        Task { _ = await workspace.openSearchResultInTab(item.destination) }
                    }
                    .navigationTitle("検索")
                    .navigationBarTitleDisplayMode(.inline)
                    .modifier(profileEntry(.search))
                    .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
                }
            }
            Tab("通知", systemImage: "bell.fill", value: WorkspaceTab.notifications) {
                NavigationStack {
                    InboxView(store: workspace.inbox, workspace: workspace,
                              isActive: workspace.selectedTab == .notifications && workspace.profileTab != .notifications
                                  && !workspace.omikujiPresented && scenePhase == .active,
                              openChat: workspace.openInboxMessage)
                        .modifier(profileEntry(.notifications))
                        .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
                }
            }
            .badge(workspace.inbox.unreadCount)
        }
    }

    private func profileEntry(_ tab: WorkspaceTab) -> CompactProfileEntry {
        CompactProfileEntry(workspace: workspace, session: session, tab: tab)
    }
}

/// 在席の送信・照会と本人の設定の読み込みを、シーンの状態・回線・操作に合わせる。
/// 本体の長い修飾子の連なりから分け、型の推論を小さく保つ。
private struct PresenceLifecycle: ViewModifier {
    let workspace: WorkspaceStore
    @Environment(\.scenePhase) private var scenePhase
    /// このウィンドウ（シーン）の識別子。iPad の複数のウィンドウは同じ在席の共有処理を使うので、前面かどうかをウィンドウごとに渡す。
    @State private var scene = UUID()

    private var presence: PresenceStore { workspace.presence }

    func body(content: Content) -> some View {
        content
            // 相手の在席の照会は前面にいる間だけ続ける。起動後とバックグラウンドからの復帰だけを操作として在席を送る。
            .onChange(of: scenePhase, initial: true) { (_: ScenePhase, phase: ScenePhase) in
                sceneChanged(phase)
            }
            // アカウント切替で画面を保ったまま別のアカウントの処理に替わったら、そちらにも前面かを渡す。
            .onChange(of: ObjectIdentifier(workspace)) { (_: ObjectIdentifier, _: ObjectIdentifier) in
                sceneChanged(scenePhase)
            }
            // このウィンドウの画面が閉じたら、前面のウィンドウの数から外す。
            .onDisappear { presence.sceneEnded(scene) }
            // 回線のない間は在席の送信と照会を止め、戻ったら読み直す。アカウントが替わったら、新しい方へ渡し直す。
            .task(id: ObjectIdentifier(workspace)) { await watchConnection() }
            // 本人のプロフィール（在席・手動の離席・通知の一時停止・タイムゾーン）は、セッションの開始時（アカウントの切替を含む）に 1 回だけ読む。
            .task(id: ObjectIdentifier(workspace)) { await workspace.loadOwnProfile() }
            // 画面に触れた操作と文字の入力を、在席の最終操作として記録する（入力の内容は送らない）。
            .background { PresenceActivityProbe(presence: presence).allowsHitTesting(false) }
            .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidChangeNotification)) { (_: Notification) in
                presence.recordActivity()
            }
            .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidChangeNotification)) { (_: Notification) in
                presence.recordActivity()
            }
            // ロックを解いて前面へ戻っただけなら、開いた操作に数えない（ロックの前に前面にあった zoo へ戻っただけ）。
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { (_: Notification) in
                presence.deviceUnlocked()
            }
            .onReceive(NotificationCenter.default.publisher(for: UIScene.didDisconnectNotification)) { (notification: Notification) in
                sceneDisconnected(notification)
            }
    }

    private func sceneChanged(_ phase: ScenePhase) {
        let active: Bool = phase == .active
        let background: Bool = phase == .background
        presence.sceneChanged(active: active, background: background, scene: scene)
    }

    private func watchConnection() async {
        for await online in ConnectionMonitor.updates() { workspace.connectionChanged(online: online) }
    }

    /// ほかのウィンドウ（シーン）が残っていれば送信を続け、最後のシーンが切れたときだけ止める。
    private func sceneDisconnected(_ notification: Notification) {
        let disconnected: UIScene? = notification.object as? UIScene
        let scenes: Set<UIScene> = UIApplication.shared.connectedScenes
        var remaining = false
        for scene in scenes where scene !== disconnected && scene is UIWindowScene {
            remaining = true
            break
        }
        if !remaining { presence.sceneDisconnected() }
    }
}

/// iPhone で、各タブの右上に置くプロフィールの入口。押すと、そのタブの画面にプロフィールを重ねる。
private struct CompactProfileEntry: ViewModifier {
    let workspace: WorkspaceStore
    let session: AppSession
    let tab: WorkspaceTab

    private var me: Person { workspace.people[workspace.user.id] ?? workspace.user }

    func body(content: Content) -> some View {
        content
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if !AppSession.isUITesting, workspace.omikujiYear != nil {
                        Button { workspace.openOmikuji() } label: {
                            Image(systemName: "sparkles")
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("おみくじを見る")
                        .accessibilityIdentifier("workspace-omikuji")
                    }
                    Button { workspace.profileTab = tab } label: {
                        PresenceAvatar(person: me, workspace: workspace, dimension: 30)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("プロフィール")
                    .accessibilityValue(workspace.presence.own.shown?.label ?? "")
                    .accessibilityIdentifier("workspace-profile")
                }
            }
            .navigationDestination(isPresented: Binding(get: { workspace.profileTab == tab },
                                                        set: { if !$0, workspace.profileTab == tab { workspace.profileTab = nil } })) {
                ProfileView(workspace: workspace, session: session, owner: tab)
                    .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
            }
    }
}
