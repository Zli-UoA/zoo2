import SwiftUI

/// メンバー詳細の現地時刻（「日本標準時 14:05（Asia/Tokyo、UTC+09:00）」）。未設定なら出さない。読むまでは読み込み中を、
/// 失敗したら再読み込みを示す。
struct MemberLocalTimeSection: View {
    let load: WorkspaceStore.MemberTimeZoneLoad
    let retry: () -> Void

    var body: some View {
        switch load {
        case .known(let zone?):
            Section("現地時刻") { LocalTimeLabel(zone: zone) }
        case .known(nil):
            EmptyView()
        case .loading:
            Section("現地時刻") { ProgressView("読み込み中…").accessibilityIdentifier("member-local-time-loading") }
        case .failed:
            Section("現地時刻") {
                Text("現地時刻を読み込めませんでした。").foregroundStyle(.secondary)
                Button("再読み込み", action: retry).accessibilityIdentifier("member-local-time-retry")
            }
        }
    }
}

/// 相手の現地時刻。表示している間だけ分の境目で描き直し、夏時間の切り替えも反映する。
private struct LocalTimeLabel: View {
    let zone: String

    var body: some View {
        TimelineView(.everyMinute) { context in
            Label(text(at: context.date), systemImage: "globe")
                .monospacedDigit()
                .textSelection(.enabled)
                .accessibilityIdentifier("member-local-time")
        }
    }

    /// 端末が解釈できない名前は、識別子だけを示す。
    private func text(at date: Date) -> String {
        LocalTimeText(now: date, zone: zone)?.text ?? zone
    }
}

/// 設定の「アカウントとプロフィール」のタイムゾーン。本人のプロフィールを読めていない間は読み込み中を、最後の取得が
/// 失敗したら失敗と再読み込みを示す（サーバーに値がないのとは分ける）。タイムゾーンを返さない旧サーバーでは出さない。
struct TimeZoneSettingsSection: View {
    let store: TimeZoneStore
    /// 本人のプロフィールを読み直す。
    let retry: () -> Void

    var body: some View {
        switch store.readState {
        case .loading:
            Section("アカウントとプロフィール") {
                ProgressView("タイムゾーンを読み込み中…").accessibilityIdentifier("time-zone-loading")
            }
        case .failed:
            Section("アカウントとプロフィール") {
                Text("タイムゾーンを読み込めませんでした。").foregroundStyle(.secondary)
                Button("再読み込み", action: retry).accessibilityIdentifier("time-zone-retry")
            }
        case .unsupported:
            EmptyView()
        case .known:
            if let setting = store.setting { section(setting) }
        }
    }

    private func section(_ setting: OwnTimeZone) -> some View {
        Group {
            Section {
                automaticToggle(setting)
                if setting.automatic {
                    LabeledContent("タイムゾーン", value: store.detected)
                        .accessibilityIdentifier("time-zone-detected")
                } else {
                    picker(setting)
                }
                if let error = store.error {
                    Text(error).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("time-zone-error")
                }
            } header: {
                Text("アカウントとプロフィール")
            } footer: {
                Text("アカウントの設定です。\(UserTimeZoneText.publicNotice)")
            }
        }
    }

    private func automaticToggle(_ setting: OwnTimeZone) -> some View {
        Toggle("自動で設定する", isOn: Binding(get: { setting.automatic }, set: { store.setAutomatic($0) }))
            .disabled(store.saving)
            .accessibilityIdentifier("time-zone-automatic")
    }

    /// 手動の間の選択。今の値（未設定なら端末の値）から始める。
    private func picker(_ setting: OwnTimeZone) -> some View {
        let current = setting.name ?? store.detected
        return NavigationLink {
            TimeZonePicker(selection: current) { store.choose($0) }
        } label: {
            LabeledContent("タイムゾーン", value: current)
        }
        .disabled(store.saving)
        .accessibilityIdentifier("time-zone-picker")
    }
}

/// タイムゾーンの選択肢（端末の tzdb の IANA 名）。選んだら戻る。
private struct TimeZonePicker: View {
    let selection: String
    let choose: (String) -> Void
    @State private var query = ""
    @Environment(\.dismiss) private var dismiss

    /// 今の値と UTC を先頭に置く（Web と同じ並び）。
    private var names: [String] {
        var seen = Set<String>()
        let all = ([selection, "UTC"] + TimeZone.knownTimeZoneIdentifiers).filter { seen.insert($0).inserted }
        guard !query.isEmpty else { return all }
        return all.filter { $0.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        List(names, id: \.self) { name in
            Button { pick(name) } label: { row(name) }
        }
        .searchable(text: $query, prompt: "タイムゾーンを検索")
        .navigationTitle("タイムゾーン")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ name: String) -> some View {
        HStack {
            Text(name).foregroundStyle(.primary)
            Spacer()
            if name == selection { Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityLabel("選択中") }
        }
        .contentShape(Rectangle())
    }

    private func pick(_ name: String) {
        choose(name)
        dismiss()
    }
}

/// 端末のタイムゾーンの検出を、シーンの状態とシステムの変更通知に合わせる。最初の自動の設定では、全員に公開されることを伝える。
struct TimeZoneLifecycle: ViewModifier {
    let store: TimeZoneStore
    @Environment(\.scenePhase) private var scenePhase
    /// このウィンドウ（シーン）の識別子。iPad の複数のウィンドウは同じ処理を使うので、前面かどうかをウィンドウごとに渡す。
    @State private var scene = UUID()

    func body(content: Content) -> some View {
        content
            .onChange(of: scenePhase, initial: true) { (_: ScenePhase, phase: ScenePhase) in
                store.sceneChanged(active: phase == .active, scene: scene)
            }
            // アカウント切替で画面を保ったまま別のアカウントの処理に替わったら、そちらにも前面かを渡す。
            .onChange(of: ObjectIdentifier(store)) { (_: ObjectIdentifier, _: ObjectIdentifier) in
                store.sceneChanged(active: scenePhase == .active, scene: scene)
            }
            // このウィンドウの画面が閉じたら、前面のウィンドウの数から外す。
            .onDisappear { store.sceneEnded(scene) }
            .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { (_: Notification) in
                store.deviceZoneChanged()
            }
            .alert("タイムゾーンを設定しました", isPresented: noticeShown) {
                Button("OK") { store.notice = nil }
            } message: {
                Text(store.notice ?? "")
            }
    }

    private var noticeShown: Binding<Bool> {
        Binding(get: { store.notice != nil }, set: { if !$0 { store.notice = nil } })
    }
}
