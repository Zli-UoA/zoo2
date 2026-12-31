import SwiftUI
import ZooCore

typealias AppearancePreference = ZooCore.AppearancePreference

extension AppearancePreference {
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
    /// 公開プロフィールは ActivityPub の機能なので、「ホームを表示」がオフなら出さない。
    @AppStorage(HomeVisibilityPreference.key) private var homeVisible = true

    private var profile: PublicProfile? { workspace.profile.state.profile }
    private var loadError: String? { workspace.profile.state.loadError }

    private var user: Person { workspace.people[workspace.user.id] ?? workspace.user }
    private var server: URL? { try? ConnectionSettings.secureURL(workspace.client.serverURL) }

    var body: some View {
        AppForm {
            Section {
                HStack(spacing: 12) {
                    AvatarView(name: user.name, url: user.avatarURL, dimension: 56)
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
            if homeVisible {
            Section("公開プロフィール") {
                if let profile {
                    LabeledContent("表示名", value: profile.name)
                    if !profile.summary.isEmpty { Text(profile.summary).textSelection(.enabled) }
                    Button("公開プロフィールを編集") {
                        workspace.profile.send(action: .edit)
                        workspace.presentedSheet = .profile
                    }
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
                    Button { workspace.profile.send(action: .showCatalog(true)) } label: {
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
        .fullScreenCover(isPresented: Binding(
            get: { workspace.profile.state.showingCatalog },
            set: { workspace.profile.send(action: .showCatalog($0)) }
        )) {
            if let client = workspace.client as? NativeChatClient { ZapCatalogView(api: client.api, user: user, workspace: workspace) }
        }
        .task(id: homeVisible) { if homeVisible { await workspace.profile.load() } }
        .refreshable { if homeVisible { await workspace.profile.load() } }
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
}

struct ProfileEditor: View {
    let store: ProfileStore
    @Environment(\.dismiss) private var dismiss
    private var saving: Bool { store.state.saving }

    var body: some View {
        NavigationStack {
            AppForm {
                Section {
                    TextField("表示名", text: Binding(
                        get: { store.state.draft?.display_name ?? "" },
                        set: { store.send(action: .setName($0)) }
                    ), prompt: Text(store.state.draft?.default_display_name ?? ""))
                        .accessibilityIdentifier("profile-name")
                } header: { Text("公開する表示名") } footer: {
                    Text("100文字以内。空欄にするとチャットの表示名を使用します。")
                }
                Section {
                    TextField("自己紹介", text: Binding(
                        get: { store.state.draft?.summary ?? "" },
                        set: { store.send(action: .setSummary($0)) }
                    ), axis: .vertical)
                        .lineLimit(3...10).accessibilityIdentifier("profile-summary")
                } header: { Text("自己紹介") } footer: { Text("1,000文字以内。") }
                if let error = store.state.saveError { Text(error).foregroundStyle(.red) }
            }
            .disabled(saving)
            .navigationTitle("公開プロフィールを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    AppCloseButton { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { store.send(action: .save) }
                        .disabled(store.state.draft?.canSave != true || saving)
                        .accessibilityIdentifier("profile-save")
                }
            }
            .interactiveDismissDisabled(saving)
            .onChange(of: store.state.draft == nil) { _, finished in
                if finished { dismiss() }
            }
        }
    }
}

private struct ProfileSettingsView: View {
    let session: AppSession
    let webSettings: URL?
    @State private var confirmingLogout = false
    private var settings: SettingsStore { session.settings }
    private var push: SettingsStore.State { settings.state }

    var body: some View {
        AppForm {
            Section {
                Picker("テーマ", selection: Binding(
                    get: { settings.state.appearance },
                    set: { settings.send(action: .setAppearance($0)) }
                )) {
                    Text("システムに合わせる").tag(AppearancePreference.system)
                    Text("ライト").tag(AppearancePreference.light)
                    Text("ダーク").tag(AppearancePreference.dark)
                }
                Toggle("ホームを表示", isOn: Binding(
                    get: { settings.state.homeVisible },
                    set: { settings.send(action: .setHomeVisible($0)) }
                ))
                    .accessibilityIdentifier("home-visible-toggle")
            } header: {
                Text("表示")
            } footer: {
                Text("オフにすると、ホームのタブと、連合の通知・公開プロフィールなど ActivityPub の表示を隠します。この端末だけの設定です。")
            }
            if let workspace = session.workspace, workspace.calls.channel == nil,
               workspace.calls.invitations.isEmpty, workspace.systemCalls?.isManagingCall != true {
                MicrophoneTestSection(settings: settings, workspace: workspace).id(workspace.user.id)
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
                Text(push.status)
                if push.enabled {
                    if push.canSendTest {
                        Button("テスト通知を送る") { settings.send(action: .testPush) }
                            .disabled(push.sendingTest)
                            .accessibilityIdentifier("send-test-push")
                    }
                    if let result = push.testStatus { Text(result) }
                    if push.registrationFailed {
                        Button("通知の登録を再試行") { settings.send(action: .enablePush) }.disabled(push.enabling)
                    }
                    Button("通知を無効にする") { settings.send(action: .disablePush) }
                } else {
                    Button("通知を有効にする") { settings.send(action: .enablePush) }.disabled(push.enabling)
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
            SiriSettingsSection(workspace: session.workspace, settings: settings)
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
    }
}

/// マイク入力のピークだけを表示し、録音や送信はしない。
private struct MicrophoneTestSection: View {
    let settings: SettingsStore
    let workspace: WorkspaceStore
    @Environment(\.scenePhase) private var scenePhase
    private var test: CallMicrophoneTest { workspace.calls.microphoneTest }

    var body: some View {
        Section("通話") {
            Button(test.running ? "テストを終了" : "マイクをテスト") {
                if test.running {
                    settings.send(action: .stopMicrophone)
                } else if scenePhase == .active {
                    settings.send(action: .startMicrophone)
                }
            }
            if test.running { ProgressView("マイクの入力レベル", value: test.level, total: 1) }
            if let failure = test.failure { Text(failure).foregroundStyle(.secondary) }
        }
        .onDisappear { settings.send(action: .stopMicrophone) }
        .onChange(of: scenePhase) { _, phase in if phase == .background { settings.send(action: .stopMicrophone) } }
    }
}
