import SwiftUI

enum AppearancePreference: String {
    static let key = "zoo.appearance"
    case system, light, dark

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}


struct ProfileView: View {
    let workspace: WorkspaceStore
    let session: AppSession
    /// このプロフィールを開いたタブ（iPhone）。iPad は `nil`。設定の表示は、今のプロフィールの持ち主だけが読み書きする。
    var owner: WorkspaceTab? = nil
    @State private var showZap = false
    /// 公開プロフィールは ActivityPub の機能なので、「ホームを表示」がオフなら出さない。
    @AppStorage(HomeVisibilityPreference.key) private var homeVisible = true

    private var profile: PublicProfile? { workspace.publicProfile }
    private var loadError: String? { workspace.profileLoadError }

    private var user: Person { workspace.people[workspace.user.id] ?? workspace.user }
    private var server: URL? { try? ConnectionSettings.secureURL(workspace.client.serverURL) }
    /// 本人のステータス（期限切れは `nil`）。名簿の本人の行から読む。
    private var ownStatus: UserStatus? { user.status(at: workspace.statusNow) }

    /// 本人のステータスの行。本人の値が分かってから出し、押すとその時点の値と版で編集を開く。
    private var statusRow: some View {
        Button { workspace.openStatusEditor(current: ownStatus) } label: {
            HStack(spacing: AppDesign.spacing) {
                if let emoji = ownStatus?.emoji, !emoji.isEmpty {
                    StatusEmojiView(emoji: emoji, workspace: workspace)
                } else {
                    Image(systemName: "face.smiling").foregroundStyle(.secondary).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    if let status = ownStatus, !status.text.isEmpty {
                        Text(status.text).foregroundStyle(.primary).lineLimit(2)
                    } else {
                        Text("ステータスを更新する").foregroundStyle(.secondary)
                    }
                    if let date = ownStatus?.expiresAt {
                        Text(UserStatusFormat.until(date, now: workspace.statusNow)).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .accessibilityIdentifier("profile-status")
    }

    var body: some View {
        AppForm {
            Section {
                HStack(spacing: 12) {
                    PresenceAvatar(person: user, workspace: workspace, dimension: 56)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(user.name).font(.title2.bold())
                        Text("@\(user.user_name)").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 4)
                if let url = workspace.client.accountProfileURL {
                    Link("名前・アイコンを編集", destination: url)
                        .tint(AppDesign.externalLink)
                }
            }
            Section("ステータス") {
                // 本人の値が分かるまで編集を開かない（分からないまま開くと、空欄の保存で設定済みの値を消してしまう）。
                switch workspace.ownStatusLoad {
                case .known: statusRow
                case .loading:
                    ProgressView("読み込み中…").frame(maxWidth: .infinity)
                        .accessibilityIdentifier("profile-status-loading")
                case .failed:
                    Text("ステータスを読み込めませんでした。").foregroundStyle(.red)
                    Button("再読み込み") { Task { await workspace.retryOwnStatus() } }
                        .accessibilityIdentifier("profile-status-retry")
                }
            }
            OwnPresenceSection(workspace: workspace)
            if homeVisible {
            Section("公開プロフィール") {
                if let profile {
                    LabeledContent("表示名", value: profile.name)
                    if !profile.summary.isEmpty { Text(profile.summary).textSelection(.enabled) }
                    Button("公開プロフィールを編集") { workspace.presentedSheet = .profile }
                        .accessibilityIdentifier("profile-edit")
                } else if loadError == nil {
                    ProgressView("読み込み中…").frame(maxWidth: .infinity)
                }
                if let loadError {
                    Text(loadError).foregroundStyle(.red)
                }
                if let server {
                    Link("公開ページを見る", destination: server.appending(path: "public/users").appending(component: user.id))
                        .tint(AppDesign.externalLink)
                }
            }
            }
            Section {
                if workspace.client is NativeChatClient {
                    Button { showZap = true } label: {
                        Label("ZAP", systemImage: "square.grid.2x2")
                    }
                    .accessibilityIdentifier("workspace-zap")
                }
                // どのタブの画面の上でも開けるよう、値ではなく表示の状態で遷移する（iPhone ではプロフィールを各タブに重ねる）。
                Button { workspace.profileSettingsShown = true } label: {
                    HStack {
                        Label("設定", systemImage: "gearshape").foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("workspace-settings")
            }
        }
        .navigationTitle("プロフィール")
        .navigationBarTitleDisplayMode(.large)
        // 画面幅やタブの切り替えで別のプロフィールへ設定の表示を引き継いだとき、閉じていく側が上書きしないようにする。
        .navigationDestination(isPresented: Binding(get: { workspace.profileTab == owner && workspace.profileSettingsShown },
                                                    set: { if workspace.profileTab == owner { workspace.profileSettingsShown = $0 } })) {
            settingsDestination.safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
        }
        .task { await workspace.loadStatusEmojis() }
        // 共有ユーザーに本人がいない（所属 0 件など）ときだけ、本人のプロフィールからステータスを読む。
        .task(id: workspace.ownRowMissing) { await workspace.loadOwnStatusIfMissing() }
        #if DEBUG
        // 本人の値（保存済みのステータス）が分かってから開く。
        .task(id: workspace.ownStatusLoad) {
            guard workspace.captureStatusEditor, workspace.ownStatusLoad == .known else { return }
            workspace.captureStatusEditor = false
            workspace.openStatusEditor(current: ownStatus)
        }
        #endif
        .fullScreenCover(isPresented: $showZap) {
            if let client = workspace.client as? NativeChatClient { ZapCatalogView(api: client.api, user: user, workspace: workspace) }
        }
        .task(id: homeVisible) { if homeVisible { await load() } }
        .refreshable { if homeVisible { await load() } }
    }

    @ViewBuilder
    private var settingsDestination: some View {
        #if DEBUG
        if workspace.captureNotificationKeywords {
            NotificationKeywordsView(settings: workspace.notificationKeywords)
        } else {
            ProfileSettingsView(session: session, webSettings: server?.appending(path: "settings"))
        }
        #else
        ProfileSettingsView(session: session, webSettings: server?.appending(path: "settings"))
        #endif
    }

    private func load() async {
        let request = UUID()
        workspace.profileLoadRequest = request
        workspace.profileLoadError = nil
        do {
            let value = try await workspace.client.publicProfile()
            guard workspace.profileLoadRequest == request, !Task.isCancelled else { return }
            workspace.publicProfile = value
        } catch {
            guard workspace.profileLoadRequest == request, !Task.isCancelled else { return }
            if case ZooError.expiredSession = error { workspace.report(error) }
            else { workspace.profileLoadError = "公開プロフィールを読み込めませんでした。" }
        }
    }
}

struct ProfileEditor: View {
    let workspace: WorkspaceStore
    let saved: (PublicProfile) -> Void
    @State private var draft: PublicProfile
    @State private var saving = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(profile: PublicProfile, workspace: WorkspaceStore, saved: @escaping (PublicProfile) -> Void) {
        self.workspace = workspace
        self.saved = saved
        _draft = State(initialValue: profile)
    }

    var body: some View {
        NavigationStack {
            AppForm {
                Section {
                    TextField("表示名", text: $draft.display_name, prompt: Text(draft.default_display_name))
                        .accessibilityIdentifier("profile-name")
                } header: { Text("公開する表示名") } footer: {
                    Text("100文字以内。空欄にするとチャットの表示名を使用します。")
                }
                Section {
                    TextField("自己紹介", text: $draft.summary, axis: .vertical)
                        .lineLimit(3...10).accessibilityIdentifier("profile-summary")
                } header: { Text("自己紹介") } footer: { Text("1,000文字以内。") }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .disabled(saving)
            .navigationTitle("公開プロフィールを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    AppCloseButton { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { saving = true }
                        .disabled(!draft.canSave || saving)
                        .accessibilityIdentifier("profile-save")
                }
            }
            .interactiveDismissDisabled(saving)
            .task(id: saving) {
                guard saving else { return }
                do {
                    let value = try await workspace.client.updatePublicProfile(name: draft.display_name, summary: draft.summary)
                    try Task.checkCancellation()
                    saved(value)
                    dismiss()
                } catch {
                    guard !Task.isCancelled else { return }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                    else { self.error = "保存できませんでした。もう一度お試しください。" }
                }
                saving = false
            }
        }
    }
}

private struct ProfileSettingsView: View {
    let session: AppSession
    @State private var showZap = false
    let webSettings: URL?
    @State private var confirmingLogout = false
    @State private var enabling = false
    /// この設定画面を開いて、本人のプロフィールを読み直したか（選択の画面から戻ったときは読まない）。
    @State private var ownProfileReread = false
    @AppStorage(AppearancePreference.key) private var appearance = AppearancePreference.system
    @AppStorage(HomeVisibilityPreference.key) private var homeVisible = true

    var body: some View {
        AppForm {
            Section {
                Picker("テーマ", selection: $appearance) {
                    Text("システムに合わせる").tag(AppearancePreference.system)
                    Text("ライト").tag(AppearancePreference.light)
                    Text("ダーク").tag(AppearancePreference.dark)
                }
                Toggle("ホームを表示", isOn: $homeVisible)
                    .accessibilityIdentifier("home-visible-toggle")
            } header: {
                Text("表示")
            } footer: {
                Text("オフにすると、ホームのタブと、連合の通知・公開プロフィールなど ActivityPub の表示を隠します。この端末だけの設定です。")
            }
            if let workspace = session.workspace, workspace.calls.channel == nil,
               workspace.calls.invitations.isEmpty, workspace.systemCalls?.isManagingCall != true {
                MicrophoneTestSection(workspace: workspace).id(workspace.user.id)
            }
            if let workspace = session.workspace {
                Section("通知") {
                    NavigationLink {
                        NotificationKeywordsView(settings: workspace.notificationKeywords)
                    } label: {
                        Label("キーワード通知", systemImage: "magnifyingglass")
                    }
                    .accessibilityIdentifier("notification-keywords")
                }
            }
            Section("プッシュ通知") {
                Text(session.notifications.status)
                if session.notifications.enabled {
                    if session.notifications.canSendTest {
                        Button("テスト通知を送る") { Task { await session.notifications.sendTest() } }
                            .disabled(session.notifications.sendingTest)
                            .accessibilityIdentifier("send-test-push")
                    }
                    if let result = session.notifications.testStatus { Text(result) }
                    if session.notifications.registrationFailed {
                        Button("通知の登録を再試行") { enabling = true }.disabled(enabling)
                    }
                    Button("通知を無効にする") { session.notifications.disable() }
                } else {
                    Button("通知を有効にする") { enabling = true }.disabled(enabling)
                }
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                    Link("iOSの通知設定を開く", destination: url)
                        .tint(AppDesign.externalLink)
                }
            }
            if let e2ee = session.workspace?.e2ee, e2ee.status == .unlocked {
                Section("暗号化") {
                    if let keySlots = e2ee.keySlots {
                        NavigationLink("パスキーとリカバリーキー") { KeySlotsView(e2ee: e2ee, slots: keySlots) }
                            .accessibilityIdentifier("encryption-key-slots")
                    }
                    NavigationLink("端末") { OwnDevicesView(e2ee: e2ee) }
                        .accessibilityIdentifier("encryption-devices")
                    if let verification = e2ee.verification, let workspace = session.workspace {
                        NavigationLink("ユーザーの検証") { VerifyUsersView(workspace: workspace, verification: verification) }
                            .accessibilityIdentifier("encryption-verify-users")
                    }
                }
            }
            SiriSettingsSection(workspace: session.workspace)
            // タイムゾーンは全員に公開するアカウントの設定。ステータスの編集や本人メニューには置かない。
            if let workspace = session.workspace {
                TimeZoneSettingsSection(store: workspace.timeZone) { workspace.reloadOwnProfileForSettings() }
            }
            if let webSettings {
                Section {
                    Link("Web版の設定を開く", destination: webSettings)
                        .tint(AppDesign.externalLink)
                }
            }
            Section {
                if let error = session.error { Text(error).foregroundStyle(.red) }
                Button("ログアウト", role: .destructive) { confirmingLogout = true }
                    .accessibilityIdentifier("logout")
                    .confirmationDialog("ログアウトしますか？", isPresented: $confirmingLogout, titleVisibility: .visible) {
                        Button("ログアウト", role: .destructive) { Task { await session.beginLogout() } }
                        Button("キャンセル", role: .cancel) {}
                    } message: { Text("この端末のログイン情報と下書きを削除します。") }
                    .alert("暗号鍵をバックアップできていません", isPresented: Binding(get: { session.logoutPrompt != nil }, set: { _ in })) {
                        Button("ログアウトする", role: .destructive) { Task { await session.confirmLogout() } }
                        Button("キャンセル", role: .cancel) { session.cancelLogout() }
                    } message: {
                        if let count = session.logoutPrompt?.unbackedSessions {
                            Text("まだバックアップに送れていない暗号鍵が \(count) 件あります。ログアウトすると、これらのメッセージを別の端末で読めなくなります。")
                        } else {
                            Text("暗号鍵のバックアップの状況を確かめられませんでした。ログアウトすると、まだ送れていない鍵のメッセージを別の端末で読めなくなる場合があります。")
                        }
                    }
            }
        }
        .navigationTitle("設定")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: enabling) {
            if enabling { await session.notifications.enable(); enabling = false }
        }
        .onAppear(perform: rereadOwnProfileOnce)
    }

    /// 別の端末でのタイムゾーンだけの変更は版を進めず名簿では分からないので、開いたときに本人のプロフィールを 1 回読む。
    private func rereadOwnProfileOnce() {
        guard !ownProfileReread, let workspace = session.workspace else { return }
        ownProfileReread = true
        workspace.reloadOwnProfileForSettings()
    }
}

/// マイク入力のピークだけを表示し、録音や送信はしない。
private struct MicrophoneTestSection: View {
    let workspace: WorkspaceStore
    @Environment(\.scenePhase) private var scenePhase
    private var test: CallMicrophoneTest { workspace.calls.microphoneTest }

    var body: some View {
        Section("通話") {
            Button(test.running ? "テストを終了" : "マイクをテスト") {
                if test.running {
                    test.stop()
                } else if scenePhase == .active, workspace.calls.channel == nil,
                          workspace.calls.invitations.isEmpty, workspace.systemCalls?.isManagingCall != true {
                    test.start()
                }
            }
            if test.running { ProgressView("マイクの入力レベル", value: test.level, total: 1) }
            if let failure = test.failure { Text(failure).foregroundStyle(.secondary) }
        }
        .onDisappear { test.stop() }
        .onChange(of: scenePhase) { _, phase in if phase == .background { test.stop() } }
    }
}
