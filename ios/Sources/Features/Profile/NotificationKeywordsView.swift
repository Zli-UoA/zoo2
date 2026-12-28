import SwiftUI

struct NotificationKeywordsView: View {
    let settings: NotificationKeywords
    @Environment(\.scenePhase) private var scene
    @State private var word = ""
    @State private var deviceEnabled = true
    @FocusState private var entering: Bool

    private var draft: NotificationKeyword {
        NotificationKeyword(word: word.trimmingCharacters(in: .whitespacesAndNewlines), inAppOnly: !deviceEnabled)
    }

    var body: some View {
        AppForm {
            Section {
                Text("参加中のチャンネルで登録語を含む投稿があると、Zoo 内に通知します。端末通知をオフにしても一覧に残ります。大文字と小文字を区別します。DM、暗号化、ミュート中のチャンネルは対象外です。")
                    .font(.subheadline).foregroundStyle(.secondary)
                if settings.busy { ProgressView("読み込み中…") }
                if settings.failed {
                    Text("キーワードを確認できませんでした。再読み込みしてください。").foregroundStyle(.red)
                }
            } header: { Text("アカウント") }
            if let entries = settings.entries {
                Section {
                    TextField("キーワード", text: $word)
                        .focused($entering)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("keyword-input")
                    Toggle("端末通知", isOn: $deviceEnabled)
                        .accessibilityIdentifier("keyword-draft-device")
                    Button("追加", systemImage: "plus") {
                        entering = false
                        let value = draft
                        Task { if await settings.save(.add(value)) { word = "" } }
                    }
                    .disabled(draft.issue(in: entries) != nil)
                    .accessibilityIdentifier("keyword-add")
                } footer: {
                    if let issue = draft.issue(in: entries), !word.isEmpty || entries.count >= 10 {
                        Text(issue)
                    }
                }
                .disabled(!settings.enabled)
                Section("登録済み \(entries.count)/10") {
                    ForEach(entries) { entry in
                        VStack(alignment: .leading) {
                            HStack {
                                Text(entry.word).font(.headline)
                                Spacer()
                                Button("削除", systemImage: "trash", role: .destructive) {
                                    Task { await settings.save(.remove(entry.word)) }
                                }
                                .labelStyle(.iconOnly)
                                .buttonStyle(.borderless)
                                .accessibilityLabel("\(entry.word)を削除")
                            }
                            Toggle("端末通知", isOn: Binding(get: { !entry.inAppOnly }, set: { enabled in
                                let updated = NotificationKeyword(word: entry.word, inAppOnly: !enabled)
                                Task { await settings.save(.setDelivery(updated)) }
                            }))
                            .accessibilityLabel("\(entry.word)の端末通知")
                        }
                    }
                }
                .disabled(!settings.enabled)
            }
        }
        .navigationTitle("キーワード通知")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            Button("再読み込み", systemImage: "arrow.clockwise") { Task { await settings.refresh() } }
                .disabled(settings.busy)
        }
        .task(id: scene) {
            if scene == .active { await settings.refresh() }
            else { settings.pause() }
        }
        .onDisappear { settings.pause() }
    }
}
