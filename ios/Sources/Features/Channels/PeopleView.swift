import SwiftUI
import ZooCore

struct PeopleView: View {
    let workspace: WorkspaceStore
    var draftContent: String? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var selection = DirectMessageSelection()
    @State private var submitting = false
    @State private var confirmingEncryptDM = false
    @State private var error: String?

    private var recipients: Set<String> { selection.recipients }
    private var eligibleIDs: Set<String> {
        selection.eligibleIDs(workspace.directoryPeople, userID: workspace.user.id, drafting: draftContent != nil)
    }
    private var candidates: [Person] {
        selection.candidates(workspace.directoryPeople, userID: workspace.user.id, drafting: draftContent != nil)
    }

    private func send(_ action: DirectMessageSelection.Action) {
        selection.send(action: action, people: workspace.directoryPeople, userID: workspace.user.id, drafting: draftContent != nil)
    }

    private var encryptionConfirmation: String? {
        selection.encryptionConfirmation(in: workspace.channels, userID: workspace.user.id)
    }

    var body: some View {
        NavigationStack {
            AppList {
                if let error { Text(error).foregroundStyle(.red) }
                if workspace.peopleDirectoryLoading {
                    Section { ProgressView(workspace.directory == nil ? "全員の一覧を取得中…" : "一覧を更新中…") }
                } else if workspace.directoryFailed {
                    Section {
                        Text(workspace.directory == nil
                             ? "全員の一覧を取得できませんでした。同じチャンネルのメンバーだけを表示しています。"
                             : "最新の一覧を取得できませんでした。前回取得した一覧を表示しています。").foregroundStyle(.secondary)
                        Button("再読み込み") { Task { await workspace.loadDirectory() } }
                    }
                }
                if draftContent == nil, workspace.e2ee != nil {
                    Section {
                        Toggle("暗号化", isOn: Binding(get: { selection.encrypted }, set: { send(.setEncrypted($0)) })).accessibilityIdentifier("dm-encrypted")
                    } footer: { Text("暗号化したDMは、あとから暗号化をやめられません。1対1のDMがすでにある場合は、そのDMが暗号化に切り替わります。サーバーにも、運営にも本文は読めません。") }
                }
                Section(draftContent == nil ? "宛先（9人まで）" : "宛先") {
                    ForEach(candidates) { person in
                        let selected = recipients.contains(person.id)
                        Button { send(.toggle(person)) } label: {
                            HStack {
                                PersonRow(person: person, suffix: person.id == workspace.user.id ? "（自分）" : nil)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            }
                        }
                        .disabled(!selected && recipients.count >= (draftContent == nil ? 9 : 1))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("dm-recipient-\(person.id)")
                    }
                }
            }
            .disabled(submitting)
            .onChange(of: eligibleIDs, initial: true) { _, _ in send(.reconcile) }
            .appSearch(text: Binding(get: { selection.search }, set: { send(.search($0)) }), prompt: "名前を検索", identifier: "people") {
                Button("開始") {
                    if encryptionConfirmation != nil {
                        confirmingEncryptDM = true
                    } else {
                        submitting = true
                    }
                }
                    .disabled(recipients.isEmpty || submitting)
                    .accessibilityIdentifier("start-dm")
            }
            .alert("このDMを暗号化しますか？", isPresented: $confirmingEncryptDM) {
                Button("キャンセル", role: .cancel) {}
                Button("暗号化する", role: .destructive) { submitting = true }
            } message: {
                Text(encryptionConfirmation ?? "")
            }
            .task { await workspace.loadDirectory() }
            .navigationTitle("新しいDM").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } }
            }
            .task(id: submitting) {
                guard submitting else { return }
                defer { submitting = false }
                do {
                    send(.reconcile)
                    let ids = recipients.sorted()
                    guard !ids.isEmpty else { throw ZooError.auth("宛先を選び直してください。") }
                    if let draftContent {
                        let actions = ShortcutActions(workspace: workspace)
                        let targets = try actions.recipients(in: workspace.directoryPeople).filter { recipients.contains($0.personID) }
                        guard ids.count == 1, targets.count == 1, let target = targets.first else {
                            throw ZooError.auth("宛先を1人選び直してください。")
                        }
                        try await actions.draft(draftContent, to: target)
                    } else {
                        let channel = try await workspace.channelDirectory.send(creation: .directMessage(userIDs: ids, encrypted: selection.encrypted))
                        try Task.checkCancellation()
                        workspace.addAndOpen(channel, members: Array(Set(ids + [workspace.user.id])))
                    }
                    dismiss()
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription; workspace.report(error) }
                }
            }
        }
    }
}
