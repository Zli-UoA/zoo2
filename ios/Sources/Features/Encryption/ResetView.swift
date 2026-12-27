import ZooCore
import SwiftUI

/// E2EE のリセット（docs/e2ee.md の「失効の手順」。解錠できないとき）。マスター鍵と暗号化の鍵をすべて作り直す。
/// 過去のメッセージは、ほかの端末か鍵バックアップで読めなければ、読めなくなる。
struct ResetView: View {
    let e2ee: E2eeController
    @Environment(\.dismiss) private var dismiss

    @State private var model = EncryptionReset<E2eeController>()
    @State private var understood = false
    @State private var authzDone = false
    @State private var selected = Set<String>()
    @State private var devicesChecked = false
    /// 端末の一覧を読めなかった（失敗を、「ほかの端末はありません」として進めない）。
    private var devicesError: Bool { model.devicesError }
    @State private var savedKey = false
    private var busy: Bool { model.busy }

    private var others: [OwnDevice] { model.devices.filter { $0.device_id != e2ee.currentDeviceID } }

    var body: some View {
        NavigationStack {
            Form {
                switch model.phase {
                case .warning: warning
                case .devices: deviceStep
                case .key(let reset): keyStep(reset)
                case .running: Section { HStack { ProgressView(); Text("鍵を作り直して保存しています…") } }
                case .done:
                    Section("リセットを完了しました") {
                        Text("新しい鍵を保存しました。ほかのユーザーは、あなたの新しい鍵を再検証するまで、「検証済み」とは表示されません。")
                    }
                    Section { Button("閉じる") { dismiss() } }
                case .failed(let message):
                    Section("リセットできませんでした") { Text(message) }
                    Section {
                        if savedKey {
                            Text("保存が済んでいる場合は、画面を閉じて「リカバリーキーで解錠」から、控えた新しいキーでリセットを続けられます。最初からやり直すと、そのキーが使えなくなる場合があります。")
                            Button("閉じて控えたキーで解錠する") { dismiss() }
                        }
                        Button("最初からやり直す", role: .destructive) {
                            savedKey = false
                            devicesChecked = false
                            selected.removeAll()
                            Task { await model.send(action: .restart, service: e2ee) }
                        }
                    }
                }
            }
            .navigationTitle("E2EE のリセット")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
            .disabled(busy)
            .interactiveDismissDisabled(busy)
        }
    }

    @ViewBuilder private var warning: some View {
        Section("リセットすると") {
            Text("マスター鍵と暗号化の鍵、リカバリーキーを、すべて新しく作ります。パスキーとリカバリーキーをすべて失ったときや、見覚えのない暗号化の設定があるときに行います。")
            Text("過去のメッセージは、ほかの端末か鍵バックアップで読めなければ、読めなくなります。")
        }
        Section {
            Toggle("内容を理解しました", isOn: $understood)
            Toggle("AuthZ のセッションとサービス接続の取り消しを済ませた", isOn: $authzDone)
        } footer: {
            Text("漏れた可能性がある場合に備え、AuthZ の「セキュリティ」と「サービス接続」の画面（Web 版）で、ほかのセッションとトークンを先に取り消してください。")
        }
        Section {
            Button("次へ：自分の端末を確かめる") { Task { await loadDevices() } }
                .disabled(!understood || !authzDone)
        }
    }

    @ViewBuilder private var deviceStep: some View {
        Section("見覚えのない端末を削除") {
            if devicesError {
                Text("端末の一覧を読み込めませんでした。通信を確かめて、もう一度試してください。").foregroundStyle(.red).font(.subheadline)
                Button("もう一度読み込む") { Task { await loadDevices() } }
            } else if others.isEmpty { Text("ほかの端末はありません。").foregroundStyle(.secondary) }
            ForEach(others) { device in
                Toggle(isOn: Binding(get: { selected.contains(device.device_id) },
                                     set: { if $0 { selected.insert(device.device_id) } else { selected.remove(device.device_id) } })) {
                    VStack(alignment: .leading) {
                        Text(device.name)
                        Text("登録 " + (device.created_at ?? "不明")).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            Toggle("自分の端末を確かめ、見覚えのない端末は削除に選びました", isOn: $devicesChecked).disabled(devicesError)
        }
        Section {
            Button("次へ：新しいリカバリーキー") {
                savedKey = false
                Task { await model.send(action: .prepare(checked: devicesChecked, removing: selected), service: e2ee) }
            }
            .disabled(!devicesChecked || devicesError)
        }
    }

    @ViewBuilder private func keyStep(_ reset: ResetHandle) -> some View {
        Section("新しいリカバリーキー") {
            Text(EncryptionSetupView.grouped(reset.recoveryKey)).font(.system(.body, design: .monospaced)).textSelection(.enabled)
            Text("古いリカバリーキーは使えなくなります。この新しいキーを安全な場所に控えてください。")
                .font(.footnote).foregroundStyle(.secondary)
            Toggle("安全な場所に控えました", isOn: $savedKey)
        }
        Section {
            Button("リセットを実行する", role: .destructive) {
                Task { await model.send(action: .save(confirmed: savedKey), service: e2ee) }
            }
            .disabled(!savedKey)
            .accessibilityIdentifier("reset-run")
        }
    }

    private func loadDevices() async {
        await model.send(action: .checkDevices(understood: understood, sessionsRevoked: authzDone), service: e2ee)
        if devicesError { devicesChecked = false }
    }
}
