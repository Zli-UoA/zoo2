import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// アバターの右下に重ねる在席のランプ。アクティブは緑の丸、離席は灰色の輪。読み上げでは状態名を伝える。
struct PresenceLamp: View {
    let presence: Presence
    /// 重ねるアバターの大きさ。ランプの大きさをそろえる。
    var avatar: CGFloat = AvatarView.size

    var body: some View {
        let size = max(8, (avatar * 0.3).rounded())
        let line = max(1.5, (size * 0.22).rounded())
        Group {
            switch presence {
            case .active: Circle().fill(AppDesign.presenceActive)
            case .away: Circle().strokeBorder(AppDesign.presenceAway, lineWidth: line)
            }
        }
        .frame(width: size, height: size)
        // アバターとの境目に背景色の縁を付ける。
        .padding(max(1, line * 0.75))
        .background(Circle().fill(.background))
        .accessibilityElement()
        .accessibilityLabel(presence.label)
    }
}

/// 在席のランプ付きのアバター。相手は表示している間だけ、共有の照会の対象にする（自分は本人の値を使う）。
struct PresenceAvatar: View {
    let person: Person
    let workspace: WorkspaceStore
    /// 相手と共有するチャンネル（ゲストの照会で使う）。
    var channelID: String? = nil
    var dimension: CGFloat = AvatarView.size

    var body: some View {
        AvatarView(name: person.name, url: person.avatarURL, dimension: dimension)
            .overlay(alignment: .bottomTrailing) {
                if let presence = workspace.presence.presence(of: person.id) {
                    PresenceLamp(presence: presence, avatar: dimension)
                        .offset(x: 2, y: 2)
                        .accessibilityIdentifier("presence-\(person.id)")
                }
            }
            .modifier(PresenceTargetModifier(store: workspace.presence, target: PresenceTarget(userID: person.id, channelID: channelID)))
    }
}

/// 表示している間だけ、相手を在席の照会の対象にする。
private struct PresenceTargetModifier: ViewModifier {
    let store: PresenceStore
    let target: PresenceTarget

    func body(content: Content) -> some View {
        content.task(id: target) {
            store.retain(target.userID, channelID: target.channelID)
            // 表示している間は待ち、消えたら（取り消されたら）対象から外す。
            while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
            store.release(target.userID, channelID: target.channelID)
        }
    }
}

/// 本人メニューのうち、ログイン状態（手動の離席・アクティブへの切替）と通知の一時停止。プロフィールのステータスの下に置く。
struct OwnPresenceSection: View {
    let workspace: WorkspaceStore
    @State private var message = OperationMessage()
    /// 通知のメニューを開いた時点の設定の版。開いている間に別の端末の変更を読み直しても、選んだ操作はこの版を送る（違えば 409）。
    @State private var menuShown: PresenceStore.ShownSettings?

    private var store: PresenceStore { workspace.presence }

    var body: some View {
        let own: OwnPresence = store.own
        Section {
            awayToggle(own)
            notificationsMenu(own)
            if let message = message.text {
                Text(message).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("presence-error")
            }
            // 最初の取得だけでなく、名簿の新しい版による読み直しに失敗したときも（表示が古いかもしれない）読み直せるようにする。
            if workspace.ownProfileFailed {
                Button("再読み込み") { reload() }
                    .accessibilityIdentifier("presence-reload")
            }
        } header: {
            Text("ログイン状態と通知")
        } footer: {
            Text("離席中にすると、アクティブに戻すまですべての端末で離席中と表示されます。通知を一時停止しても、ログイン状態とステータスは変わりません。")
        }
    }

    /// 手動の離席と「アクティブに変更」の切替。
    private func awayToggle(_ own: OwnPresence) -> some View {
        // ボタンが今示している設定の版（表示が変わると描き直すので、押したときの表示と同じ版）。
        let shown = store.shownSettings()
        return Button { toggleAway(own.manualAway, shown: shown) } label: {
            HStack {
                if own.manualAway == true {
                    Text("**アクティブ**に変更")
                } else {
                    Text("ログイン状態を**離席中**に変更")
                }
                Spacer()
                if store.saving { ProgressView() }
            }
        }
        .disabled(!own.profileKnown || store.saving)
        .accessibilityIdentifier("presence-toggle")
        // 開いたときに本人の設定を読めていない、最後の読み直しに失敗していた、または名簿に本人の行がないなら、読み直す（取得中なら、その取得を待つ）。
        .task { await loadIfStale() }
    }

    /// 通知の一時停止の期間と再開を選ぶメニュー。
    private func notificationsMenu(_ own: OwnPresence) -> some View {
        let notifications: NotificationState = own.notifications
        let pausedUntil: Date? = notifications.pausedUntil
        let rendered = store.shownSettings()
        return Menu {
            Section("次の期間、通知を一時停止") {
                ForEach(NotificationPause.allCases) { (pause: NotificationPause) in
                    Button(pause.label) { change(pause, shown: menuShown ?? rendered) }
                        .accessibilityIdentifier("notifications-pause-\(pause.rawValue)")
                }
            }
            // 開いた時点の版を記録し、閉じたら捨てる。
            .onAppear { menuShown = store.shownSettings() }
            .onDisappear { menuShown = nil }
            // 開いている間に期限が過ぎても項目が増減・移動しないよう、再開の項目は常に置き、止めていないときは選べなくする。
            // 各項目は自分の操作だけを持つので、表示が変わっても別の操作に置き換わらない。
            Button("通知を再開", systemImage: "bell") { change(nil, shown: menuShown ?? rendered) }
                .disabled(pausedUntil == nil)
                .accessibilityIdentifier("notifications-resume")
        } label: {
            notificationsLabel(notifications, pausedUntil: pausedUntil)
        }
        .disabled(!own.profileKnown || store.saving)
        .accessibilityLabel("通知")
        .accessibilityValue(notifications.label(now: .now))
        .accessibilityIdentifier("presence-notifications")
    }

    private func notificationsLabel(_ notifications: NotificationState, pausedUntil: Date?) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("通知").foregroundStyle(.primary)
                if let pausedUntil {
                    Text(UserStatusFormat.until(pausedUntil, now: .now)).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            // 本人のプロフィールを受け取るまでは、ほかの端末で止めているかもしれないので「不明」と示す。
            Text(notificationValue(notifications)).foregroundStyle(.secondary)
            Image(systemName: "chevron.up.chevron.down").font(.footnote).foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }

    private func loadIfStale() async {
        await workspace.reloadOwnProfileIfStale()
    }

    private func reload() {
        Task { await workspace.loadOwnProfile() }
    }

    private func toggleAway(_ manualAway: Bool?, shown: PresenceStore.ShownSettings) {
        guard let away = manualAway else { return }
        let operation = message.begin()
        Task {
            let result: PresenceStore.SaveResult = await store.setManualAway(!away, shown: shown)
            let text: String? = switch result {
            case .saved: nil
            case .savedWithoutReport: "自動判定に戻しましたが、在席を更新できませんでした。操作すると、もう一度送ります。"
            case .conflict, .timedOut: result.message
            case .failed: "ログイン状態を変更できませんでした。もう一度お試しください。"
            }
            message.finish(operation, text)
        }
    }

    private func notificationValue(_ state: NotificationState) -> String {
        switch state {
        case .unknown: "確認中…"
        case .on: "オン"
        case .paused: "オフ"
        }
    }

    private func change(_ pause: NotificationPause?, shown: PresenceStore.ShownSettings) {
        let operation = message.begin()
        menuShown = nil
        Task {
            let result: PresenceStore.SaveResult = await store.pauseNotifications(pause, shown: shown)
            let text: String? = switch result {
            case .saved, .savedWithoutReport: nil
            case .conflict, .timedOut: result.message
            case .failed:
                pause == nil ? "通知を再開できませんでした。もう一度お試しください。" : "通知を一時停止できませんでした。もう一度お試しください。"
            }
            message.finish(operation, text)
        }
    }
}

/// 本人の操作（タップ・スクロールなど画面に触れたこと）を在席の共有処理に伝える。
/// ウィンドウに、ほかの操作を妨げない認識器を 1 つだけ置く。入力の内容は読まない。
struct PresenceActivityProbe: UIViewRepresentable {
    let presence: PresenceStore

    func makeUIView(context: Context) -> ProbeView { ProbeView(presence: presence) }
    func updateUIView(_ view: ProbeView, context: Context) { view.presence = presence }

    final class ProbeView: UIView {
        var presence: PresenceStore
        private var recognizer: TouchActivityRecognizer?

        init(presence: PresenceStore) {
            self.presence = presence
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            isAccessibilityElement = false
        }

        required init?(coder: NSCoder) { nil }

        override func willMove(toWindow newWindow: UIWindow?) {
            super.willMove(toWindow: newWindow)
            if let recognizer, recognizer.view !== newWindow {
                recognizer.view?.removeGestureRecognizer(recognizer)
                self.recognizer = nil
            }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard let window, recognizer == nil else { return }
            let recognizer = TouchActivityRecognizer { [weak self] in self?.presence.recordActivity() }
            window.addGestureRecognizer(recognizer)
            self.recognizer = recognizer
        }
    }
}

/// 触れ始めを伝えるだけで、すぐに失敗して、ほかの操作（ボタン・スクロール）に影響しない認識器。
final class TouchActivityRecognizer: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private let onTouch: () -> Void

    init(onTouch: @escaping () -> Void) {
        self.onTouch = onTouch
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        onTouch()
        state = .failed
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
}
